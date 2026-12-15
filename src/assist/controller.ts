import type { Rect } from "../engine/geometry";
import { AssistError, type GeneratedImage } from "./openrouter";
import type { CropMapping } from "./regions";

export type AssistPhase = "idle" | "preparing" | "requesting" | "ready" | "failed";

export interface AssistState {
  readonly phase: AssistPhase;
  readonly strength: number;
  /** A candidate stays available while hidden, because it has already been paid for. */
  readonly hidden: boolean;
  readonly message: string | null;
  readonly edit: Rect | null;
  /** Whether a pause in painting asks for a suggestion by itself. */
  readonly automatic: boolean;
  readonly idleMs: number;
}

export interface CaptureResult {
  readonly png: ArrayBuffer;
  readonly mapping: CropMapping;
  /** The color of the artist's marks in the image, or null if it has none. */
  readonly markColor: string | null;
}

export interface AssistDependencies {
  /** Null when the artist has not connected a key or picked a model. */
  readonly readiness: () => string | null;
  readonly capture: (generation: number, previousMarks: Rect | null) => Promise<CaptureResult>;
  readonly generate: (png: ArrayBuffer, signal: AbortSignal) => Promise<GeneratedImage>;
  /** Places a result. Resolves false if a newer generation has superseded it. */
  readonly present: (
    generation: number,
    image: ArrayBuffer,
    mapping: CropMapping,
    strength: number,
  ) => Promise<boolean>;
  readonly dismiss: (generation: number) => void;
  readonly accept: (generation: number) => void;
  readonly setStrength: (strength: number) => void;
  readonly now: () => number;
}

export const DEFAULT_IDLE_MS = 2000;
/** Automatic suggestions spend the artist's money, so ignoring them stops them. */
export const MAXIMUM_UNACCEPTED = 5;

export const INITIAL_ASSIST: AssistState = {
  phase: "idle",
  strength: 1,
  hidden: false,
  message: null,
  edit: null,
  automatic: false,
  idleMs: DEFAULT_IDLE_MS,
};

/**
 * One candidate at a time. Each request, dismissal, and acceptance starts a new generation, and work
 * from an older generation is dropped wherever it finishes, so responses can arrive in any order.
 * Nothing here waits on the painting, and no failure can do more than set a message.
 *
 * Automatic requests run one at a time. Painting does not abort one, because aborting does not stop
 * the bill. Instead its now-outdated result is dropped, and one new request follows the next pause.
 */
export class AssistController {
  readonly #dependencies: AssistDependencies;
  readonly #onChange: (state: AssistState) => void;
  #state = INITIAL_ASSIST;
  #generation = 0;
  #abort: AbortController | null = null;
  #previousMarks: Rect | null = null;
  #strokeActive = false;
  #held: (() => Promise<void>) | null = null;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #automaticRunning = false;
  #automaticWaiting = false;
  #strokesSinceCapture = 0;
  #unaccepted = 0;

  constructor(dependencies: AssistDependencies, onChange: (state: AssistState) => void) {
    this.#dependencies = dependencies;
    this.#onChange = onChange;
  }

  get state(): AssistState {
    return this.#state;
  }

  /** Asks for a candidate, replacing any current or pending one. */
  async request(): Promise<void> {
    this.#unaccepted = 0;
    this.#automaticWaiting = false;
    await this.#run(false);
  }

  async #run(automatic: boolean): Promise<void> {
    const blocked = this.#dependencies.readiness();
    if (blocked !== null) {
      this.#set({ phase: "failed", message: blocked, edit: null });
      return;
    }
    const generation = this.#nextGeneration();
    const wasVisible = this.#state.phase === "ready";
    if (wasVisible) this.#dependencies.dismiss(generation);
    this.#set({ phase: "preparing", hidden: false, message: null, edit: null });
    const abort = new AbortController();
    this.#abort = abort;
    this.#automaticRunning = automatic;
    this.#strokesSinceCapture = 0;
    const { now } = this.#dependencies;
    try {
      const { png, mapping } = await this.#dependencies.capture(generation, this.#previousMarks);
      if (generation !== this.#generation) return;
      this.#previousMarks = mapping.edit;
      this.#set({ phase: "requesting" });
      const started = now();
      // Counted when it is sent, because one that arrives too late to be shown was paid for too.
      if (automatic) this.#unaccepted += 1;
      const image = await this.#dependencies.generate(png, abort.signal);
      if (generation !== this.#generation) return;
      if (automatic && this.#strokesSinceCapture > 0) {
        this.#automaticRunning = false;
        this.#set({ phase: "idle", message: null, edit: null });
        this.#followUp();
        return;
      }
      const show = () => this.#show(generation, image, mapping, now() - started, automatic);
      if (this.#strokeActive) this.#held = show;
      else await show();
    } catch (error) {
      if (generation !== this.#generation || abort.signal.aborted) return;
      this.#automaticRunning = false;
      if (automatic) this.#stopAutomatic(failureMessage(error));
      else this.#fail(error);
    }
  }

  async #show(
    generation: number,
    image: GeneratedImage,
    mapping: CropMapping,
    elapsed: number,
    automatic: boolean,
  ): Promise<void> {
    this.#automaticRunning = false;
    try {
      const shown = await this.#dependencies.present(
        generation,
        image.bytes,
        mapping,
        this.#state.strength,
      );
      if (!shown || generation !== this.#generation) return;
      this.#set({
        phase: "ready",
        hidden: false,
        edit: mapping.edit,
        message: describe(elapsed, image.cost),
      });
    } catch (error) {
      if (generation !== this.#generation) return;
      if (automatic) this.#stopAutomatic(failureMessage(error));
      else this.#fail(error);
    }
  }

  /** Abandons an unfinished request. A provider may still bill for it. */
  cancel(): void {
    if (this.#state.phase !== "preparing" && this.#state.phase !== "requesting") return;
    const generation = this.#nextGeneration();
    this.#automaticRunning = false;
    this.#automaticWaiting = false;
    this.#dependencies.dismiss(generation);
    this.#set({ phase: "idle", message: null, edit: null });
  }

  dismiss(): void {
    if (this.#state.phase !== "ready" && this.#state.phase !== "failed") return;
    const generation = this.#nextGeneration();
    this.#dependencies.dismiss(generation);
    this.#set({ phase: "idle", hidden: false, message: null, edit: null });
  }

  accept(): void {
    if (this.#state.phase !== "ready") return;
    // Acceptance always takes what the artist last saw at their chosen strength.
    if (this.#state.hidden) this.setHidden(false);
    const generation = this.#nextGeneration();
    this.#unaccepted = 0;
    this.#dependencies.accept(generation);
    this.#set({ phase: "idle", hidden: false, message: null, edit: null });
  }

  /** Forgets everything about the current painting, which is being replaced. */
  reset(): void {
    this.#dependencies.dismiss(this.#nextGeneration());
    this.#clearTimer();
    this.#previousMarks = null;
    this.#automaticRunning = false;
    this.#automaticWaiting = false;
    this.#strokesSinceCapture = 0;
    this.#unaccepted = 0;
    this.#set({ phase: "idle", hidden: false, message: null, edit: null });
  }

  setStrength(strength: number): void {
    this.#set({ strength, hidden: false });
    if (this.#state.phase === "ready") this.#dependencies.setStrength(strength);
  }

  setHidden(hidden: boolean): void {
    if (this.#state.phase !== "ready") return;
    this.#set({ hidden });
    this.#dependencies.setStrength(hidden ? 0 : this.#state.strength);
  }

  setAutomatic(automatic: boolean): void {
    // A hidden candidate would hold up automatic suggestions with nothing on screen to explain it.
    if (automatic && this.#state.hidden) this.dismiss();
    this.#unaccepted = 0;
    this.#automaticWaiting = false;
    this.#clearTimer();
    this.#set({ automatic, message: this.#state.phase === "idle" ? null : this.#state.message });
  }

  setIdleMs(idleMs: number): void {
    this.#set({ idleMs });
  }

  /**
   * Painting clears a candidate off the canvas by hiding it, so a stray touch cannot throw away a
   * result that took a minute and cost money. A request in flight keeps running.
   */
  strokeBegan(): void {
    this.#strokeActive = true;
    this.#strokesSinceCapture += 1;
    this.#clearTimer();
    if (this.#state.phase !== "ready") return;
    this.setHidden(true);
  }

  /** A result that arrived mid-stroke appears now, so it never jumps in under the pen. */
  strokeEnded(painted: boolean): void {
    this.#strokeActive = false;
    const held = this.#held;
    this.#held = null;
    if (held !== null) void held();
    else if (painted && this.#state.automatic) this.#scheduleAutomatic();
  }

  #scheduleAutomatic(): void {
    this.#clearTimer();
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.#fireAutomatic();
    }, this.#state.idleMs);
  }

  #fireAutomatic(): void {
    if (!this.#state.automatic || this.#strokeActive) return;
    if (this.#dependencies.readiness() !== null) {
      this.#stopAutomatic("Connect OpenRouter to get suggestions.");
      return;
    }
    if (this.#automaticRunning) {
      this.#automaticWaiting = true;
      return;
    }
    // One already paid for comes back at the pause, rather than buying another over it.
    if (this.#state.phase === "ready" && this.#state.hidden) {
      this.setHidden(false);
      return;
    }
    // A request the artist made, or a candidate they are looking at, comes first.
    if (this.#state.phase !== "idle" && this.#state.phase !== "failed") return;
    if (this.#unaccepted >= MAXIMUM_UNACCEPTED) {
      this.#stopAutomatic(
        `Automatic suggestions stopped after ${MAXIMUM_UNACCEPTED} in a row went unaccepted.`,
      );
      return;
    }
    void this.#run(true);
  }

  #followUp(): void {
    if (!this.#automaticWaiting) return;
    this.#automaticWaiting = false;
    this.#fireAutomatic();
  }

  #stopAutomatic(message: string): void {
    this.#clearTimer();
    this.#automaticWaiting = false;
    this.#set({ automatic: false, phase: "failed", message, edit: null });
  }

  #clearTimer(): void {
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
  }

  #nextGeneration(): number {
    this.#abort?.abort();
    this.#abort = null;
    this.#held = null;
    this.#generation += 1;
    return this.#generation;
  }

  #fail(error: unknown): void {
    this.#set({ phase: "failed", message: failureMessage(error), edit: null });
  }

  #set(change: Partial<AssistState>): void {
    this.#state = { ...this.#state, ...change };
    this.#onChange(this.#state);
  }
}

function failureMessage(error: unknown): string {
  console.error(error);
  return error instanceof AssistError || (error instanceof Error && error.name === "AssistError")
    ? error.message
    : "Something went wrong with that suggestion.";
}

function describe(elapsedMs: number, cost: number | null): string {
  const seconds = `${(elapsedMs / 1000).toFixed(1)} s`;
  return cost === null ? seconds : `${seconds} · $${cost.toFixed(3)}`;
}
