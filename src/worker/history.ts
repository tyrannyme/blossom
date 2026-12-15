import type { Sample, StrokeSettings } from "../engine/brush";
import {
  captureBase,
  decodeChunk,
  encodeChunk,
  packBaseGently,
  packStroke,
  packTilesGently,
  replayEdit,
  unpackBase,
  unpackStroke,
  unpackTiles,
  type LoggedEdit,
} from "../engine/edit-log";
import type { Rect } from "../engine/geometry";
import { Painting } from "../engine/painting";
import { EDIT_WEIGHT } from "../engine/timelapse";
import type { TileMap } from "../engine/tiles";
import type { PaintingStore } from "./storage";

/** A chunk is written once it holds this much, so little is lost if the page dies. */
const CHUNK_EDITS = 256;
const CHUNK_BYTES = 512 * 1024;
const META = "meta";
/** Past either of these, the older half of the log collapses into a starting image. */
export const LOG_CEILING_BYTES = 100 * 1024 * 1024;
/** Imports and accepted suggestions are a few megabytes each, and kept for the replay. */
export const IMAGE_CEILING_BYTES = 400 * 1024 * 1024;

interface Meta {
  /** Nothing reads these yet. They let a later version keep painting an old log the old way. */
  readonly format?: number;
  readonly engine?: number;
  /** Which log this is, so work begun on one cannot land on another. Older logs have none. */
  readonly log?: string;
  /** How many edits this log has ever been given. Collapsing never lowers it. */
  readonly mark?: number;
  readonly enabled: boolean;
  /** Recording is held for now. What happens meanwhile is left out of the log and its journal. */
  readonly paused?: boolean;
  readonly base: number | null;
  readonly first: number;
  readonly next: number;
  readonly nextBlob: number;
  readonly strokes: number;
  readonly samples: number;
  readonly edits: number;
  readonly logBytes: number;
  readonly imageBytes: number;
  /** The stored size of each image, so collapsing never reads one back. Older logs have none. */
  readonly blobBytes?: Readonly<Record<number, number>>;
}

/** A place in one log, saved with the painting as it was there. */
export interface LogPosition {
  readonly log: string | undefined;
  readonly mark: number;
}

const FRESH: Meta = {
  mark: 0,
  format: 1,
  engine: 1,
  enabled: true,
  base: null,
  first: 1,
  next: 1,
  nextBlob: 1,
  strokes: 0,
  samples: 0,
  edits: 0,
  logBytes: 0,
  imageBytes: 0,
};

export interface CollapseResult {
  readonly log: string | undefined;
  readonly cut: number;
  readonly base: ArrayBuffer;
  readonly firstBlob: number;
  readonly strokes: number;
  readonly samples: number;
  readonly edits: number;
  readonly logBytes: number;
}

export interface HistoryInfo {
  readonly enabled: boolean;
  readonly paused: boolean;
  readonly strokes: number;
  readonly samples: number;
  readonly edits: number;
  readonly logBytes: number;
  readonly imageBytes: number;
}

/** What the brush editor needs from a stroke. */
export interface LastStroke {
  readonly samples: readonly Sample[];
  readonly size: number;
}

/** A dab or a smudge says little about how a hand moves, so the preview looks further back. */
const SHORTEST_PREVIEW_SAMPLES = 8;
const CHUNKS_SEARCHED = 16;

function usableStroke(
  settings: StrokeSettings,
  batches: readonly (readonly Sample[])[],
): LastStroke | null {
  if (settings.tool === "smudge") return null;
  const samples = batches.flat();
  return samples.length < SHORTEST_PREVIEW_SAMPLES ? null : { samples, size: settings.size };
}

function latestStroke(edits: readonly LoggedEdit[]): LastStroke | null {
  for (let index = edits.length - 1; index >= 0; index -= 1) {
    const edit = edits[index] as LoggedEdit;
    if (edit.type !== "stroke") continue;
    const found = usableStroke(edit.settings, unpackStroke(edit.samples));
    if (found !== null) return found;
  }
  return null;
}

/** Packing gives way this often, so a picture of a whole painting never holds up a stroke. */
const SLICE_MS = 4;

/** Waits a moment once a slice of work has run its time, and otherwise not at all. */
function breather(): () => Promise<void> {
  let sliceStarted = performance.now();
  return async () => {
    if (performance.now() - sliceStarted < SLICE_MS) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
    sliceStarted = performance.now();
  };
}

/** The buffer to store. Packed bytes are alone in theirs, so this is almost never a copy. */
function bufferOf(bytes: Uint8Array<ArrayBuffer>): ArrayBuffer {
  return bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
    ? bytes.buffer
    : bytes.slice().buffer;
}

const chunkKey = (index: number) => `chunk:${index}`;
const blobKey = (index: number) => `blob:${index}`;
const newLogId = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

/**
 * Records every edit to a painting, so a timelapse can repaint it. Painting only ever appends to a
 * list here. Packing and storing happen one at a time, behind it.
 */
export class HistoryRecorder {
  readonly #store: PaintingStore;
  #meta: Meta = FRESH;
  #exists = false;
  #buffer: LoggedEdit[] = [];
  #bufferBytes = 0;
  #stroke: { readonly settings: StrokeSettings; readonly batches: (readonly Sample[])[] } | null =
    null;
  /** Kept even with the log off, for the brush editor. It is never stored. */
  #lastStroke: LastStroke | null = null;
  #queue: Promise<unknown> = Promise.resolve();
  /** Edits whose write failed. They go first in the next one, so a full disk leaves no gap. */
  #unwritten: readonly LoggedEdit[] = [];
  /** Set until the next edit, so opening a painting only to look at it adds nothing. */
  #reopened = false;
  /** How much undo and redo the live painting had when the log last started from a picture. */
  #unknown = { undo: 0, redo: 0 };
  /** The mark as stored, which waits for the edits themselves to land. */
  #landed = 0;
  #behind = false;

  private constructor(store: PaintingStore) {
    this.#store = store;
  }

  static async open(store: PaintingStore): Promise<HistoryRecorder> {
    const recorder = new HistoryRecorder(store);
    const meta = (await store.historyGet(META)) as Meta | undefined;
    if (meta !== undefined) {
      recorder.#meta = { ...meta, mark: meta.mark ?? meta.edits };
      recorder.#exists = true;
      recorder.#reopened = true;
      recorder.#landed = meta.mark ?? meta.edits;
      const saved = store.logPosition;
      if (saved?.log !== undefined && saved.log === meta.log && meta.enabled) {
        const extra = recorder.#landed - saved.mark;
        if (extra < 0) recorder.#meta = { ...recorder.#meta, mark: saved.mark };
        const gone = extra <= 0 || (await recorder.#forget(extra));
        recorder.#behind ||= extra < 0 || !gone;
      }
    }
    return recorder;
  }

  /** Where the log is now. A save keeps this, so that the two can be matched up again. */
  get position(): LogPosition {
    return { log: this.#meta.log, mark: this.#meta.mark ?? this.#meta.edits };
  }

  /** Notes the painting as it is, if the log lost edits that the painting kept. */
  async catchUp(painting: Painting): Promise<void> {
    if (!this.#behind || !this.#meta.enabled || this.paused) return;
    this.#behind = false;
    await this.#rebase(painting);
  }

  /**
   * Drops the newest edits, which the saved painting never had: it was left without saving, or the
   * page closed between the two writes. Returns false if they are no longer there to drop.
   */
  async #forget(count: number): Promise<boolean> {
    let left = count;
    let { next, strokes, samples, edits, logBytes } = this.#meta;
    const removed: string[] = [];
    const writes: [string, unknown][] = [];
    while (left > 0 && next > this.#meta.first) {
      const packed = (await this.#store.historyGet(chunkKey(next - 1))) as ArrayBuffer | undefined;
      if (packed === undefined) return false;
      const chunk = decodeChunk(new Uint8Array(packed));
      let at = chunk.length;
      while (at > 0 && left > 0) {
        at -= 1;
        const edit = chunk[at] as LoggedEdit;
        if (edit.type === "reopened") continue;
        left -= 1;
        if (edit.type === "rebase") this.#behind = true;
        edits -= 1;
        if (edit.type !== "stroke") continue;
        strokes -= 1;
        samples -= edit.sampleCount ?? 0;
      }
      logBytes -= packed.byteLength;
      next -= 1;
      if (at === 0) {
        removed.push(chunkKey(next));
        continue;
      }
      const kept = encodeChunk(chunk.slice(0, at));
      writes.push([chunkKey(next), bufferOf(kept)]);
      logBytes += kept.length;
      next += 1;
    }
    if (left > 0) return false;
    const mark = this.#landed - count;
    const meta = { ...this.#meta, mark, next, strokes, samples, edits, logBytes };
    try {
      await this.#store.historyWrite([...writes, [META, meta]]);
      if (removed.length > 0) await this.#store.historyDelete(removed);
    } catch (error) {
      console.error(error);
      return false;
    }
    this.#meta = meta;
    this.#landed = mark;
    return true;
  }

  get exists(): boolean {
    return this.#exists;
  }

  get enabled(): boolean {
    return this.#meta.enabled;
  }

  get paused(): boolean {
    return this.#meta.paused === true;
  }

  /** Stops noting edits. What is already recorded stays, and can still be replayed. */
  async pause(): Promise<void> {
    this.#stroke = null;
    this.#meta = { ...this.#meta, paused: true };
    await this.flush();
  }

  /** Starts noting edits again, from a picture of the painting as it is now. */
  async resume(painting: Painting): Promise<void> {
    if (!this.paused) return;
    this.#meta = { ...this.#meta, paused: false };
    await this.#rebase(painting);
    await this.flush();
  }

  /**
   * Notes an undo or redo that has just been done. A replay has no steps from before the picture it
   * last started from, so going back past that is noted as a new picture.
   */
  recordStep(type: "undo" | "redo", painting: Painting): void {
    if (!this.#meta.enabled || this.paused) return;
    const { undoDepth, redoDepth } = painting;
    // Before this undo there was nothing to redo, so everything there is now came after the picture.
    if (type === "undo" && redoDepth === 1) this.#unknown.redo = 0;
    const known =
      type === "undo" ? undoDepth >= this.#unknown.undo : redoDepth >= this.#unknown.redo;
    if (known) this.record({ type });
    else void this.#rebase(painting).catch((error: unknown) => console.error(error));
  }

  #rebase(painting: Painting): Promise<void> {
    const id = this.#meta.nextBlob;
    this.#meta = { ...this.#meta, nextBlob: id + 1 };
    this.#unknown = { undo: painting.undoDepth, redo: painting.redoDepth };
    this.#reopened = false;
    // The picture is of this instant. Compressing it waits its turn, and gives way to painting.
    const capture = captureBase(painting);
    this.record({ type: "rebase", blob: id });
    return this.#enqueue(async () => {
      const packed = await packBaseGently(capture, breather());
      this.#meta = {
        ...this.#meta,
        imageBytes: this.#meta.imageBytes + packed.length,
        blobBytes: { ...this.#meta.blobBytes, [id]: packed.length },
      };
      await this.#store.historyWrite([[blobKey(id), bufferOf(packed)]]);
    });
  }

  get info(): HistoryInfo {
    const { enabled, paused = false, strokes, samples, edits, logBytes, imageBytes } = this.#meta;
    return { enabled, paused, strokes, samples, edits, logBytes, imageBytes };
  }

  #enqueue<Result>(work: () => Promise<Result>): Promise<Result> {
    const result = this.#queue.then(work, work);
    this.#queue = result.catch((error: unknown) => console.error(error));
    return result;
  }

  /** Begins a new log, from whatever the painting looks like now. */
  start(painting: Painting, enabled = true): Promise<void> {
    // The picture is of this instant. Compressing it waits its turn, and gives way to painting, so
    // opening a painting no longer freezes for as long as every tile takes.
    const capture = enabled ? captureBase(painting) : null;
    this.#buffer = [];
    this.#bufferBytes = 0;
    this.#stroke = null;
    this.#exists = true;
    this.#reopened = false;
    this.#unknown = { undo: painting.undoDepth, redo: painting.redoDepth };
    this.#meta = {
      ...FRESH,
      log: newLogId(),
      enabled,
      base: capture === null ? null : 1,
      nextBlob: capture === null ? 1 : 2,
    };
    const meta = this.#meta;
    this.#landed = 0;
    this.#behind = false;
    return this.#enqueue(async () => {
      const base = capture === null ? null : await packBaseGently(capture, breather());
      this.#unwritten = [];
      await this.#store.historyClear();
      const writes: [string, unknown][] = [[META, meta]];
      if (base !== null) writes.push([blobKey(1), bufferOf(base)]);
      await this.#store.historyWrite(writes);
    });
  }

  record(edit: LoggedEdit): void {
    if (!this.#meta.enabled || this.paused) return;
    if (this.#reopened) {
      this.#reopened = false;
      this.#buffer.push({ type: "reopened" });
    }
    this.#buffer.push(edit);
    this.#bufferBytes += edit.type === "stroke" ? edit.samples.length : 64;
    this.#meta = {
      ...this.#meta,
      mark: (this.#meta.mark ?? this.#meta.edits) + 1,
      edits: this.#meta.edits + 1,
    };
    if (this.#buffer.length >= CHUNK_EDITS || this.#bufferBytes >= CHUNK_BYTES) void this.flush();
  }

  beginStroke(settings: StrokeSettings): void {
    this.#stroke = { settings, batches: [] };
  }

  addBatch(samples: readonly Sample[]): void {
    this.#stroke?.batches.push(samples);
  }

  endStroke(): void {
    const stroke = this.#stroke;
    this.#stroke = null;
    if (stroke === null) return;
    const last = usableStroke(stroke.settings, stroke.batches);
    if (last !== null) this.#lastStroke = last;
    if (!this.#meta.enabled || this.paused) return;
    const samples = packStroke(stroke.batches);
    let count = 0;
    for (const batch of stroke.batches) count += batch.length;
    this.#meta = {
      ...this.#meta,
      strokes: this.#meta.strokes + 1,
      samples: this.#meta.samples + count,
    };
    this.record({ type: "stroke", settings: stroke.settings, samples, sampleCount: count });
  }

  cancelStroke(): void {
    this.#stroke = null;
  }

  /** The artist's most recent real stroke, from memory or else the newest part of the log. */
  async lastStroke(): Promise<LastStroke | null> {
    if (this.#lastStroke !== null) return this.#lastStroke;
    const fromBuffer = latestStroke(this.#buffer);
    if (fromBuffer !== null) return fromBuffer;
    await this.#queue;
    const { first, next } = this.#meta;
    for (let index = next - 1; index >= Math.max(first, next - CHUNKS_SEARCHED); index -= 1) {
      const packed = (await this.#store.historyGet(chunkKey(index))) as ArrayBuffer | undefined;
      if (packed === undefined) continue;
      const found = latestStroke(decodeChunk(new Uint8Array(packed)));
      if (found !== null) return found;
    }
    return null;
  }

  /** Keeps pixels the log needs, and returns the id that refers to them. */
  storeTiles(tiles: TileMap): number {
    const id = this.#meta.nextBlob;
    this.#meta = { ...this.#meta, nextBlob: id + 1 };
    // These are the pixels as they are now. The list is usually a new layer's own, and the next
    // edit to that layer changes it, which may well happen before the packing below is done.
    const kept: TileMap = new Map(tiles);
    void this.#enqueue(async () => {
      // The tiles are about to be saved with the painting too, and are compressed once for both.
      const packed = await packTilesGently(kept, breather());
      this.#meta = {
        ...this.#meta,
        imageBytes: this.#meta.imageBytes + packed.length,
        blobBytes: { ...this.#meta.blobBytes, [id]: packed.length },
      };
      await this.#store.historyWrite([[blobKey(id), bufferOf(packed)]]);
    });
    return id;
  }

  get full(): boolean {
    return this.#meta.logBytes > LOG_CEILING_BYTES || this.#meta.imageBytes > IMAGE_CEILING_BYTES;
  }

  /** Swaps the older part of the log for a starting image rebuilt from it. */
  async applyCollapse(result: CollapseResult, painting?: Painting): Promise<void> {
    await this.#enqueue(async () => {
      const { base, blobBytes = {} } = this.#meta;
      const removed: string[] = [];
      const keptSizes: Record<number, number> = {};
      let freedImages = 0;
      for (const key of await this.#store.historyKeys()) {
        if (!key.startsWith("blob:")) continue;
        const id = Number(key.slice("blob:".length));
        const size = blobBytes[id];
        if (id >= result.firstBlob && id !== base) {
          if (size !== undefined) keptSizes[id] = size;
          continue;
        }
        removed.push(key);
        if (id === base) continue;
        const bytes = size ?? ((await this.#store.historyGet(key)) as ArrayBuffer).byteLength;
        freedImages += bytes;
      }
      // Nothing may wait between here and the new meta, because painting claims image ids meanwhile.
      if (this.#meta.log !== result.log) return;
      if (painting !== undefined) {
        this.#unknown = { undo: painting.undoDepth, redo: painting.redoDepth };
      }
      const baseId = this.#meta.nextBlob;
      for (let index = this.#meta.first; index < result.cut; index += 1) {
        removed.push(chunkKey(index));
      }
      this.#meta = {
        ...this.#meta,
        base: baseId,
        first: result.cut,
        nextBlob: baseId + 1,
        strokes: this.#meta.strokes - result.strokes,
        samples: this.#meta.samples - result.samples,
        edits: this.#meta.edits - result.edits,
        logBytes: this.#meta.logBytes - result.logBytes,
        imageBytes: this.#meta.imageBytes - freedImages,
        blobBytes: keptSizes,
      };
      await this.#store.historyWrite([
        [blobKey(baseId), result.base],
        [META, { ...this.#meta, mark: this.#landed }],
      ]);
      await this.#store.historyDelete(removed);
    });
  }

  flush(): Promise<void> {
    const fresh = this.#buffer;
    this.#buffer = [];
    this.#bufferBytes = 0;
    const { mark } = this.position;
    const { log } = this.#meta;
    return this.#enqueue(async () => {
      // A log begun since then has already replaced everything this would add to.
      if (!this.#exists || this.#meta.log !== log) return;
      const edits = [...this.#unwritten, ...fresh];
      if (edits.length === 0) {
        await this.#store.historyWrite([[META, { ...this.#meta, mark: this.#landed }]]);
        return;
      }
      const packed = encodeChunk(edits);
      const index = this.#meta.next;
      const written = { next: index + 1, logBytes: this.#meta.logBytes + packed.length };
      // Held until the write is known to have landed, and put back in order if it did not.
      this.#unwritten = edits;
      await this.#store.historyWrite([
        [chunkKey(index), bufferOf(packed)],
        [META, { ...this.#meta, ...written, mark }],
      ]);
      this.#unwritten = [];
      this.#landed = mark;
      this.#meta = { ...this.#meta, ...written };
    });
  }

  /** Everything needed to carry this history in a file. */
  async files(): Promise<
    readonly { name: string; read: () => Promise<ArrayBuffer | undefined> }[]
  > {
    // A file is what saves the day when the browser is out of room, so it does without this write.
    await this.flush().catch(() => {});
    await this.#queue;
    if (!this.#meta.enabled) return [];
    const unwritten = this.#unwritten.length === 0 ? null : encodeChunk(this.#unwritten);
    const { next, logBytes } = this.#meta;
    const meta = new TextEncoder().encode(
      JSON.stringify(
        unwritten === null
          ? this.#meta
          : { ...this.#meta, next: next + 1, logBytes: logBytes + unwritten.length },
      ),
    );
    const out: { name: string; read: () => Promise<ArrayBuffer | undefined> }[] = [
      { name: META, read: async () => meta.buffer as ArrayBuffer },
    ];
    if (unwritten !== null) {
      out.push({ name: chunkKey(next), read: async () => bufferOf(unwritten) });
    }
    for (const key of await this.#store.historyKeys()) {
      if (key === META || (unwritten !== null && key === chunkKey(next))) continue;
      out.push({
        name: key,
        read: async () => (await this.#store.historyGet(key)) as ArrayBuffer | undefined,
      });
    }
    return out;
  }

  /** Replaces the log with one from a file. Returns false if the file did not hold a usable one. */
  async adopt(files: ReadonlyMap<string, ArrayBuffer>): Promise<boolean> {
    const metaFile = files.get(META);
    if (metaFile === undefined) return false;
    let meta: Meta;
    try {
      meta = { ...(JSON.parse(new TextDecoder().decode(metaFile)) as Meta), log: newLogId() };
    } catch {
      return false;
    }
    this.#buffer = [];
    this.#bufferBytes = 0;
    this.#stroke = null;
    this.#meta = meta;
    this.#landed = meta.mark ?? meta.edits;
    this.#behind = false;
    this.#exists = true;
    this.#reopened = true;
    this.#unknown = { undo: 0, redo: 0 };
    await this.#enqueue(async () => {
      this.#unwritten = [];
      await this.#store.historyClear();
      const writes: [string, unknown][] = [[META, meta]];
      for (const [name, bytes] of files) if (name !== META) writes.push([name, bytes]);
      await this.#store.historyWrite(writes);
    });
    return true;
  }
}

export interface ReplayHooks {
  readonly onReady?: (painting: Painting) => void;
  /** The painting is a new picture or a new size here, so anything built for the old one must go. */
  readonly onRebase?: (painting: Painting) => void;
  /** After each batch of a stroke, so strokes can be seen forming, and after each other edit. */
  readonly onStep?: (
    painting: Painting,
    dirty: Rect | null,
    weight: number,
  ) => void | Promise<void>;
  /** Stops before this chunk, to rebuild only the older part of a log. */
  readonly stopBefore?: number;
}

/** Repaints a stored log from its start, and returns the result. */
export async function replayHistory(
  store: PaintingStore,
  hooks: ReplayHooks = {},
): Promise<Painting | null> {
  const meta = (await store.historyGet(META)) as Meta | undefined;
  if (meta === undefined || meta.base === null) return null;
  const base = (await store.historyGet(blobKey(meta.base))) as ArrayBuffer | undefined;
  if (base === undefined) return null;
  let painting = unpackBase(new Uint8Array(base));
  hooks.onReady?.(painting);
  const end = Math.min(hooks.stopBefore ?? meta.next, meta.next);
  for (let index = meta.first; index < end; index += 1) {
    const packed = (await store.historyGet(chunkKey(index))) as ArrayBuffer | undefined;
    if (packed === undefined) continue;
    for (const edit of decodeChunk(new Uint8Array(packed))) {
      if (edit.type === "reopened") {
        // Going through a snapshot leaves behind just what closing a painting does.
        painting = Painting.fromSnapshot(painting.snapshot());
        hooks.onRebase?.(painting);
        await hooks.onStep?.(painting, painting.bounds, 0);
        continue;
      }
      if (edit.type === "rebase") {
        const picture = (await store.historyGet(blobKey(edit.blob))) as ArrayBuffer | undefined;
        if (picture !== undefined) {
          painting = unpackBase(new Uint8Array(picture));
          hooks.onRebase?.(painting);
          await hooks.onStep?.(painting, painting.bounds, EDIT_WEIGHT);
        }
        continue;
      }
      if (edit.type === "stroke") {
        if (!painting.beginStroke(edit.settings)) continue;
        for (const batch of unpackStroke(edit.samples)) {
          const dirty = painting.addSamples(batch);
          await hooks.onStep?.(painting, dirty, batch.length);
        }
        const ended = painting.endStroke();
        await hooks.onStep?.(painting, ended, 0);
        continue;
      }
      let tiles: TileMap | null = null;
      if (edit.type === "raster" || edit.type === "accept") {
        const blob = (await store.historyGet(blobKey(edit.blob))) as ArrayBuffer | undefined;
        if (blob !== undefined) tiles = unpackTiles(new Uint8Array(blob));
      }
      const { width, height } = painting;
      const changed = replayEdit(painting, edit, tiles);
      if (painting.width !== width || painting.height !== height) hooks.onRebase?.(painting);
      await hooks.onStep?.(painting, changed, EDIT_WEIGHT);
    }
  }
  return painting;
}
