import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  AssistController,
  DEFAULT_IDLE_MS,
  MAXIMUM_UNACCEPTED,
  type AssistDependencies,
  type AssistState,
} from "./controller";
import { AssistError, type GeneratedImage } from "./openrouter";
import type { CropMapping } from "./regions";

const EDIT = { x: 10, y: 20, width: 300, height: 300 };
const MAPPING: CropMapping = {
  edit: EDIT,
  context: { x: 0, y: 0, width: 512, height: 512 },
  side: 512,
  padLeft: 0,
  padTop: 0,
  modelSize: 1024,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function image(tag: number): GeneratedImage {
  return { bytes: new ArrayBuffer(tag), cost: 0.04 };
}

function harness(overrides: Partial<AssistDependencies> = {}) {
  const shown: number[] = [];
  const states: AssistState[] = [];
  const dependencies: AssistDependencies = {
    readiness: () => null,
    capture: async () => ({ png: new ArrayBuffer(1), mapping: MAPPING, markColor: null }),
    generate: async () => image(1),
    present: async (_generation, bytes) => {
      shown.push(bytes.byteLength);
      return true;
    },
    dismiss: vi.fn(),
    accept: vi.fn(),
    setStrength: vi.fn(),
    now: () => 0,
    ...overrides,
  };
  const controller = new AssistController(dependencies, (state) => states.push(state));
  return { controller, dependencies, shown, states };
}

describe("AssistController", () => {
  it("goes from a request to a visible candidate", async () => {
    const { controller, shown, states } = harness();
    await controller.request();
    expect(states.map((state) => state.phase)).toEqual(["preparing", "requesting", "ready"]);
    expect(shown).toEqual([1]);
    expect(controller.state.edit).toEqual(EDIT);
  });

  it("explains what is missing instead of capturing", async () => {
    const capture = vi.fn();
    const { controller } = harness({ readiness: () => "Connect OpenRouter first.", capture });
    await controller.request();
    expect(capture).not.toHaveBeenCalled();
    expect(controller.state).toMatchObject({
      phase: "failed",
      message: "Connect OpenRouter first.",
    });
  });

  it("never lets an older response replace a newer one", async () => {
    const first = deferred<GeneratedImage>();
    const second = deferred<GeneratedImage>();
    const queue = [first, second];
    const { controller, shown } = harness({
      generate: () => (queue.shift() as typeof first).promise,
    });
    const one = controller.request();
    await flush();
    const two = controller.request();
    await flush();
    second.resolve(image(2));
    await two;
    first.resolve(image(1));
    await one;
    expect(shown).toEqual([2]);
    expect(controller.state.phase).toBe("ready");
  });

  it("aborts the superseded request", async () => {
    const signals: AbortSignal[] = [];
    const { controller } = harness({
      generate: (_png, signal) => {
        signals.push(signal);
        return new Promise(() => {});
      },
    });
    void controller.request();
    await flush();
    void controller.request();
    await flush();
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);
  });

  it("ignores a failure from a superseded request", async () => {
    const first = deferred<GeneratedImage>();
    const queue = [first.promise, Promise.resolve(image(2))];
    const { controller } = harness({ generate: () => queue.shift() as Promise<GeneratedImage> });
    const one = controller.request();
    await flush();
    await controller.request();
    first.reject(new AssistError("late failure"));
    await one;
    expect(controller.state.phase).toBe("ready");
    expect(controller.state.message).not.toBe("late failure");
  });

  it("stays usable after a failure, and retrying is a new request", async () => {
    const generate = vi
      .fn<AssistDependencies["generate"]>()
      .mockRejectedValueOnce(new AssistError("The model failed."))
      .mockResolvedValueOnce(image(3));
    const { controller, shown } = harness({ generate });
    await controller.request();
    expect(controller.state).toMatchObject({ phase: "failed", message: "The model failed." });
    await controller.request();
    expect(controller.state.phase).toBe("ready");
    expect(shown).toEqual([3]);
    expect(generate).toHaveBeenCalledTimes(2);
  });

  it("does not retry on its own", async () => {
    const generate = vi
      .fn<AssistDependencies["generate"]>()
      .mockRejectedValue(new AssistError("no"));
    const { controller } = harness({ generate });
    await controller.request();
    await flush();
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("does not report an unexpected error's text to the artist", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const { controller } = harness({
      capture: async () => {
        throw new Error("sk-or-secret in a stack");
      },
    });
    await controller.request();
    expect(controller.state.message).not.toContain("secret");
    consoleError.mockRestore();
  });

  it("holds a result that arrives mid-stroke until the pen lifts", async () => {
    const result = deferred<GeneratedImage>();
    const { controller, shown } = harness({ generate: () => result.promise });
    const request = controller.request();
    await flush();
    controller.strokeBegan();
    result.resolve(image(4));
    await request;
    expect(shown).toEqual([]);
    expect(controller.state.phase).toBe("requesting");
    controller.strokeEnded(true);
    await flush();
    expect(shown).toEqual([4]);
    expect(controller.state.phase).toBe("ready");
  });

  it("hides a candidate when painting continues, without losing it", async () => {
    const { controller, dependencies } = harness();
    await controller.request();
    controller.setStrength(0.6);
    controller.strokeBegan();
    controller.strokeEnded(true);
    expect(controller.state.phase).toBe("ready");
    expect(controller.state.hidden).toBe(true);
    expect(dependencies.setStrength).toHaveBeenLastCalledWith(0);
    expect(dependencies.dismiss).not.toHaveBeenCalled();

    controller.setHidden(false);
    expect(dependencies.setStrength).toHaveBeenLastCalledWith(0.6);
    expect(controller.state.hidden).toBe(false);
  });

  it("accepts a hidden candidate at the strength the artist chose", async () => {
    const { controller, dependencies } = harness();
    await controller.request();
    controller.setStrength(0.6);
    controller.setHidden(true);
    controller.accept();
    expect(dependencies.setStrength).toHaveBeenLastCalledWith(0.6);
    expect(dependencies.accept).toHaveBeenCalledTimes(1);
    expect(controller.state.hidden).toBe(false);
  });

  it("moving the strength brings a hidden candidate back", async () => {
    const { controller } = harness();
    await controller.request();
    controller.setHidden(true);
    controller.setStrength(0.5);
    expect(controller.state.hidden).toBe(false);
  });

  it("hides an automatic candidate when painting continues, since it was paid for", async () => {
    const { controller, dependencies } = harness();
    await controller.request();
    controller.setAutomatic(true);
    controller.strokeBegan();
    expect(controller.state.phase).toBe("ready");
    expect(controller.state.hidden).toBe(true);
    expect(dependencies.dismiss).not.toHaveBeenCalled();
  });

  it("clears a hidden candidate when automatic suggestions start", async () => {
    const { controller } = harness();
    await controller.request();
    controller.setHidden(true);
    controller.setAutomatic(true);
    expect(controller.state.phase).toBe("idle");
    expect(controller.state.hidden).toBe(false);
  });

  it("keeps a request running while painting", async () => {
    const signals: AbortSignal[] = [];
    const { controller } = harness({
      generate: (_png, signal) => {
        signals.push(signal);
        return new Promise(() => {});
      },
    });
    void controller.request();
    await flush();
    controller.strokeBegan();
    controller.strokeEnded(true);
    expect(signals[0]?.aborted).toBe(false);
    expect(controller.state.phase).toBe("requesting");
  });

  it("cancels, and a late result stays out", async () => {
    const result = deferred<GeneratedImage>();
    const { controller, shown } = harness({ generate: () => result.promise });
    const request = controller.request();
    await flush();
    controller.cancel();
    result.resolve(image(5));
    await request;
    expect(shown).toEqual([]);
    expect(controller.state.phase).toBe("idle");
  });

  it("drops a held result on a new request", async () => {
    const queue = [Promise.resolve(image(6)), new Promise<GeneratedImage>(() => {})];
    const { controller, shown } = harness({
      generate: () => queue.shift() as Promise<GeneratedImage>,
    });
    controller.strokeBegan();
    await controller.request();
    void controller.request();
    controller.strokeEnded(true);
    await flush();
    expect(shown).toEqual([]);
  });

  it("accepts only a ready candidate", async () => {
    const { controller, dependencies } = harness();
    controller.accept();
    expect(dependencies.accept).not.toHaveBeenCalled();
    await controller.request();
    controller.accept();
    expect(dependencies.accept).toHaveBeenCalledTimes(1);
    expect(controller.state.phase).toBe("idle");
  });

  it("offers the previous area to the next request", async () => {
    const capture = vi.fn<AssistDependencies["capture"]>(async () => ({
      png: new ArrayBuffer(1),
      mapping: MAPPING,
      markColor: null,
    }));
    const { controller } = harness({ capture });
    await controller.request();
    await controller.request();
    expect(capture.mock.calls[0]?.[1]).toBeNull();
    expect(capture.mock.calls[1]?.[1]).toEqual(EDIT);
  });

  it("forgets the previous area when the painting is replaced", async () => {
    const capture = vi.fn<AssistDependencies["capture"]>(async () => ({
      png: new ArrayBuffer(1),
      mapping: MAPPING,
      markColor: null,
    }));
    const { controller, shown } = harness({ capture });
    await controller.request();
    shown.length = 0;
    controller.reset();
    expect(controller.state.phase).toBe("idle");
    await controller.request();
    expect(capture.mock.calls[1]?.[1]).toBeNull();
  });

  it("applies strength to a visible candidate and remembers it", async () => {
    const present = vi.fn<AssistDependencies["present"]>(async () => true);
    const { controller, dependencies } = harness({ present });
    controller.setStrength(0.4);
    expect(dependencies.setStrength).not.toHaveBeenCalled();
    await controller.request();
    expect(present.mock.calls[0]?.[3]).toBe(0.4);
    controller.setStrength(0.6);
    expect(dependencies.setStrength).toHaveBeenCalledWith(0.6);
  });
});

describe("automatic suggestions", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const paint = (controller: AssistController) => {
    controller.strokeBegan();
    controller.strokeEnded(true);
  };
  const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);

  it("stays off until the artist turns it on", async () => {
    const generate = vi.fn<AssistDependencies["generate"]>(async () => image(1));
    const { controller } = harness({ generate });
    paint(controller);
    await wait(5000);
    expect(generate).not.toHaveBeenCalled();
  });

  it("asks once after a pause, not during painting", async () => {
    const generate = vi.fn<AssistDependencies["generate"]>(async () => image(1));
    const { controller } = harness({ generate });
    controller.setAutomatic(true);
    const part = Math.floor(DEFAULT_IDLE_MS * 0.66);
    paint(controller);
    await wait(part);
    paint(controller);
    await wait(part);
    expect(generate).not.toHaveBeenCalled();
    await wait(DEFAULT_IDLE_MS - part);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(controller.state.phase).toBe("ready");
  });

  it("respects the configured pause", async () => {
    const generate = vi.fn<AssistDependencies["generate"]>(async () => image(1));
    const { controller } = harness({ generate });
    controller.setAutomatic(true);
    controller.setIdleMs(2000);
    paint(controller);
    await wait(1900);
    expect(generate).not.toHaveBeenCalled();
    await wait(200);
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("does not ask after a stroke that painted nothing", async () => {
    const generate = vi.fn<AssistDependencies["generate"]>(async () => image(1));
    const { controller } = harness({ generate });
    controller.setAutomatic(true);
    controller.strokeBegan();
    controller.strokeEnded(false);
    await wait(5000);
    expect(generate).not.toHaveBeenCalled();
  });

  it("runs one at a time, drops the outdated result, and follows with one request", async () => {
    const first = deferred<GeneratedImage>();
    const signals: AbortSignal[] = [];
    const answers = [first.promise, Promise.resolve(image(2))];
    const { controller, shown } = harness({
      generate: (_png, signal) => {
        signals.push(signal);
        return answers.shift() as Promise<GeneratedImage>;
      },
    });
    controller.setAutomatic(true);
    paint(controller);
    await wait(DEFAULT_IDLE_MS);
    expect(signals).toHaveLength(1);

    paint(controller);
    await wait(DEFAULT_IDLE_MS);
    paint(controller);
    await wait(DEFAULT_IDLE_MS);
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(false);

    first.resolve(image(1));
    await wait(0);
    expect(signals).toHaveLength(2);
    expect(shown).toEqual([2]);
    expect(controller.state.phase).toBe("ready");
  });

  it("never buys another while one is waiting, and shows it again at the next pause", async () => {
    const generate = vi.fn<AssistDependencies["generate"]>(async () => image(1));
    const { controller } = harness({ generate });
    controller.setAutomatic(true);
    paint(controller);
    await wait(DEFAULT_IDLE_MS);
    expect(generate).toHaveBeenCalledTimes(1);
    await wait(60_000);
    expect(generate).toHaveBeenCalledTimes(1);
    paint(controller);
    expect(controller.state.hidden).toBe(true);
    await wait(DEFAULT_IDLE_MS);
    expect(controller.state.hidden).toBe(false);
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("stops after a run of unaccepted suggestions", async () => {
    const generate = vi.fn<AssistDependencies["generate"]>(async () => image(1));
    const { controller } = harness({ generate });
    controller.setAutomatic(true);
    for (let round = 0; round < MAXIMUM_UNACCEPTED + 3; round += 1) {
      paint(controller);
      await wait(DEFAULT_IDLE_MS);
      if (controller.state.phase === "ready") controller.dismiss();
    }
    expect(generate).toHaveBeenCalledTimes(MAXIMUM_UNACCEPTED);
    expect(controller.state.automatic).toBe(false);
    expect(controller.state.message).toContain("unaccepted");
  });

  it("stops when painting outruns every result, which are paid for and never shown", async () => {
    const generate = vi.fn<AssistDependencies["generate"]>(
      () => new Promise((resolve) => setTimeout(() => resolve(image(1)), DEFAULT_IDLE_MS * 2)),
    );
    const { controller } = harness({ generate });
    controller.setAutomatic(true);
    for (let round = 0; round < (MAXIMUM_UNACCEPTED + 3) * 3; round += 1) {
      paint(controller);
      await wait(DEFAULT_IDLE_MS + 100);
    }
    expect(generate).toHaveBeenCalledTimes(MAXIMUM_UNACCEPTED);
    expect(controller.state.automatic).toBe(false);
  });

  it("keeps going while suggestions are being accepted", async () => {
    const generate = vi.fn<AssistDependencies["generate"]>(async () => image(1));
    const { controller } = harness({ generate });
    controller.setAutomatic(true);
    for (let round = 0; round < MAXIMUM_UNACCEPTED + 3; round += 1) {
      paint(controller);
      await wait(DEFAULT_IDLE_MS);
      controller.accept();
    }
    expect(generate).toHaveBeenCalledTimes(MAXIMUM_UNACCEPTED + 3);
    expect(controller.state.automatic).toBe(true);
  });

  it("turns itself off on a failure instead of spending in a loop", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const generate = vi
      .fn<AssistDependencies["generate"]>()
      .mockRejectedValue(new AssistError("Your OpenRouter account is out of credits."));
    const { controller } = harness({ generate });
    controller.setAutomatic(true);
    paint(controller);
    await wait(DEFAULT_IDLE_MS);
    paint(controller);
    await wait(DEFAULT_IDLE_MS);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(controller.state.automatic).toBe(false);
    expect(controller.state.message).toContain("out of credits");
    consoleError.mockRestore();
  });

  it("turns itself off without a key, and spends nothing", async () => {
    const generate = vi.fn<AssistDependencies["generate"]>(async () => image(1));
    const { controller } = harness({ generate, readiness: () => "Connect." });
    controller.setAutomatic(true);
    paint(controller);
    await wait(DEFAULT_IDLE_MS);
    expect(generate).not.toHaveBeenCalled();
    expect(controller.state.automatic).toBe(false);
  });

  it("gives way to a request the artist makes", async () => {
    const answers = [new Promise<GeneratedImage>(() => {}), Promise.resolve(image(7))];
    const { controller, shown } = harness({
      generate: () => answers.shift() as Promise<GeneratedImage>,
    });
    controller.setAutomatic(true);
    paint(controller);
    await wait(DEFAULT_IDLE_MS);
    await controller.request();
    expect(shown).toEqual([7]);
    expect(controller.state.phase).toBe("ready");
  });

  it("cancels a pending request when turned off", async () => {
    const generate = vi.fn<AssistDependencies["generate"]>(async () => image(1));
    const { controller } = harness({ generate });
    controller.setAutomatic(true);
    paint(controller);
    controller.setAutomatic(false);
    await wait(5000);
    expect(generate).not.toHaveBeenCalled();
  });
});
