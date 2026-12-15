import { describe, expect, it } from "vitest";

import * as fast from "./thumbnail";
import { createTile, TILE_SIZE, tileKey, type Tile, type TileMap } from "./tiles";

/**
 * Thumbnails are drawn on the painting's own thread shortly after every edit, so they were made
 * quick. What follows is how they were drawn before, kept word for word as the thing to compare
 * against, so that a thumbnail never changes by a single level.
 */

const SAMPLES = 3;

/** A small grey picture of a mask, where an unpainted tile shows as the mask's fill. */
function buildMaskThumbnail(
  tiles: TileMap,
  fill: number,
  documentWidth: number,
  documentHeight: number,
  box: number,
): fast.Thumbnail {
  const scale = Math.min(box / documentWidth, box / documentHeight);
  const width = Math.max(1, Math.round(documentWidth * scale));
  const height = Math.max(1, Math.round(documentHeight * scale));
  const pixels = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const documentY = Math.floor(((y + 0.5) / height) * documentHeight);
      const documentX = Math.floor(((x + 0.5) / width) * documentWidth);
      const tile = tiles.get(
        tileKey(Math.floor(documentX / TILE_SIZE), Math.floor(documentY / TILE_SIZE)),
      );
      const at = ((documentY % TILE_SIZE) * TILE_SIZE + (documentX % TILE_SIZE)) * 4;
      const value = tile === undefined ? fill : (tile[at] as number);
      const out = (y * width + x) * 4;
      pixels[out] = value;
      pixels[out + 1] = value;
      pixels[out + 2] = value;
      pixels[out + 3] = 255;
    }
  }
  return { width, height, pixels };
}

/** A small preview of one layer. It samples tiles directly, so it costs the same at any size. */
function buildThumbnail(
  tiles: TileMap,
  documentWidth: number,
  documentHeight: number,
  box: number,
): fast.Thumbnail {
  const scale = Math.min(box / documentWidth, box / documentHeight);
  const width = Math.max(1, Math.round(documentWidth * scale));
  const height = Math.max(1, Math.round(documentHeight * scale));
  const pixels = new Uint8ClampedArray(width * height * 4);
  const count = SAMPLES * SAMPLES;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let red = 0;
      let green = 0;
      let blue = 0;
      let alpha = 0;
      for (let row = 0; row < SAMPLES; row += 1) {
        const documentY = Math.floor(((y + (row + 0.5) / SAMPLES) / height) * documentHeight);
        const tileRow = Math.floor(documentY / TILE_SIZE);
        for (let column = 0; column < SAMPLES; column += 1) {
          const documentX = Math.floor(((x + (column + 0.5) / SAMPLES) / width) * documentWidth);
          const tileColumn = Math.floor(documentX / TILE_SIZE);
          const tile = tiles.get(tileKey(tileColumn, tileRow));
          if (tile === undefined) continue;
          const at =
            ((documentY - tileRow * TILE_SIZE) * TILE_SIZE + (documentX - tileColumn * TILE_SIZE)) *
            4;
          red += tile[at] as number;
          green += tile[at + 1] as number;
          blue += tile[at + 2] as number;
          alpha += tile[at + 3] as number;
        }
      }
      if (alpha === 0) continue;
      const at = (y * width + x) * 4;
      pixels[at] = (red * 255) / alpha;
      pixels[at + 1] = (green * 255) / alpha;
      pixels[at + 2] = (blue * 255) / alpha;
      pixels[at + 3] = alpha / count;
    }
  }
  return { width, height, pixels };
}

function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Tiles of noise, soft shapes, and nothing, with gaps between them. */
function layer(seed: number, width: number, height: number, holes: number): TileMap {
  const next = random(seed);
  const tiles: TileMap = new Map();
  // A few tiles are painted once and used all over, since painting each afresh is what takes time.
  const painted = [0, 1, 2].map((kind) => {
    const tile = createTile();
    for (let index = 0; index < tile.length; index += 4) {
      const x = (index / 4) % TILE_SIZE;
      const y = Math.floor(index / 4 / TILE_SIZE);
      const alpha =
        kind === 0
          ? next() * 255
          : kind === 1
            ? Math.max(0, 255 - Math.hypot(x - 128, y - 128) * 2)
            : 0;
      tile[index] = next() * alpha;
      tile[index + 1] = next() * alpha;
      tile[index + 2] = next() * alpha;
      tile[index + 3] = alpha;
    }
    return tile;
  });
  for (let row = 0; row * TILE_SIZE < height; row += 1) {
    for (let column = 0; column * TILE_SIZE < width; column += 1) {
      if (next() < holes) continue;
      tiles.set(tileKey(column, row), painted[Math.floor(next() * 3)] as Tile);
    }
  }
  return tiles;
}

/** Comparing byte by byte is far quicker than asking the test runner to compare whole images. */
function firstDifference(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (a.length !== b.length) return Math.min(a.length, b.length);
  for (let index = 0; index < a.length; index += 1) if (a[index] !== b[index]) return index;
  return -1;
}

const DOCUMENTS = [
  [2048, 2048],
  [1024, 512],
  [300, 777],
  [2600, 1500],
  [1, 1],
  [50, 20],
  [257, 255],
  [96, 96],
  [3, 4000],
] as const;

describe("thumbnails match the ones drawn before", () => {
  it("draws the same picture of a layer at any document size", () => {
    for (const [index, [width, height]] of DOCUMENTS.entries()) {
      for (const holes of [0, 0.4, 1]) {
        const tiles = layer(index * 10 + holes * 5, width, height, holes);
        for (const box of [96, 40, 200]) {
          const got = fast.buildThumbnail(tiles, width, height, box);
          const wanted = buildThumbnail(tiles, width, height, box);
          expect([got.width, got.height]).toEqual([wanted.width, wanted.height]);
          expect(firstDifference(got.pixels, wanted.pixels)).toBe(-1);
        }
      }
    }
  });

  it("draws the same picture of a mask, with its fill where nothing is painted", () => {
    for (const [index, [width, height]] of DOCUMENTS.entries()) {
      for (const fill of [0, 255, 90]) {
        const tiles = layer(index * 7 + fill, width, height, 0.5);
        const got = fast.buildMaskThumbnail(tiles, fill, width, height, 96);
        const wanted = buildMaskThumbnail(tiles, fill, width, height, 96);
        expect([got.width, got.height]).toEqual([wanted.width, wanted.height]);
        expect(firstDifference(got.pixels, wanted.pixels)).toBe(-1);
      }
    }
  });
});
