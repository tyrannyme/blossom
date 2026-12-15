import { describe, expect, it } from "vitest";

import type { Rect } from "./geometry";
import { blankMaskTile, isMaskTileBlank, type LayerMask, type MaskFill } from "./mask";
import { hasPaintOutside, offsetMask, offsetTiles, scaleMask, scaleTiles } from "./resample";
import {
  createTile,
  isTileEmpty,
  TILE_BYTES,
  TILE_SIZE,
  tileKey,
  type Tile,
  type TileMap,
} from "./tiles";

/**
 * The resampler as it was before it learned any shortcuts, kept word for word. Everything the fast
 * one does has to come out as these do, byte for byte, so this is what it is held against.
 */
namespace reference {
  function catmullRom(distance: number): number {
    const t = Math.abs(distance);
    if (t < 1) return 1.5 * t * t * t - 2.5 * t * t + 1;
    if (t < 2) return -0.5 * t * t * t + 2.5 * t * t - 4 * t + 2;
    return 0;
  }

  interface Contribution {
    readonly first: number;
    readonly weights: Float64Array;
  }

  function contributions(
    sourceSize: number,
    targetSize: number,
    smooth: boolean,
  ): readonly Contribution[] {
    const scale = sourceSize / targetSize;
    if (!smooth) {
      return Array.from({ length: targetSize }, (_, index) => ({
        first: Math.min(sourceSize - 1, Math.floor((index + 0.5) * scale)),
        weights: new Float64Array([1]),
      }));
    }
    const filterScale = Math.max(1, scale);
    const support = 2 * filterScale;
    return Array.from({ length: targetSize }, (_, index) => {
      const center = (index + 0.5) * scale;
      const first = Math.floor(center - support);
      const last = Math.ceil(center + support);
      const weights = new Float64Array(last - first + 1);
      let total = 0;
      for (let at = first; at <= last; at += 1) {
        const weight = catmullRom((at + 0.5 - center) / filterScale);
        weights[at - first] = weight;
        total += weight;
      }
      for (let at = 0; at < weights.length; at += 1) {
        weights[at] = (weights[at] as number) / total;
      }
      return { first, weights };
    });
  }

  function occupiedRows(tiles: TileMap): ReadonlySet<number> {
    const rows = new Set<number>();
    for (const key of tiles.keys()) rows.add(Math.floor(key / 65536));
    return rows;
  }

  export function scaleTiles(
    tiles: TileMap,
    sourceWidth: number,
    sourceHeight: number,
    targetWidth: number,
    targetHeight: number,
    smooth: boolean,
  ): TileMap {
    const result: TileMap = new Map();
    if (tiles.size === 0) return result;
    const xs = contributions(sourceWidth, targetWidth, smooth);
    const ys = contributions(sourceHeight, targetHeight, smooth);
    const occupied = occupiedRows(tiles);
    const rows = new Map<number, Float32Array>();
    const free: Float32Array[] = [];
    const empty = new Set<number>();
    const clampY = (y: number) => Math.max(0, Math.min(sourceHeight - 1, y));
    const clampX = (x: number) => Math.max(0, Math.min(sourceWidth - 1, x));

    const source = new Uint8ClampedArray(sourceWidth * 4);
    const scaledRow = (y: number): Float32Array | null => {
      if (empty.has(y)) return null;
      const known = rows.get(y);
      if (known !== undefined) return known;
      const tileRow = Math.floor(y / TILE_SIZE);
      if (!occupied.has(tileRow)) {
        empty.add(y);
        return null;
      }
      source.fill(0);
      let painted = false;
      for (let column = 0; column * TILE_SIZE < sourceWidth; column += 1) {
        const tile = tiles.get(tileKey(column, tileRow));
        if (tile === undefined) continue;
        const left = column * TILE_SIZE;
        const span = Math.min(TILE_SIZE, sourceWidth - left);
        const from = (y - tileRow * TILE_SIZE) * TILE_SIZE * 4;
        source.set(tile.subarray(from, from + span * 4), left * 4);
        painted = true;
      }
      if (!painted) {
        empty.add(y);
        return null;
      }
      const out = free.pop() ?? new Float32Array(targetWidth * 4);
      for (let x = 0; x < targetWidth; x += 1) {
        const { first, weights } = xs[x] as Contribution;
        let red = 0;
        let green = 0;
        let blue = 0;
        let alpha = 0;
        for (let index = 0; index < weights.length; index += 1) {
          const weight = weights[index] as number;
          const at = clampX(first + index) * 4;
          red += (source[at] as number) * weight;
          green += (source[at + 1] as number) * weight;
          blue += (source[at + 2] as number) * weight;
          alpha += (source[at + 3] as number) * weight;
        }
        out[x * 4] = red;
        out[x * 4 + 1] = green;
        out[x * 4 + 2] = blue;
        out[x * 4 + 3] = alpha;
      }
      rows.set(y, out);
      return out;
    };

    const line = new Float32Array(targetWidth * 4);
    for (let targetY = 0; targetY < targetHeight; targetY += 1) {
      const { first, weights } = ys[targetY] as Contribution;
      for (const y of rows.keys()) {
        if (y < clampY(first)) {
          free.push(rows.get(y) as Float32Array);
          rows.delete(y);
        }
      }
      for (const y of empty) if (y < clampY(first)) empty.delete(y);
      line.fill(0);
      let touched = false;
      for (let index = 0; index < weights.length; index += 1) {
        const row = scaledRow(clampY(first + index));
        if (row === null) continue;
        const weight = weights[index] as number;
        touched = true;
        for (let at = 0; at < line.length; at += 1) {
          line[at] = (line[at] as number) + (row[at] as number) * weight;
        }
      }
      if (!touched) continue;
      const tileRow = Math.floor(targetY / TILE_SIZE);
      const y = (targetY - tileRow * TILE_SIZE) * TILE_SIZE;
      for (let x = 0; x < targetWidth; x += 1) {
        const rawAlpha = line[x * 4 + 3] as number;
        if (rawAlpha < 0.5) continue;
        const alpha = Math.min(255, Math.round(rawAlpha));
        if (alpha === 0) continue;
        const column = Math.floor(x / TILE_SIZE);
        const key = tileKey(column, tileRow);
        let tile = result.get(key);
        if (tile === undefined) {
          tile = createTile();
          result.set(key, tile);
        }
        const at = (y + x - column * TILE_SIZE) * 4;
        tile[at] = Math.max(0, Math.min(alpha, line[x * 4] as number));
        tile[at + 1] = Math.max(0, Math.min(alpha, line[x * 4 + 1] as number));
        tile[at + 2] = Math.max(0, Math.min(alpha, line[x * 4 + 2] as number));
        tile[at + 3] = alpha;
      }
    }
    for (const [key, tile] of result) if (isTileEmpty(tile)) result.delete(key);
    return result;
  }

  export function offsetTiles(
    tiles: TileMap,
    width: number,
    height: number,
    offsetX: number,
    offsetY: number,
  ): TileMap {
    const result: TileMap = new Map();
    const aligned = offsetX % TILE_SIZE === 0 && offsetY % TILE_SIZE === 0;
    for (const [key, tile] of tiles) {
      const column = key % 65536;
      const row = Math.floor(key / 65536);
      const left = column * TILE_SIZE + offsetX;
      const top = row * TILE_SIZE + offsetY;
      const right = left + TILE_SIZE;
      const bottom = top + TILE_SIZE;
      if (right <= 0 || bottom <= 0 || left >= width || top >= height) continue;
      if (aligned && left >= 0 && top >= 0 && right <= width && bottom <= height) {
        result.set(tileKey(left / TILE_SIZE, top / TILE_SIZE), tile);
        continue;
      }
      for (let y = Math.max(0, top); y < Math.min(height, bottom); y += 1) {
        const destinationRow = Math.floor(y / TILE_SIZE);
        const sourceAt = (y - top) * TILE_SIZE * 4;
        for (let x = Math.max(0, left); x < Math.min(width, right);) {
          const destinationColumn = Math.floor(x / TILE_SIZE);
          const end = Math.min(width, right, (destinationColumn + 1) * TILE_SIZE);
          const spanStart = sourceAt + (x - left) * 4;
          const span = tile.subarray(spanStart, spanStart + (end - x) * 4);
          let painted = false;
          for (let at = 3; at < span.length; at += 4) {
            if (span[at] !== 0) {
              painted = true;
              break;
            }
          }
          if (painted) {
            const targetKey = tileKey(destinationColumn, destinationRow);
            let target = result.get(targetKey);
            if (target === undefined) {
              target = createTile();
              result.set(targetKey, target);
            }
            const at =
              (y - destinationRow * TILE_SIZE) * TILE_SIZE * 4 +
              (x - destinationColumn * TILE_SIZE) * 4;
            target.set(span, at);
          }
          x = end;
        }
      }
    }
    return result;
  }

  export function offsetMask(
    mask: LayerMask,
    width: number,
    height: number,
    offsetX: number,
    offsetY: number,
  ): TileMap {
    const { fill } = mask;
    const result: TileMap = new Map();
    const aligned = offsetX % TILE_SIZE === 0 && offsetY % TILE_SIZE === 0;
    for (const [key, tile] of mask.tiles) {
      const column = key % 65536;
      const row = Math.floor(key / 65536);
      const left = column * TILE_SIZE + offsetX;
      const top = row * TILE_SIZE + offsetY;
      if (left + TILE_SIZE <= 0 || top + TILE_SIZE <= 0 || left >= width || top >= height) continue;
      if (
        aligned &&
        left >= 0 &&
        top >= 0 &&
        left + TILE_SIZE <= width &&
        top + TILE_SIZE <= height
      ) {
        result.set(tileKey(left / TILE_SIZE, top / TILE_SIZE), tile);
        continue;
      }
      for (let y = Math.max(0, top); y < Math.min(height, top + TILE_SIZE); y += 1) {
        const toRow = Math.floor(y / TILE_SIZE);
        for (let x = Math.max(0, left); x < Math.min(width, left + TILE_SIZE); x += 1) {
          const value = tile[((y - top) * TILE_SIZE + (x - left)) * 4] as number;
          if (value === fill) continue;
          const toColumn = Math.floor(x / TILE_SIZE);
          const toKey = tileKey(toColumn, toRow);
          let target = result.get(toKey);
          if (target === undefined) {
            target = blankMaskTile(fill).slice() as Tile;
            result.set(toKey, target);
          }
          const at = ((y - toRow * TILE_SIZE) * TILE_SIZE + (x - toColumn * TILE_SIZE)) * 4;
          target[at] = value;
          target[at + 1] = value;
          target[at + 2] = value;
        }
      }
    }
    return result;
  }

  export function scaleMask(
    mask: LayerMask,
    sourceWidth: number,
    sourceHeight: number,
    targetWidth: number,
    targetHeight: number,
    smooth: boolean,
  ): TileMap {
    const { fill } = mask;
    const away: TileMap = new Map();
    for (const [key, tile] of mask.tiles) {
      const encoded = createTile();
      for (let at = 0; at < TILE_BYTES; at += 4) {
        const distance = fill === 0 ? (tile[at] as number) : 255 - (tile[at] as number);
        encoded.fill(distance, at, at + 4);
      }
      away.set(key, encoded);
    }
    const result: TileMap = new Map();
    for (const [key, tile] of scaleTiles(
      away,
      sourceWidth,
      sourceHeight,
      targetWidth,
      targetHeight,
      smooth,
    )) {
      const decoded = blankMaskTile(fill).slice() as Tile;
      for (let at = 0; at < TILE_BYTES; at += 4) {
        const distance = tile[at + 3] as number;
        decoded.fill(fill === 0 ? distance : 255 - distance, at, at + 3);
      }
      if (!isMaskTileBlank(decoded, fill)) result.set(key, decoded);
    }
    return result;
  }

  export function hasPaintOutside(tiles: TileMap, rect: Rect): boolean {
    for (const [key, tile] of tiles) {
      const column = key % 65536;
      const row = Math.floor(key / 65536);
      const left = column * TILE_SIZE;
      const top = row * TILE_SIZE;
      if (
        left >= rect.x &&
        top >= rect.y &&
        left + TILE_SIZE <= rect.x + rect.width &&
        top + TILE_SIZE <= rect.y + rect.height
      ) {
        continue;
      }
      for (let y = 0; y < TILE_SIZE; y += 1) {
        for (let x = 0; x < TILE_SIZE; x += 1) {
          const px = left + x;
          const py = top + y;
          if (
            px >= rect.x &&
            py >= rect.y &&
            px < rect.x + rect.width &&
            py < rect.y + rect.height
          ) {
            continue;
          }
          if (tile[(y * TILE_SIZE + x) * 4 + 3] !== 0) return true;
        }
      }
    }
    return false;
  }
}

/** The same numbers every run, so a failure can be found again. */
function randomFrom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

type Kind = "noise" | "flat" | "blocks" | "speckle" | "soft" | "stripes";
const KINDS: readonly Kind[] = ["noise", "flat", "blocks", "speckle", "soft", "stripes"];

/** A tile of one kind of artwork. Premultiplied, except that `speckle` leaves color without alpha. */
function paintTile(kind: Kind, random: () => number): Tile {
  const tile = createTile();
  const flat = [Math.floor(random() * 256), Math.floor(random() * 256), Math.floor(random() * 256)];
  const flatAlpha = 1 + Math.floor(random() * 255);
  for (let y = 0; y < TILE_SIZE; y += 1) {
    for (let x = 0; x < TILE_SIZE; x += 1) {
      const at = (y * TILE_SIZE + x) * 4;
      let alpha = 0;
      let color = flat;
      if (kind === "noise") {
        alpha = Math.floor(random() * 256);
        color = [random() * 256, random() * 256, random() * 256];
      } else if (kind === "flat") {
        alpha = flatAlpha;
      } else if (kind === "blocks") {
        // Large flat areas with hard edges and holes, like flats under line art.
        const cell = (Math.floor(x / 37) * 7 + Math.floor(y / 53) * 13) % 5;
        alpha = cell === 0 ? 0 : cell === 1 ? 255 : flatAlpha;
        color = cell === 2 ? [flat[2] as number, flat[0] as number, flat[1] as number] : flat;
      } else if (kind === "speckle") {
        alpha = random() < 0.02 ? 255 : 0;
        if (alpha === 0 && random() < 0.01) tile[at] = 9;
      } else if (kind === "soft") {
        const distance = Math.hypot(x - 128, y - 128);
        alpha = Math.max(0, Math.min(255, Math.round(255 - distance * 2.2)));
      } else {
        alpha = Math.floor(y / 9) % 2 === 0 ? 255 : x % 64 < 3 ? 120 : 0;
      }
      if (alpha === 0) continue;
      tile[at] = Math.min(alpha, color[0] as number);
      tile[at + 1] = Math.min(alpha, color[1] as number);
      tile[at + 2] = Math.min(alpha, color[2] as number);
      tile[at + 3] = alpha;
    }
  }
  return tile;
}

function randomTiles(random: () => number, width: number, height: number, density = 0.7): TileMap {
  const tiles: TileMap = new Map();
  for (let row = 0; row * TILE_SIZE < height; row += 1) {
    for (let column = 0; column * TILE_SIZE < width; column += 1) {
      if (random() > density) continue;
      const kind = KINDS[Math.floor(random() * KINDS.length)] as Kind;
      tiles.set(tileKey(column, row), paintTile(kind, random));
    }
  }
  return tiles;
}

function randomMask(
  random: () => number,
  width: number,
  height: number,
  fill: MaskFill,
): LayerMask {
  const tiles: TileMap = new Map();
  for (const [key, paint] of randomTiles(random, width, height, 0.6)) {
    const tile = blankMaskTile(fill).slice() as Tile;
    for (let at = 0; at < TILE_BYTES; at += 4) {
      const value = paint[at + 3] as number;
      if (random() < 0.5 && value === 0) continue;
      tile[at] = value;
      tile[at + 1] = value;
      tile[at + 2] = value;
    }
    tiles.set(key, tile);
  }
  return { tiles, fill, enabled: true };
}

/** The same tiles, under the same keys, in the same order, with the same bytes. */
function expectSameTiles(actual: TileMap, expected: TileMap): void {
  expect([...actual.keys()]).toEqual([...expected.keys()]);
  for (const [key, tile] of expected) {
    const other = actual.get(key) as Tile;
    let differs = -1;
    for (let at = 0; at < TILE_BYTES; at += 1) {
      if (tile[at] !== other[at]) {
        differs = at;
        break;
      }
    }
    expect(differs, `tile ${key} at byte ${differs}`).toBe(-1);
  }
}

function copyOf(tiles: TileMap): Map<number, Uint8ClampedArray> {
  return new Map([...tiles].map(([key, tile]) => [key, tile.slice()]));
}

describe("scaleTiles against the plain resampler", () => {
  const sizes: readonly (readonly [number, number, number, number])[] = [
    [512, 512, 256, 256],
    [512, 512, 768, 768],
    [600, 420, 333, 71],
    [300, 700, 1024, 900],
    [520, 300, 37, 23],
    [256, 256, 257, 255],
    [700, 500, 11, 9],
    [64, 64, 600, 1],
    [1, 1, 300, 300],
    [900, 260, 60, 520],
  ];
  for (const [sourceWidth, sourceHeight, targetWidth, targetHeight] of sizes) {
    for (const smooth of [true, false]) {
      const name = `${sourceWidth}x${sourceHeight} to ${targetWidth}x${targetHeight}${smooth ? "" : ", hard edged"}`;
      it(name, () => {
        const random = randomFrom(sourceWidth * 31 + targetWidth * 7 + (smooth ? 1 : 0));
        for (let round = 0; round < 3; round += 1) {
          const tiles = randomTiles(random, sourceWidth, sourceHeight, round === 0 ? 1 : 0.6);
          const before = copyOf(tiles);
          const expected = reference.scaleTiles(
            tiles,
            sourceWidth,
            sourceHeight,
            targetWidth,
            targetHeight,
            smooth,
          );
          const actual = scaleTiles(
            tiles,
            sourceWidth,
            sourceHeight,
            targetWidth,
            targetHeight,
            smooth,
          );
          expectSameTiles(actual, expected);
          expectSameTiles(tiles, before as TileMap);
        }
      });
    }
  }

  it("matches for one kind of artwork at a time", () => {
    const random = randomFrom(77);
    for (const kind of KINDS) {
      const tiles: TileMap = new Map();
      for (let row = 0; row < 2; row += 1) {
        for (let column = 0; column < 3; column += 1) {
          tiles.set(tileKey(column, row), paintTile(kind, random));
        }
      }
      for (const [width, height] of [
        [1152, 768],
        [384, 256],
        [700, 300],
      ] as const) {
        expectSameTiles(
          scaleTiles(tiles, 768, 512, width, height, true),
          reference.scaleTiles(tiles, 768, 512, width, height, true),
        );
      }
    }
  });

  it("matches where one flat color meets another, and where it meets nothing", () => {
    const tiles: TileMap = new Map();
    const left = createTile();
    const right = createTile();
    for (let at = 0; at < TILE_BYTES; at += 4) {
      left.set([40, 90, 200, 255], at);
      right.set([10, 5, 0, 12], at);
    }
    tiles.set(tileKey(0, 0), left);
    tiles.set(tileKey(1, 0), right);
    tiles.set(tileKey(1, 2), left);
    for (const [width, height] of [
      [1024, 1024],
      [400, 300],
      [769, 767],
      [90, 2000],
    ] as const) {
      for (const smooth of [true, false]) {
        expectSameTiles(
          scaleTiles(tiles, 768, 768, width, height, smooth),
          reference.scaleTiles(tiles, 768, 768, width, height, smooth),
        );
      }
    }
  });

  it("matches when thousands of pixels are squeezed into one", () => {
    // With this many inputs to one output, flat color is no longer taken as read.
    for (const [alpha, color] of [
      [255, 255],
      [201, 77],
      [3, 1],
    ] as const) {
      const tile = createTile();
      for (let at = 0; at < TILE_BYTES; at += 4) tile.set([color, color, 0, alpha], at);
      const wide: TileMap = new Map();
      const tall: TileMap = new Map();
      for (let index = 0; index < 24; index += 1) {
        wide.set(tileKey(index, 0), tile);
        tall.set(tileKey(0, index), tile);
      }
      for (const [width, height] of [
        [1, 3],
        [2, 300],
        [5, 1],
      ] as const) {
        expectSameTiles(
          scaleTiles(wide, 6000, 256, width, height, true),
          reference.scaleTiles(wide, 6000, 256, width, height, true),
        );
        expectSameTiles(
          scaleTiles(tall, 256, 6000, height, width, true),
          reference.scaleTiles(tall, 256, 6000, height, width, true),
        );
      }
    }
  });

  it("matches when color is stronger than its alpha", () => {
    const tile = createTile();
    for (let at = 0; at < TILE_BYTES; at += 4) tile.set([250, 3, 200, 40], at);
    const tiles: TileMap = new Map([[tileKey(0, 0), tile]]);
    expectSameTiles(
      scaleTiles(tiles, 256, 256, 400, 380, true),
      reference.scaleTiles(tiles, 256, 256, 400, 380, true),
    );
  });
});

describe("offsetTiles against the plain one", () => {
  it("matches for any offset, on and off tile edges", () => {
    const random = randomFrom(5);
    const offsets = [0, 1, -1, 255, 256, -256, 257, -300, 400, 512, -513, 100, -77];
    for (let round = 0; round < 40; round += 1) {
      const tiles = randomTiles(random, 768, 768);
      const before = copyOf(tiles);
      const width = 1 + Math.floor(random() * 1100);
      const height = 1 + Math.floor(random() * 1100);
      const offsetX = offsets[Math.floor(random() * offsets.length)] as number;
      const offsetY = offsets[Math.floor(random() * offsets.length)] as number;
      const expected = reference.offsetTiles(tiles, width, height, offsetX, offsetY);
      const actual = offsetTiles(tiles, width, height, offsetX, offsetY);
      expectSameTiles(actual, expected);
      expectSameTiles(tiles, before as TileMap);
      // A tile that moved by whole tiles is still the same object.
      for (const [key, tile] of expected) {
        if ([...tiles.values()].includes(tile)) expect(actual.get(key)).toBe(tile);
      }
    }
  });

  it("reads a tile that starts partway into its buffer", () => {
    const random = randomFrom(9);
    const whole = paintTile("noise", random);
    const buffer = new ArrayBuffer(TILE_BYTES + 8);
    const odd = new Uint8ClampedArray(buffer, 3, TILE_BYTES) as Tile;
    odd.set(whole);
    const tiles: TileMap = new Map([[tileKey(0, 0), odd]]);
    expectSameTiles(
      offsetTiles(tiles, 600, 600, 13, 290),
      reference.offsetTiles(tiles, 600, 600, 13, 290),
    );
  });
});

describe("masks against the plain versions", () => {
  it("moves a mask the same way", () => {
    const random = randomFrom(21);
    const offsets = [0, 3, -3, 256, -256, 300, -129, 511];
    for (let round = 0; round < 30; round += 1) {
      const fill: MaskFill = round % 2 === 0 ? 0 : 255;
      const mask = randomMask(random, 768, 512, fill);
      const width = 1 + Math.floor(random() * 1000);
      const height = 1 + Math.floor(random() * 800);
      const offsetX = offsets[Math.floor(random() * offsets.length)] as number;
      const offsetY = offsets[Math.floor(random() * offsets.length)] as number;
      expectSameTiles(
        offsetMask(mask, width, height, offsetX, offsetY),
        reference.offsetMask(mask, width, height, offsetX, offsetY),
      );
    }
  });

  it("scales a mask the same way", () => {
    const random = randomFrom(22);
    for (const fill of [0, 255] as const) {
      for (const [width, height, smooth] of [
        [768, 512, true],
        [256, 200, true],
        [900, 333, true],
        [300, 300, false],
      ] as const) {
        const mask = randomMask(random, 512, 512, fill);
        expectSameTiles(
          scaleMask(mask, 512, 512, width, height, smooth),
          reference.scaleMask(mask, 512, 512, width, height, smooth),
        );
      }
    }
  });
});

describe("hasPaintOutside against the plain one", () => {
  it("agrees for any rectangle", () => {
    const random = randomFrom(31);
    for (let round = 0; round < 300; round += 1) {
      const tiles: TileMap = new Map();
      for (let count = 1 + Math.floor(random() * 3); count > 0; count -= 1) {
        const tile = createTile();
        for (let dots = Math.floor(random() * 3); dots > 0; dots -= 1) {
          const edge = random() < 0.5;
          const x = edge ? (random() < 0.5 ? 0 : TILE_SIZE - 1) : Math.floor(random() * TILE_SIZE);
          const y = edge ? (random() < 0.5 ? 0 : TILE_SIZE - 1) : Math.floor(random() * TILE_SIZE);
          tile[(y * TILE_SIZE + x) * 4 + 3] = 1 + Math.floor(random() * 255);
        }
        tiles.set(tileKey(Math.floor(random() * 3), Math.floor(random() * 3)), tile);
      }
      const rect = {
        x: Math.floor(random() * 600) - 100,
        y: Math.floor(random() * 600) - 100,
        width: 1 + Math.floor(random() * 700),
        height: 1 + Math.floor(random() * 700),
      };
      expect(hasPaintOutside(tiles, rect)).toBe(reference.hasPaintOutside(tiles, rect));
    }
  });
});
