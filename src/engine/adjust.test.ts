import { describe, expect, it } from "vitest";

import {
  applyHsl,
  applyLevels,
  blurReach,
  gaussianBlur,
  isNeutral,
  NEUTRAL_HSL,
  NEUTRAL_LEVELS,
  lightnessHistogram,
} from "./adjust";
import { Painting } from "./painting";
import { selectionFromPolygon } from "./selection";
import { createTile, tileKey, TILE_SIZE, type Tile } from "./tiles";

function solidTile(red: number, green: number, blue: number, alpha = 255): Tile {
  const tile = createTile();
  for (let at = 0; at < tile.length; at += 4) {
    tile[at] = (red * alpha) / 255;
    tile[at + 1] = (green * alpha) / 255;
    tile[at + 2] = (blue * alpha) / 255;
    tile[at + 3] = alpha;
  }
  return tile;
}

function pixel(painting: Painting, id: number, x: number, y: number): number[] {
  const layer = painting.layers.find((candidate) => candidate.id === id);
  const column = Math.floor(x / TILE_SIZE);
  const row = Math.floor(y / TILE_SIZE);
  const tile = layer?.tiles.get(tileKey(column, row));
  if (tile === undefined) return [0, 0, 0, 0];
  const at = ((y - row * TILE_SIZE) * TILE_SIZE + (x - column * TILE_SIZE)) * 4;
  return Array.from(tile.subarray(at, at + 4));
}

function paintedLayer(): { painting: Painting; id: number } {
  const painting = new Painting(512, 512);
  const id = painting.activeLayerId;
  const layer = painting.layers[0];
  layer?.tiles.set(tileKey(0, 0), solidTile(200, 50, 50));
  return { painting, id };
}

describe("color math", () => {
  it("does nothing at neutral settings", () => {
    expect(isNeutral(NEUTRAL_HSL)).toBe(true);
    expect(isNeutral(NEUTRAL_LEVELS)).toBe(true);
    expect(isNeutral({ kind: "blur", radius: 0 })).toBe(true);
    const output = new Float64Array(3);
    applyHsl(0.25, 0.5, 0.75, 0, 0, 0, output);
    expect(Array.from(output)).toEqual([0.25, 0.5, 0.75]);
  });

  it("rotates hue and keeps a gray gray", () => {
    const output = new Float64Array(3);
    applyHsl(1, 0, 0, 120, 0, 0, output);
    expect(Array.from(output).map((value) => Math.round(value * 255))).toEqual([0, 255, 0]);
    applyHsl(0.5, 0.5, 0.5, 90, 0.5, 0, output);
    expect(output[0]).toBeCloseTo(0.5);
    expect(output[2]).toBeCloseTo(0.5);
  });

  it("lightens toward white and darkens toward black", () => {
    const output = new Float64Array(3);
    applyHsl(0.4, 0.4, 0.4, 0, 0, 0.5, output);
    expect(output[0]).toBeCloseTo(0.7);
    applyHsl(0.4, 0.4, 0.4, 0, 0, -0.5, output);
    expect(output[0]).toBeCloseTo(0.2);
  });

  it("levels stretch and clamp", () => {
    expect(applyLevels(0.5, 64, 1, 192, 0, 255)).toBeCloseTo(0.5);
    expect(applyLevels(0.1, 64, 1, 192, 0, 255)).toBe(0);
    expect(applyLevels(0.9, 64, 1, 192, 0, 255)).toBe(1);
    expect(applyLevels(0.5, 0, 2, 255, 0, 255)).toBeCloseTo(Math.sqrt(0.5));
    expect(applyLevels(1, 0, 1, 255, 0, 128)).toBeCloseTo(128 / 255);
  });
});

describe("gaussian blur", () => {
  const width = 32;
  const height = 32;
  it.each([1.5, 8])("keeps a flat field and conserves paint at radius %s", (radius) => {
    const data = new Uint16Array(width * height * 4);
    data.fill(200 * 256);
    gaussianBlur(data, width, height, radius);
    expect(data[((16 * width + 16) * 4) as number]).toBe(200 * 256);
  });

  it("spreads a dot symmetrically and its total stays", () => {
    const data = new Uint16Array(width * height * 4);
    const center = (16 * width + 16) * 4;
    data[center] = 255 * 256;
    gaussianBlur(data, width, height, 3);
    expect(data[center]).toBeGreaterThan(0);
    expect(data[center]).toBeLessThan(255 * 256);
    expect(data[center - 4]).toBe(data[center + 4]);
    expect(data[center - width * 4]).toBe(data[center + width * 4]);
    let total = 0;
    for (let at = 0; at < data.length; at += 4) total += data[at] as number;
    expect(Math.abs(total - 255 * 256)).toBeLessThan(256);
  });

  it("is deterministic", () => {
    const make = () => {
      const data = new Uint16Array(width * height * 4);
      for (let at = 0; at < data.length; at += 1) data[at] = (at * 97) % (255 * 256);
      return data;
    };
    const a = make();
    const b = make();
    gaussianBlur(a, width, height, 9.5);
    gaussianBlur(b, width, height, 9.5);
    expect(a).toEqual(b);
  });

  it("reaches no farther than the reported reach", () => {
    expect(blurReach(2)).toBe(6);
    const data = new Uint16Array(64 * 64 * 4);
    data[(32 * 64 + 32) * 4] = 255 * 256;
    const radius = 10;
    gaussianBlur(data, 64, 64, radius);
    const reach = blurReach(radius);
    expect(data[(32 * 64 + 32 - reach - 1) * 4]).toBe(0);
  });
});

describe("Painting.adjustLayer", () => {
  it("changes color as one undo step, exactly restorable", () => {
    const { painting, id } = paintedLayer();
    const before = pixel(painting, id, 10, 10);
    const dirty = painting.adjustLayer(id, { ...NEUTRAL_HSL, hue: 180 });
    expect(dirty).not.toBeNull();
    const after = pixel(painting, id, 10, 10);
    expect(after).not.toEqual(before);
    expect(after[3]).toBe(255);
    painting.undo();
    expect(pixel(painting, id, 10, 10)).toEqual(before);
    painting.redo();
    expect(pixel(painting, id, 10, 10)).toEqual(after);
  });

  it("respects the selection", () => {
    const { painting, id } = paintedLayer();
    painting.setSelection(selectionFromPolygon([0, 0, 64, 0, 64, 64, 0, 64], 512, 512));
    painting.adjustLayer(id, {
      kind: "levels",
      black: 0,
      gamma: 1,
      white: 255,
      outputBlack: 0,
      outputWhite: 128,
    });
    const inside = pixel(painting, id, 10, 10);
    const outside = pixel(painting, id, 100, 100);
    expect(inside[0]).toBe(Math.round((200 * 128) / 255));
    expect(outside).toEqual([200, 50, 50, 255]);
  });

  it("refuses locked and hidden layers, and leaves no step for a neutral adjustment", () => {
    const { painting, id } = paintedLayer();
    const hadUndo = painting.canUndo;
    expect(painting.adjustLayer(id, NEUTRAL_HSL)).toBeNull();
    expect(painting.canUndo).toBe(hadUndo);
    painting.setLayerField(id, "locked", true);
    expect(painting.adjustLayer(id, { ...NEUTRAL_HSL, hue: 40 })).toBeNull();
    painting.setLayerField(id, "locked", false);
    painting.setLayerField(id, "visible", false);
    expect(painting.adjustLayer(id, { ...NEUTRAL_HSL, hue: 40 })).toBeNull();
  });

  it("blurs across tile edges and off an edge of a selection", () => {
    const painting = new Painting(512, 512);
    const id = painting.activeLayerId;
    const layer = painting.layers[0];
    layer?.tiles.set(tileKey(0, 0), solidTile(255, 255, 255));
    painting.adjustLayer(id, { kind: "blur", radius: 4 });
    const inside = pixel(painting, id, 100, 100);
    expect(inside[3]).toBe(255);
    // The first column of the next tile picks up paint from the tile that was painted.
    expect(pixel(painting, id, 256, 100)[3]).toBeGreaterThan(0);
    expect(pixel(painting, id, 260, 100)[3]).toBeLessThan(
      pixel(painting, id, 256, 100)[3] as number,
    );
    painting.undo();
    expect(pixel(painting, id, 256, 100)).toEqual([0, 0, 0, 0]);
  });

  it("counts only what is shown under the selection for the chart", () => {
    const tiles = new Map([[tileKey(0, 0), solidTile(10, 10, 10)]]);
    const bins = lightnessHistogram(tiles, { x: 0, y: 0, width: 512, height: 512 }, null);
    expect(bins[10]).toBe(TILE_SIZE * TILE_SIZE);
    expect(bins[0]).toBe(0);
  });
});
