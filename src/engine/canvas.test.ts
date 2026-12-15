import { describe, expect, it } from "vitest";

import { packBase, replayEdit, unpackBase } from "./edit-log";
import { decodeProjectFile, encodeProjectFile } from "./project-file";
import { Painting } from "./painting";
import { hasPaintOutside, offsetTiles, scaleTiles } from "./resample";
import { selectionFromPolygon } from "./selection";
import { createTile, tileKey, TILE_SIZE, type Tile, type TileMap } from "./tiles";

function tileWith(pixels: readonly (readonly [number, number, number])[]): Tile {
  const tile = createTile();
  for (const [x, y, alpha] of pixels) {
    const at = (y * TILE_SIZE + x) * 4;
    tile[at] = alpha;
    tile[at + 3] = alpha;
  }
  return tile;
}

function alphaAt(tiles: TileMap, x: number, y: number): number {
  const column = Math.floor(x / TILE_SIZE);
  const row = Math.floor(y / TILE_SIZE);
  const tile = tiles.get(tileKey(column, row));
  if (tile === undefined) return 0;
  return tile[((y - row * TILE_SIZE) * TILE_SIZE + x - column * TILE_SIZE) * 4 + 3] as number;
}

describe("offsetTiles", () => {
  it("moves paint by whole pixels and drops what lands outside", () => {
    const tiles: TileMap = new Map([
      [
        tileKey(0, 0),
        tileWith([
          [3, 4, 255],
          [250, 250, 200],
        ]),
      ],
    ]);
    const moved = offsetTiles(tiles, 200, 200, 10, 20);
    expect(alphaAt(moved, 13, 24)).toBe(255);
    expect(alphaAt(moved, 260 - 200, 270 - 200)).toBe(0);
    expect(moved.size).toBe(1);
  });

  it("keeps the same tile objects for whole-tile moves", () => {
    const tile = tileWith([[1, 1, 255]]);
    const moved = offsetTiles(new Map([[tileKey(0, 0), tile]]), 1024, 1024, TILE_SIZE, 0);
    expect(moved.get(tileKey(1, 0))).toBe(tile);
  });
});

describe("scaleTiles", () => {
  it("doubling a hard dot with nearest keeps it hard", () => {
    const tiles: TileMap = new Map([[tileKey(0, 0), tileWith([[10, 10, 255]])]]);
    const scaled = scaleTiles(tiles, 64, 64, 128, 128, false);
    expect(alphaAt(scaled, 20, 20)).toBe(255);
    expect(alphaAt(scaled, 21, 21)).toBe(255);
    expect(alphaAt(scaled, 22, 22)).toBe(0);
  });

  it("smooth shrinking keeps a flat field flat and never overshoots paint", () => {
    const tile = createTile();
    for (let at = 0; at < tile.length; at += 4) {
      tile[at] = 128;
      tile[at + 1] = 128;
      tile[at + 2] = 128;
      tile[at + 3] = 255;
    }
    const scaled = scaleTiles(new Map([[tileKey(0, 0), tile]]), 256, 256, 64, 64, true);
    expect(alphaAt(scaled, 30, 30)).toBe(255);
    const result = scaled.get(tileKey(0, 0)) as Tile;
    const at = (30 * TILE_SIZE + 30) * 4;
    expect(result[at]).toBe(128);
    for (let index = 0; index < result.length; index += 4) {
      expect(result[index] as number).toBeLessThanOrEqual(result[index + 3] as number);
    }
  });

  it("is the same every time", () => {
    const tiles: TileMap = new Map([
      [
        tileKey(0, 0),
        tileWith([
          [5, 5, 100],
          [40, 50, 220],
        ]),
      ],
    ]);
    const a = scaleTiles(tiles, 128, 128, 333, 71, true);
    const b = scaleTiles(tiles, 128, 128, 333, 71, true);
    expect([...a.entries()]).toEqual([...b.entries()]);
  });
});

describe("hasPaintOutside", () => {
  it("sees paint past an edge and nothing else", () => {
    const tiles: TileMap = new Map([[tileKey(0, 0), tileWith([[200, 10, 255]])]]);
    expect(hasPaintOutside(tiles, { x: 0, y: 0, width: 300, height: 300 })).toBe(false);
    expect(hasPaintOutside(tiles, { x: 0, y: 0, width: 100, height: 300 })).toBe(true);
  });
});

function setup(): Painting {
  const painting = new Painting(512, 512);
  const layer = painting.layers[0];
  layer?.tiles.set(
    tileKey(0, 0),
    tileWith([
      [100, 100, 255],
      [50, 60, 200],
    ]),
  );
  return painting;
}

describe("Painting canvas changes", () => {
  it("resizes as one undo step, and undo restores every pixel and the size", () => {
    const painting = setup();
    const before = new Map(painting.layers[0]?.tiles);
    painting.resizeCanvas(300, 200, 10, 5);
    expect(painting.width).toBe(300);
    expect(painting.height).toBe(200);
    expect(alphaAt(painting.layers[0]?.tiles as TileMap, 110, 105)).toBe(255);
    painting.undo();
    expect(painting.width).toBe(512);
    expect(painting.height).toBe(512);
    expect(painting.layers[0]?.tiles).toEqual(before);
    painting.redo();
    expect(painting.width).toBe(300);
    expect(alphaAt(painting.layers[0]?.tiles as TileMap, 110, 105)).toBe(255);
  });

  it("carries the selection and removes a proposal when the size changes", () => {
    const painting = setup();
    painting.setSelection(selectionFromPolygon([40, 40, 80, 40, 80, 80, 40, 80], 512, 512));
    painting.setProposal({
      edit: { x: 0, y: 0, width: 10, height: 10 },
      tiles: new Map(),
      opacity: 1,
    });
    painting.resizeCanvas(400, 400, 30, 30);
    expect(painting.proposal).toBeNull();
    expect(painting.selection?.bounds).toEqual({ x: 70, y: 70, width: 40, height: 40 });
    painting.undo();
    expect(painting.selection?.bounds).toEqual({ x: 40, y: 40, width: 40, height: 40 });
  });

  it("cropping to the art keeps it, and paint moved off is gone until undo", () => {
    const painting = setup();
    painting.resizeCanvas(100, 100, -60, -60);
    expect(alphaAt(painting.layers[0]?.tiles as TileMap, 40, 40)).toBe(255);
    expect(alphaAt(painting.layers[0]?.tiles as TileMap, 0, 0)).toBe(0);
    painting.undo();
    expect(alphaAt(painting.layers[0]?.tiles as TileMap, 50, 60)).toBe(200);
  });

  it("scales in one step", () => {
    const painting = setup();
    painting.scaleCanvas(1024, 1024, false);
    expect(painting.width).toBe(1024);
    expect(alphaAt(painting.layers[0]?.tiles as TileMap, 200, 200)).toBe(255);
    painting.undo();
    expect(painting.width).toBe(512);
  });

  it("ignores a change to the same size", () => {
    const painting = setup();
    expect(painting.resizeCanvas(512, 512, 0, 0)).toBeNull();
    expect(painting.scaleCanvas(512, 512, true)).toBeNull();
    expect(painting.canUndo).toBe(false);
  });

  it("replays the same as it was done live, and a saved base keeps the new size", () => {
    const live = setup();
    const start = packBase(live);
    const edits = [
      { type: "canvas.size", width: 640, height: 480, offsetX: 16, offsetY: 8 },
      { type: "layer.adjust", id: live.activeLayerId, adjustment: { kind: "blur", radius: 2 } },
      { type: "canvas.scale", width: 320, height: 240, smooth: true },
      { type: "undo" },
      { type: "redo" },
    ] as const;
    for (const edit of edits) replayEdit(live, edit, null);
    const replayed = unpackBase(start);
    for (const edit of edits) replayEdit(replayed, edit, null);
    expect(replayed.width).toBe(320);
    const a = new Uint8ClampedArray(320 * 240 * 4);
    const b = new Uint8ClampedArray(320 * 240 * 4);
    live.composite(live.bounds, a);
    replayed.composite(replayed.bounds, b);
    expect(a).toEqual(b);
    const base = unpackBase(packBase(live));
    expect(base.width).toBe(320);
  });

  it("a saved file keeps a changed size and its pixels", async () => {
    const painting = setup();
    painting.resizeCanvas(300, 200, 10, 5);
    const bytes = await encodeProjectFile(painting.snapshot(), () => Promise.resolve(), []);
    const opened = Painting.fromSnapshot(decodeProjectFile(bytes));
    expect(opened.width).toBe(300);
    expect(opened.height).toBe(200);
    expect(alphaAt(opened.layers[0]?.tiles as TileMap, 110, 105)).toBe(255);
  });
});
