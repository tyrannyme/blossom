import { describe, expect, it } from "vitest";

import { oldUnpackBase, oldUnpackTiles } from "../engine/old-codec.reference";
import { Painting } from "../engine/painting";
import { forgetPackedTiles, isPacked, packTile } from "../engine/tile-codec";
import { TILE_BYTES, tileKey, type Tile, type TileMap } from "../engine/tiles";
import { HistoryRecorder, replayHistory, type CollapseResult, type LogPosition } from "./history";
import type { PaintingStore } from "./storage";

class MemoryStore {
  readonly entries = new Map<string, unknown>();
  readonly reads: string[] = [];
  onKeys: (() => void) | null = null;

  async historyGet(key: string): Promise<unknown> {
    this.reads.push(key);
    return this.entries.get(key);
  }

  async historyKeys(): Promise<readonly string[]> {
    this.onKeys?.();
    return [...this.entries.keys()];
  }

  async historyWrite(entries: readonly (readonly [string, unknown])[]): Promise<void> {
    for (const [key, value] of entries) this.entries.set(key, value);
  }

  async historyDelete(keys: readonly string[]): Promise<void> {
    for (const key of keys) this.entries.delete(key);
  }

  async historyClear(): Promise<void> {
    this.entries.clear();
  }
}

function image(shade: number): TileMap {
  return new Map([[tileKey(0, 0), new Uint8ClampedArray(TILE_BYTES).fill(shade) as Tile]]);
}

async function recording() {
  const store = new MemoryStore();
  const recorder = await HistoryRecorder.open(store as unknown as PaintingStore);
  await recorder.start(new Painting(256, 256));
  const meta = () => store.entries.get("meta") as { base: number; log?: string };
  const collapse = (firstBlob: number, log = meta().log): CollapseResult => ({
    log,
    cut: 1,
    base: new ArrayBuffer(8),
    firstBlob,
    strokes: 0,
    samples: 0,
    edits: 0,
    logBytes: 0,
  });
  return { store, recorder, meta, collapse };
}

const settings = { tool: "paint", brush: "ink", color: [0, 0, 0], size: 30, opacity: 1 } as const;
const stroke = (recorder: HistoryRecorder, points: number, y = 10) => {
  recorder.beginStroke(settings);
  recorder.addBatch(
    Array.from({ length: points }, (_, index) => ({ x: index * 3, y, pressure: 0.5 })),
  );
  recorder.endStroke();
};

describe("collapsing a log", () => {
  it("lets go of images without reading them back", async () => {
    const { store, recorder, collapse } = await recording();
    recorder.storeTiles(image(10));
    recorder.storeTiles(image(20));
    await recorder.flush();
    const both = recorder.info.imageBytes;
    const second = (store.entries.get("blob:3") as ArrayBuffer).byteLength;
    store.reads.length = 0;

    await recorder.applyCollapse(collapse(3));

    expect(store.reads.filter((key) => key.startsWith("blob:"))).toEqual([]);
    expect(recorder.info.imageBytes).toBe(second);
    expect(both).toBeGreaterThan(second);
    expect(store.entries.has("blob:2")).toBe(false);
  });

  it("still measures images from a log that has no recorded sizes", async () => {
    const { store, recorder, collapse } = await recording();
    recorder.storeTiles(image(10));
    await recorder.flush();
    const adopted = new Map<string, ArrayBuffer>();
    const meta = { ...(store.entries.get("meta") as object), blobBytes: undefined };
    adopted.set("meta", new TextEncoder().encode(JSON.stringify(meta)).buffer as ArrayBuffer);
    adopted.set("blob:1", store.entries.get("blob:1") as ArrayBuffer);
    adopted.set("blob:2", store.entries.get("blob:2") as ArrayBuffer);
    await recorder.adopt(adopted);

    await recorder.applyCollapse(collapse(3));

    expect(recorder.info.imageBytes).toBe(0);
  });

  it("replaces the old starting image even when an older image is still in use", async () => {
    const { store, recorder, meta, collapse } = await recording();
    recorder.storeTiles(image(10));
    await recorder.flush();
    await recorder.applyCollapse(collapse(2));
    const oldBase = meta().base;
    expect(oldBase).toBeGreaterThan(2);

    await recorder.applyCollapse(collapse(2));

    expect(store.entries.has(`blob:${oldBase}`)).toBe(false);
    expect(store.entries.has("blob:2")).toBe(true);
    expect(store.entries.has(`blob:${meta().base}`)).toBe(true);
  });

  it("ignores a result from a log that has since been replaced", async () => {
    const { store, recorder, meta, collapse } = await recording();
    const stale = collapse(5);
    await recorder.start(new Painting(256, 256));
    const fresh = meta();

    await recorder.applyCollapse(stale);

    expect(meta()).toEqual(fresh);
    expect(store.entries.has(`blob:${fresh.base}`)).toBe(true);
  });

  it("never gives the new starting image an id an incoming image took", async () => {
    const { store, recorder, meta, collapse } = await recording();
    let incoming = 0;
    store.onKeys = () => {
      store.onKeys = null;
      incoming = recorder.storeTiles(image(30));
    };

    await recorder.applyCollapse(collapse(1));
    await recorder.flush();

    expect(incoming).toBeGreaterThan(0);
    expect(meta().base).not.toBe(incoming);
    expect(store.entries.get(`blob:${meta().base}`)).toBeInstanceOf(ArrayBuffer);
    expect((store.entries.get(`blob:${meta().base}`) as ArrayBuffer).byteLength).toBe(8);
  });
});

describe("the last stroke, for the brush editor", () => {
  it("comes from memory, and skips a dab", async () => {
    const { recorder } = await recording();
    stroke(recorder, 20);
    stroke(recorder, 2);
    const last = await recorder.lastStroke();
    expect(last?.samples).toHaveLength(20);
    expect(last?.size).toBe(30);
  });

  it("is read from the stored log after a reload", async () => {
    const { store, recorder } = await recording();
    stroke(recorder, 15, 44);
    await recorder.flush();
    const reopened = await HistoryRecorder.open(store as unknown as PaintingStore);
    const last = await reopened.lastStroke();
    expect(last?.samples).toHaveLength(15);
    expect(last?.samples[0]?.y).toBe(44);
  });

  it("is still kept with the log turned off, without storing anything", async () => {
    const store = new MemoryStore();
    const recorder = await HistoryRecorder.open(store as unknown as PaintingStore);
    await recorder.start(new Painting(256, 256), false);
    stroke(recorder, 12);
    expect((await recorder.lastStroke())?.samples).toHaveLength(12);
    expect(recorder.info.strokes).toBe(0);
  });
});

describe("the pictures a log keeps", () => {
  const INK = { tool: "paint", brush: "ink", color: [20, 60, 200], size: 90, opacity: 1 } as const;
  const painted = () => {
    const painting = new Painting(600, 400);
    painting.beginStroke(INK);
    painting.addSamples([
      { x: 30, y: 30, pressure: 1 },
      { x: 560, y: 370, pressure: 0.6 },
    ]);
    painting.endStroke();
    return painting;
  };
  const pixels = (painting: Painting) => {
    const output = new Uint8ClampedArray(painting.width * painting.height * 4);
    painting.composite(painting.bounds, output);
    return Buffer.from(output.buffer);
  };

  it("start from the painting as it was when recording began, not as it is once packed", async () => {
    forgetPackedTiles();
    const store = new MemoryStore();
    const recorder = await HistoryRecorder.open(store as unknown as PaintingStore);
    const painting = painted();
    const before = pixels(painting);
    const started = recorder.start(painting);
    // Starting does not wait for the picture, so painting goes on while it is being packed.
    expect(store.entries.has("blob:1")).toBe(false);
    painting.beginStroke({ ...INK, color: [250, 0, 0] });
    painting.addSamples([{ x: 300, y: 200, pressure: 1 }]);
    painting.endStroke();
    await started;
    const base = store.entries.get("blob:1") as ArrayBuffer;
    expect(pixels(oldUnpackBase(new Uint8Array(base))).equals(before)).toBe(true);
    expect(
      pixels((await replayHistory(store as unknown as PaintingStore)) as Painting).equals(before),
    ).toBe(true);
  });

  it("are stored after everything recorded before them, and before everything after", async () => {
    const { store, recorder } = await recording();
    const painting = painted();
    await recorder.pause();
    const before = recorder.info.imageBytes;
    const resumed = recorder.resume(painting);
    recorder.record({ type: "layer.add" });
    await resumed;
    await recorder.flush();
    const replayed = (await replayHistory(store as unknown as PaintingStore)) as Painting;
    // The picture taken on resuming, then the layer added after it.
    expect(replayed.layers).toHaveLength(painting.layers.length + 1);
    expect(pixels(replayed).equals(pixels(painting))).toBe(true);
    const picture = [...store.entries.keys()].find(
      (key) => key.startsWith("blob:") && key !== "blob:1",
    );
    const stored = store.entries.get(picture as string) as ArrayBuffer;
    expect(recorder.info.imageBytes).toBe(before + stored.byteLength);
  });

  it("share each tile's compressed bytes with the save that follows", async () => {
    forgetPackedTiles();
    const { store, recorder } = await recording();
    const tiles: TileMap = new Map([
      [tileKey(0, 0), new Uint8ClampedArray(TILE_BYTES).fill(40) as Tile],
      [tileKey(1, 0), new Uint8ClampedArray(TILE_BYTES).fill(90) as Tile],
    ]);
    const id = recorder.storeTiles(tiles);
    await recorder.flush();
    for (const tile of tiles.values()) expect(isPacked(tile)).toBe(true);
    const kept = [...tiles.values()].map((tile) => packTile(tile));
    const stored = store.entries.get(`blob:${id}`) as ArrayBuffer;
    expect(stored).toBeInstanceOf(ArrayBuffer);
    const read = oldUnpackTiles(new Uint8Array(stored));
    for (const [key, tile] of tiles) {
      expect(Buffer.from(read.get(key) as Tile).equals(Buffer.from(tile))).toBe(true);
    }
    [...tiles.values()].forEach((tile, index) => expect(packTile(tile)).toBe(kept[index]));
    expect(recorder.info.imageBytes).toBe(stored.byteLength);
  });

  it("keep the pixels as they were, whatever the layer does next", async () => {
    const { store, recorder } = await recording();
    // An import hands the log the new layer's own list of tiles, and the next edit rewrites it.
    const tiles: TileMap = new Map([
      [tileKey(0, 0), new Uint8ClampedArray(TILE_BYTES).fill(40) as Tile],
      [tileKey(1, 0), new Uint8ClampedArray(TILE_BYTES).fill(90) as Tile],
    ]);
    const id = recorder.storeTiles(tiles);
    tiles.set(tileKey(0, 0), new Uint8ClampedArray(TILE_BYTES).fill(200) as Tile);
    tiles.delete(tileKey(1, 0));
    await recorder.flush();
    const read = oldUnpackTiles(new Uint8Array(store.entries.get(`blob:${id}`) as ArrayBuffer));
    expect([...read.keys()].sort()).toEqual([tileKey(0, 0), tileKey(1, 0)]);
    expect(read.get(tileKey(0, 0))?.[0]).toBe(40);
    expect(read.get(tileKey(1, 0))?.[0]).toBe(90);
  });
});

describe("a log and a painting saved at different moments", () => {
  const reopen = async (store: MemoryStore, logPosition: LogPosition) =>
    HistoryRecorder.open(Object.assign(store, { logPosition }) as unknown as PaintingStore);

  it("drops the edits the painting never had, across and inside chunks", async () => {
    const { store, recorder } = await recording();
    stroke(recorder, 10, 1);
    stroke(recorder, 10, 2);
    const saved = recorder.position;
    stroke(recorder, 10, 3);
    await recorder.flush();
    stroke(recorder, 10, 4);
    await recorder.flush();
    const reopened = await reopen(store, saved);
    expect(reopened.info.strokes).toBe(2);
    expect(reopened.info.samples).toBe(20);
    expect(reopened.position).toEqual(saved);
    expect((await reopened.lastStroke())?.samples[0]?.y).toBe(2);
    stroke(reopened, 10, 5);
    await reopened.flush();
    const again = await reopen(store, reopened.position);
    expect(again.info.strokes).toBe(3);
    expect((await again.lastStroke())?.samples[0]?.y).toBe(5);
  });

  it("starts from a picture of the painting when the log is the one that lost edits", async () => {
    const { store, recorder } = await recording();
    stroke(recorder, 10, 1);
    await recorder.flush();
    stroke(recorder, 10, 2);
    const saved = recorder.position;
    const reopened = await reopen(store, saved);
    const painting = new Painting(256, 256);
    painting.paper = [9, 9, 9];
    await reopened.catchUp(painting);
    await reopened.flush();
    const replayed = await replayHistory(store as unknown as PaintingStore);
    expect(replayed?.paper).toEqual([9, 9, 9]);
  });

  it("keeps everything when they agree, or when an older save does not say", async () => {
    const { store, recorder } = await recording();
    stroke(recorder, 10, 1);
    await recorder.flush();
    expect((await reopen(store, recorder.position)).info.strokes).toBe(1);
    const silent = await HistoryRecorder.open(
      Object.assign(store, { logPosition: null }) as unknown as PaintingStore,
    );
    expect(silent.info.strokes).toBe(1);
  });
});
