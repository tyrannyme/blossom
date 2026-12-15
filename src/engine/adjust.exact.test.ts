import { describe, expect, it } from "vitest";

import * as fast from "./adjust";
import type { Adjustment } from "./adjust";
import { expandRect, intersectRect, unionRect, type Rect } from "./geometry";
import { coverageAt, type Selection } from "./selection";
import {
  createTile,
  forEachTile,
  isTileEmpty,
  TILE_SIZE,
  tileKey,
  type Tile,
  type TileMap,
} from "./tiles";

/**
 * Adjustments were made fast under one rule: not a single pixel may come out differently, because a
 * timelapse replays every edit and has to land on the painting as it was saved. What follows is the
 * engine as it was before, kept word for word as the thing to compare against. It is slow and plain
 * on purpose, and must never be tidied to match the code it checks.
 */

/** A full push triples saturation, past which colors just clip to their fully vivid selves. */
const SATURATION_BOOST = 2;

const clampUnit = (value: number) => Math.max(0, Math.min(1, value));

function hueToChannel(p: number, q: number, t: number): number {
  let h = t;
  if (h < 0) h += 1;
  if (h > 1) h -= 1;
  if (h < 1 / 6) return p + (q - p) * 6 * h;
  if (h < 1 / 2) return q;
  if (h < 2 / 3) return p + (q - p) * (2 / 3 - h) * 6;
  return p;
}

/** Colors live in 0 to 1. `output` is reused for each pixel, so there is nothing to collect. */
function applyHsl(
  red: number,
  green: number,
  blue: number,
  hue: number,
  saturation: number,
  lightness: number,
  output: Float64Array,
): void {
  let r = red;
  let g = green;
  let b = blue;
  if (hue !== 0 || saturation !== 0) {
    const high = Math.max(r, g, b);
    const low = Math.min(r, g, b);
    const light = (high + low) / 2;
    if (high !== low) {
      const spread = high - low;
      let sat = light > 0.5 ? spread / (2 - high - low) : spread / (high + low);
      let h: number;
      if (high === r) h = (g - b) / spread + (g < b ? 6 : 0);
      else if (high === g) h = (b - r) / spread + 2;
      else h = (r - g) / spread + 4;
      h = (((h / 6 + hue / 360) % 1) + 1) % 1;
      sat = clampUnit(
        saturation < 0 ? sat * (1 + saturation) : sat * (1 + saturation * SATURATION_BOOST),
      );
      const q = light < 0.5 ? light * (1 + sat) : light + sat - light * sat;
      const p = 2 * light - q;
      r = hueToChannel(p, q, h + 1 / 3);
      g = hueToChannel(p, q, h);
      b = hueToChannel(p, q, h - 1 / 3);
    }
  }
  if (lightness < 0) {
    r *= 1 + lightness;
    g *= 1 + lightness;
    b *= 1 + lightness;
  } else if (lightness > 0) {
    r += (1 - r) * lightness;
    g += (1 - g) * lightness;
    b += (1 - b) * lightness;
  }
  output[0] = clampUnit(r);
  output[1] = clampUnit(g);
  output[2] = clampUnit(b);
}

function applyLevels(
  value: number,
  black: number,
  gamma: number,
  white: number,
  outputBlack: number,
  outputWhite: number,
): number {
  const low = black / 255;
  const span = Math.max(1 / 255, (white - black) / 255);
  const adjusted =
    gamma === 1
      ? clampUnit((value - low) / span)
      : Math.pow(clampUnit((value - low) / span), 1 / gamma);
  return clampUnit((outputBlack + adjusted * (outputWhite - outputBlack)) / 255);
}

/** The change this makes to a tile's pixels, in `area` and under the selection, if any. */
function adjustColors(
  tiles: TileMap,
  area: Rect,
  selection: Selection | null,
  adjustment: Exclude<Adjustment, { kind: "blur" }>,
): (readonly [number, Tile, Tile | null])[] {
  const changes: (readonly [number, Tile, Tile | null])[] = [];
  const pixel = new Float64Array(3);
  forEachTile(area, (column, row, left, top, right, bottom) => {
    const key = tileKey(column, row);
    const tile = tiles.get(key);
    if (tile === undefined) return;
    const originX = column * TILE_SIZE;
    const originY = row * TILE_SIZE;
    let next: Tile | null = null;
    for (let y = top; y < bottom; y += 1) {
      let at = ((y - originY) * TILE_SIZE + (left - originX)) * 4;
      for (let x = left; x < right; x += 1, at += 4) {
        const alpha = tile[at + 3] as number;
        if (alpha === 0) continue;
        const coverage = selection === null ? 255 : coverageAt(selection, x, y);
        if (coverage === 0) continue;
        const red = (tile[at] as number) / alpha;
        const green = (tile[at + 1] as number) / alpha;
        const blue = (tile[at + 2] as number) / alpha;
        if (adjustment.kind === "hsl") {
          applyHsl(
            red,
            green,
            blue,
            adjustment.hue,
            adjustment.saturation,
            adjustment.lightness,
            pixel,
          );
        } else {
          const { black, gamma, white, outputBlack, outputWhite } = adjustment;
          pixel[0] = applyLevels(red, black, gamma, white, outputBlack, outputWhite);
          pixel[1] = applyLevels(green, black, gamma, white, outputBlack, outputWhite);
          pixel[2] = applyLevels(blue, black, gamma, white, outputBlack, outputWhite);
        }
        const amount = coverage / 255;
        for (let channel = 0; channel < 3; channel += 1) {
          const value =
            (tile[at + channel] as number) * (1 - amount) +
            (pixel[channel] as number) * alpha * amount;
          if (Math.round(value) !== tile[at + channel]) {
            next ??= tile.slice() as Tile;
            next[at + channel] = value;
          }
        }
      }
    }
    if (next !== null) changes.push([key, tile, next]);
  });
  return changes;
}

// Blur

/** Below this, a real Gaussian kernel is cheap and the box approximation would look blocky. */
const KERNEL_SIGMA_LIMIT = 4;
const BOX_PASSES = 3;
/** Blur works in 8.8 fixed point, so rounding at each pass never adds up to visible banding. */
const FIXED_ONE = 256;

function boxRadii(sigma: number): readonly number[] {
  const ideal = Math.sqrt((12 * sigma * sigma) / BOX_PASSES + 1);
  let lower = Math.floor(ideal);
  if (lower % 2 === 0) lower -= 1;
  const upper = lower + 2;
  const count = Math.round(
    (12 * sigma * sigma - BOX_PASSES * lower * lower - 4 * BOX_PASSES * lower - 3 * BOX_PASSES) /
      (-4 * lower - 4),
  );
  return Array.from({ length: BOX_PASSES }, (_, index) =>
    index < count ? (lower - 1) / 2 : (upper - 1) / 2,
  );
}

/** How far paint can travel, so nothing farther off needs reading or writing. */
function blurReach(radius: number): number {
  if (radius <= 0) return 0;
  if (radius < KERNEL_SIGMA_LIMIT) return Math.ceil(radius * 3);
  return boxRadii(radius).reduce((sum, passRadius) => sum + passRadius, 0);
}

function kernel(sigma: number): Float64Array {
  const reach = Math.max(1, Math.ceil(sigma * 3));
  const weights = new Float64Array(reach * 2 + 1);
  let sum = 0;
  for (let index = -reach; index <= reach; index += 1) {
    const weight = Math.exp(-(index * index) / (2 * sigma * sigma));
    weights[index + reach] = weight;
    sum += weight;
  }
  for (let index = 0; index < weights.length; index += 1) {
    weights[index] = (weights[index] as number) / sum;
  }
  return weights;
}

function blurRowsKernel(
  data: Uint16Array,
  width: number,
  height: number,
  weights: Float64Array,
): void {
  const reach = (weights.length - 1) / 2;
  const row = new Uint16Array(width * 4);
  for (let y = 0; y < height; y += 1) {
    const offset = y * width * 4;
    row.set(data.subarray(offset, offset + row.length));
    for (let x = 0; x < width; x += 1) {
      for (let channel = 0; channel < 4; channel += 1) {
        let sum = 0;
        for (let t = -reach; t <= reach; t += 1) {
          const sx = Math.max(0, Math.min(width - 1, x + t));
          sum += (row[sx * 4 + channel] as number) * (weights[t + reach] as number);
        }
        data[offset + x * 4 + channel] = Math.round(sum);
      }
    }
  }
}

function blurColumnsKernel(
  data: Uint16Array,
  width: number,
  height: number,
  weights: Float64Array,
): void {
  const reach = (weights.length - 1) / 2;
  const stride = width * 4;
  // Rows above the current one have been overwritten, so their originals are kept in a ring.
  const past = new Uint16Array(reach * stride);
  const originals = new Uint16Array(stride);
  const rowAt = (rowIndex: number, y: number): Uint16Array => {
    const clamped = Math.max(0, Math.min(height - 1, rowIndex));
    if (clamped >= y) return data.subarray(clamped * stride, (clamped + 1) * stride);
    const slot = clamped % reach;
    return past.subarray(slot * stride, (slot + 1) * stride);
  };
  const line = new Float64Array(stride);
  for (let y = 0; y < height; y += 1) {
    line.fill(0);
    for (let t = -reach; t <= reach; t += 1) {
      const source = rowAt(y + t, y);
      const weight = weights[t + reach] as number;
      for (let at = 0; at < stride; at += 1) {
        line[at] = (line[at] as number) + (source[at] as number) * weight;
      }
    }
    originals.set(data.subarray(y * stride, (y + 1) * stride));
    for (let at = 0; at < stride; at += 1) {
      data[y * stride + at] = Math.round(line[at] as number);
    }
    if (reach > 0) past.set(originals, (y % reach) * stride);
  }
}

function boxRows(data: Uint16Array, width: number, height: number, radius: number): void {
  if (radius <= 0) return;
  const window = radius * 2 + 1;
  const row = new Uint16Array(width * 4);
  for (let y = 0; y < height; y += 1) {
    const offset = y * width * 4;
    row.set(data.subarray(offset, offset + row.length));
    for (let channel = 0; channel < 4; channel += 1) {
      let sum = (row[channel] as number) * (radius + 1);
      for (let i = 1; i <= radius; i += 1) {
        sum += row[Math.min(width - 1, i) * 4 + channel] as number;
      }
      for (let x = 0; x < width; x += 1) {
        data[offset + x * 4 + channel] = Math.round(sum / window);
        const leaving = Math.max(0, x - radius);
        const arriving = Math.min(width - 1, x + radius + 1);
        sum += (row[arriving * 4 + channel] as number) - (row[leaving * 4 + channel] as number);
      }
    }
  }
}

function boxColumns(data: Uint16Array, width: number, height: number, radius: number): void {
  if (radius <= 0) return;
  const stride = width * 4;
  const window = radius * 2 + 1;
  // Rows already written are needed once more, as they slide out of the window.
  const past = new Uint16Array((radius + 1) * stride);
  const sums = new Float64Array(stride);
  const first = data.subarray(0, stride);
  for (let at = 0; at < stride; at += 1) sums[at] = (first[at] as number) * (radius + 1);
  for (let i = 1; i <= radius; i += 1) {
    const row = data.subarray(
      Math.min(height - 1, i) * stride,
      (Math.min(height - 1, i) + 1) * stride,
    );
    for (let at = 0; at < stride; at += 1) sums[at] = (sums[at] as number) + (row[at] as number);
  }
  for (let y = 0; y < height; y += 1) {
    const offset = y * stride;
    const slot = (y % (radius + 1)) * stride;
    past.set(data.subarray(offset, offset + stride), slot);
    for (let at = 0; at < stride; at += 1) {
      data[offset + at] = Math.round((sums[at] as number) / window);
    }
    if (y === height - 1) break;
    const arriving = Math.min(height - 1, y + radius + 1) * stride;
    const leavingIndex = Math.max(0, y - radius);
    const leaving = (leavingIndex % (radius + 1)) * stride;
    for (let at = 0; at < stride; at += 1) {
      sums[at] =
        (sums[at] as number) + (data[arriving + at] as number) - (past[leaving + at] as number);
    }
  }
}

/** Blurs 8.8 fixed-point RGBA in place, holding paint at the edges of the area. */
function gaussianBlur(data: Uint16Array, width: number, height: number, radius: number): void {
  if (radius <= 0 || width === 0 || height === 0) return;
  if (radius < KERNEL_SIGMA_LIMIT) {
    const weights = kernel(radius);
    blurRowsKernel(data, width, height, weights);
    blurColumnsKernel(data, width, height, weights);
    return;
  }
  for (const passRadius of boxRadii(radius)) {
    boxRows(data, width, height, passRadius);
    boxColumns(data, width, height, passRadius);
  }
}

/** The area that blurring can change, and the larger area that has to be read to do it. */
function blurArea(
  tiles: TileMap,
  documentWidth: number,
  documentHeight: number,
  selection: Selection | null,
  radius: number,
  limit: Rect | null,
): { readonly write: Rect; readonly read: Rect } | null {
  const reach = blurReach(radius);
  const document: Rect = { x: 0, y: 0, width: documentWidth, height: documentHeight };
  let content: Rect | null = null;
  for (const key of tiles.keys()) {
    const column = key % 65536;
    const row = Math.floor(key / 65536);
    content = unionRect(content, {
      x: column * TILE_SIZE,
      y: row * TILE_SIZE,
      width: TILE_SIZE,
      height: TILE_SIZE,
    });
  }
  if (content === null) return null;
  let write = selection === null ? expandRect(content, reach) : selection.bounds;
  if (limit !== null) {
    const limited = intersectRect(write, limit);
    if (limited === null) return null;
    write = limited;
  }
  const onCanvas = intersectRect(write, document);
  if (onCanvas === null) return null;
  const read = intersectRect(expandRect(onCanvas, reach), document);
  return read === null ? null : { write: onCanvas, read };
}

function readFixed(tiles: TileMap, area: Rect, output: Uint16Array): void {
  forEachTile(area, (column, row, left, top, right, bottom) => {
    const tile = tiles.get(tileKey(column, row));
    if (tile === undefined) return;
    const originX = column * TILE_SIZE;
    const originY = row * TILE_SIZE;
    for (let y = top; y < bottom; y += 1) {
      let at = ((y - originY) * TILE_SIZE + (left - originX)) * 4;
      let to = ((y - area.y) * area.width + (left - area.x)) * 4;
      for (let x = left; x < right; x += 1) {
        for (let channel = 0; channel < 4; channel += 1) {
          output[to + channel] = (tile[at + channel] as number) * FIXED_ONE;
        }
        at += 4;
        to += 4;
      }
    }
  });
}

/**
 * One channel of a blurred pixel whose shape has to stay the original's: the blur's color, at the
 * alpha that was already there. Only the color moves, so an alpha-locked layer keeps its silhouette.
 */
function keptAlpha(
  fixed: Uint16Array,
  from: number,
  tile: Tile,
  at: number,
  channel: number,
): number {
  const alpha = tile[at + 3] as number;
  if (channel === 3) return alpha;
  const blurredAlpha = fixed[from + 3] as number;
  if (blurredAlpha === 0) return tile[at + channel] as number;
  return Math.min(1, (fixed[from + channel] as number) / blurredAlpha) * alpha;
}

/** Everything a blur changes, as tile replacements. New paint can spread into empty tiles. */
function blurTiles(
  tiles: TileMap,
  documentWidth: number,
  documentHeight: number,
  selection: Selection | null,
  radius: number,
  lockAlpha = false,
): (readonly [number, Tile | null, Tile | null])[] {
  const area = blurArea(tiles, documentWidth, documentHeight, selection, radius, null);
  if (area === null) return [];
  const { write, read } = area;
  const fixed = new Uint16Array(read.width * read.height * 4);
  readFixed(tiles, read, fixed);
  gaussianBlur(fixed, read.width, read.height, radius);

  const changes: (readonly [number, Tile | null, Tile | null])[] = [];
  forEachTile(write, (column, row, left, top, right, bottom) => {
    const key = tileKey(column, row);
    const tile = tiles.get(key) ?? null;
    // With alpha locked nothing may appear on bare canvas, so a tile with no paint is left out.
    if (lockAlpha && tile === null) return;
    const originX = column * TILE_SIZE;
    const originY = row * TILE_SIZE;
    let next: Tile | null = null;
    for (let y = top; y < bottom; y += 1) {
      for (let x = left; x < right; x += 1) {
        const coverage = selection === null ? 255 : coverageAt(selection, x, y);
        if (coverage === 0) continue;
        const from = ((y - read.y) * read.width + x - read.x) * 4;
        const at = ((y - originY) * TILE_SIZE + (x - originX)) * 4;
        const amount = coverage / 255;
        for (let channel = 0; channel < 4; channel += 1) {
          const before = (tile?.[at + channel] ?? 0) as number;
          const blurred = lockAlpha
            ? keptAlpha(fixed, from, tile as Tile, at, channel)
            : (fixed[from + channel] as number) / FIXED_ONE;
          const value = before * (1 - amount) + blurred * amount;
          if (Math.round(value) !== before) {
            next ??= tile === null ? createTile() : (tile.slice() as Tile);
            next[at + channel] = value;
          }
        }
      }
    }
    if (next === null) return;
    if (isTileEmpty(next)) {
      if (tile !== null) changes.push([key, tile, null]);
    } else changes.push([key, tile, next]);
  });
  return changes;
}

/** A preview works at most on this many pixels, so dragging stays quick on a huge painting. */
const PREVIEW_PIXELS = 1_000_000;

interface BlurPreview {
  /** The layer's tiles with `area` replaced by blurred copies. Reuse tiles from `previous`. */
  readonly tiles: TileMap;
  readonly area: Rect;
}

/**
 * A quick look at the blur, for the area on screen only. Past a certain size it is worked out on a
 * shrunken copy, since a screen could not show the difference, and Apply always does the whole layer
 * at full resolution.
 */
function previewBlur(
  tiles: TileMap,
  documentWidth: number,
  documentHeight: number,
  selection: Selection | null,
  radius: number,
  visible: Rect,
  scratch: Map<number, Tile>,
  wrote: (tile: Tile) => void,
  lockAlpha = false,
): BlurPreview | null {
  const area = blurArea(tiles, documentWidth, documentHeight, selection, radius, visible);
  if (area === null) return null;
  const { write, read } = area;
  const divisor = Math.max(1, Math.ceil(Math.sqrt((read.width * read.height) / PREVIEW_PIXELS)));
  const width = Math.max(1, Math.ceil(read.width / divisor));
  const height = Math.max(1, Math.ceil(read.height / divisor));
  const fixed = new Uint16Array(width * height * 4);
  if (divisor === 1) readFixed(tiles, read, fixed);
  else {
    const counts = new Uint16Array(width * height);
    forEachTile(read, (column, row, left, top, right, bottom) => {
      const tile = tiles.get(tileKey(column, row));
      if (tile === undefined) return;
      const originX = column * TILE_SIZE;
      const originY = row * TILE_SIZE;
      for (let y = top; y < bottom; y += 1) {
        const py = Math.floor((y - read.y) / divisor);
        for (let x = left; x < right; x += 1) {
          const px = Math.floor((x - read.x) / divisor);
          const at = ((y - originY) * TILE_SIZE + (x - originX)) * 4;
          const to = (py * width + px) * 4;
          for (let channel = 0; channel < 4; channel += 1) {
            fixed[to + channel] = (fixed[to + channel] as number) + (tile[at + channel] as number);
          }
          counts[py * width + px] = (counts[py * width + px] as number) + 1;
        }
      }
    });
    for (let index = 0; index < counts.length; index += 1) {
      const count = counts[index] as number;
      if (count === 0) continue;
      for (let channel = 0; channel < 4; channel += 1) {
        fixed[index * 4 + channel] = Math.round(
          ((fixed[index * 4 + channel] as number) * FIXED_ONE) / divisor / divisor,
        );
      }
    }
  }
  gaussianBlur(fixed, width, height, radius / divisor);

  const result: TileMap = new Map(tiles);
  forEachTile(write, (column, row, left, top, right, bottom) => {
    const key = tileKey(column, row);
    const base = tiles.get(key) ?? null;
    if (lockAlpha && base === null) return;
    let tile = scratch.get(key);
    if (tile === undefined) {
      tile = createTile();
      scratch.set(key, tile);
    }
    if (base === null) tile.fill(0);
    else tile.set(base);
    const originX = column * TILE_SIZE;
    const originY = row * TILE_SIZE;
    for (let y = top; y < bottom; y += 1) {
      const py = Math.floor((y - read.y) / divisor);
      for (let x = left; x < right; x += 1) {
        const coverage = selection === null ? 255 : coverageAt(selection, x, y);
        if (coverage === 0) continue;
        const px = Math.floor((x - read.x) / divisor);
        const from = (py * width + px) * 4;
        const at = ((y - originY) * TILE_SIZE + (x - originX)) * 4;
        const amount = coverage / 255;
        for (let channel = 0; channel < 4; channel += 1) {
          const before = tile[at + channel] as number;
          const blurred = lockAlpha
            ? keptAlpha(fixed, from, base as Tile, at, channel)
            : (fixed[from + channel] as number) / FIXED_ONE;
          tile[at + channel] = before * (1 - amount) + blurred * amount;
        }
      }
    }
    result.set(key, tile);
    wrote(tile);
  });
  return { tiles: result, area: write };
}

/** Counts each visible pixel's lightness, for the Levels chart, under the selection if any. */
function lightnessHistogram(
  tiles: TileMap,
  area: Rect,
  selection: Selection | null,
): readonly number[] {
  const bins = Array.from({ length: 256 }, () => 0);
  forEachTile(area, (column, row, left, top, right, bottom) => {
    const tile = tiles.get(tileKey(column, row));
    if (tile === undefined) return;
    const originX = column * TILE_SIZE;
    const originY = row * TILE_SIZE;
    for (let y = top; y < bottom; y += 1) {
      let at = ((y - originY) * TILE_SIZE + (left - originX)) * 4;
      for (let x = left; x < right; x += 1, at += 4) {
        const alpha = tile[at + 3] as number;
        if (alpha === 0) continue;
        if (selection !== null && coverageAt(selection, x, y) === 0) continue;
        const red = (tile[at] as number) / alpha;
        const green = (tile[at + 1] as number) / alpha;
        const blue = (tile[at + 2] as number) / alpha;
        const value = Math.round(255 * (0.2126 * red + 0.7152 * green + 0.0722 * blue));
        bins[Math.min(255, value)] = (bins[Math.min(255, value)] as number) + 1;
      }
    }
  });
  return bins;
}

// The comparisons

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

type Texture = "noise" | "flat" | "soft" | "sparse" | "odd";

/** A tile of one kind of paint. "odd" breaks the premultiplied rule, as an imported file might. */
function paintedTile(next: () => number, texture: Texture): Tile {
  const tile = createTile();
  const base = [next() * 255, next() * 255, next() * 255, 40 + next() * 215];
  for (let index = 0; index < tile.length; index += 4) {
    const x = (index / 4) % TILE_SIZE;
    const y = Math.floor(index / 4 / TILE_SIZE);
    let alpha = base[3] as number;
    let shade = 1;
    if (texture === "noise") {
      alpha = next() < 0.1 ? 0 : next() * 255;
      shade = next();
    } else if (texture === "soft") {
      alpha = Math.max(0, 255 - Math.hypot(x - 128, y - 128) * 2.2);
      shade = 0.5 + 0.5 * Math.sin(x / 17) * Math.cos(y / 23);
    } else if (texture === "sparse") {
      alpha = (x * 7 + y * 13) % 97 < 3 ? 255 : 0;
    } else if (texture === "odd") {
      alpha = next() * 255;
    }
    alpha = Math.round(alpha);
    for (let channel = 0; channel < 3; channel += 1) {
      const color = (base[channel] as number) * shade;
      tile[index + channel] = texture === "odd" ? next() * 255 : (color * alpha) / 255;
    }
    tile[index + 3] = alpha;
  }
  return tile;
}

const TEXTURES: readonly Texture[] = ["noise", "flat", "soft", "sparse", "odd"];

function paintedLayer(seed: number, width: number, height: number, holes = 0.25): TileMap {
  const next = random(seed);
  const tiles: TileMap = new Map();
  for (let row = 0; row * TILE_SIZE < height; row += 1) {
    for (let column = 0; column * TILE_SIZE < width; column += 1) {
      if (next() < holes) continue;
      const texture = TEXTURES[Math.floor(next() * TEXTURES.length)] as Texture;
      tiles.set(tileKey(column, row), paintedTile(next, texture));
    }
  }
  return tiles;
}

/** A selection with every kind of coverage in it: none, partial, and full. */
function softSelection(seed: number, bounds: Rect): Selection {
  const next = random(seed);
  const mask = new Uint8Array(bounds.width * bounds.height);
  const centerX = bounds.width * (0.3 + next() * 0.4);
  const centerY = bounds.height * (0.3 + next() * 0.4);
  const reach = Math.min(bounds.width, bounds.height) * (0.3 + next() * 0.3);
  for (let y = 0; y < bounds.height; y += 1) {
    for (let x = 0; x < bounds.width; x += 1) {
      const distance = Math.hypot(x - centerX, y - centerY);
      mask[y * bounds.width + x] = Math.max(0, Math.min(255, (reach - distance) * 12));
    }
  }
  return { bounds, mask };
}

function sameChanges(
  got: readonly (readonly [number, Tile | null, Tile | null])[],
  wanted: readonly (readonly [number, Tile | null, Tile | null])[],
): void {
  expect(got.map(([key]) => key)).toEqual(wanted.map(([key]) => key));
  for (let index = 0; index < wanted.length; index += 1) {
    const [, before, after] = got[index] as readonly [number, Tile | null, Tile | null];
    const [, wantedBefore, wantedAfter] = wanted[index] as readonly [
      number,
      Tile | null,
      Tile | null,
    ];
    // The tile being replaced has to be the very same object, since undo puts it back.
    expect(before).toBe(wantedBefore);
    expect(after === null).toBe(wantedAfter === null);
    if (after !== null && wantedAfter !== null)
      expect(firstDifference(after, wantedAfter)).toBe(-1);
  }
}

function firstDifference(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (a.length !== b.length) return Math.min(a.length, b.length);
  for (let index = 0; index < a.length; index += 1) if (a[index] !== b[index]) return index;
  return -1;
}

const HSL_SETTINGS: readonly Adjustment[] = [
  { kind: "hsl", hue: 40, saturation: 0.3, lightness: -0.1 },
  { kind: "hsl", hue: -180, saturation: -1, lightness: 0.4 },
  { kind: "hsl", hue: 180, saturation: 1, lightness: 1 },
  { kind: "hsl", hue: 0, saturation: 0, lightness: -1 },
  { kind: "hsl", hue: 0, saturation: -0.35, lightness: 0 },
  { kind: "hsl", hue: 117.5, saturation: 0, lightness: 0 },
  { kind: "hsl", hue: -360, saturation: 0.01, lightness: 0.01 },
  { kind: "hsl", hue: 725, saturation: 0.6, lightness: -0.6 },
];

const LEVELS_SETTINGS: readonly Adjustment[] = [
  { kind: "levels", black: 20, gamma: 1.3, white: 230, outputBlack: 0, outputWhite: 255 },
  { kind: "levels", black: 0, gamma: 1, white: 255, outputBlack: 40, outputWhite: 200 },
  { kind: "levels", black: 100, gamma: 0.4, white: 101, outputBlack: 255, outputWhite: 0 },
  { kind: "levels", black: 200, gamma: 2.5, white: 50, outputBlack: 0, outputWhite: 128 },
  { kind: "levels", black: 0, gamma: 1, white: 128, outputBlack: 0, outputWhite: 255 },
];

describe("color adjustments match the engine they replaced", () => {
  it("wraps hue to the same number for any color and setting", () => {
    const next = random(1);
    const got = new Float64Array(3);
    const wanted = new Float64Array(3);
    for (let round = 0; round < 400_000; round += 1) {
      const alpha = 1 + Math.floor(next() * 255);
      const red = Math.floor(next() * (alpha + 1)) / alpha;
      const green = round % 7 === 0 ? red : Math.floor(next() * (alpha + 1)) / alpha;
      const blue = round % 5 === 0 ? green : Math.floor(next() * (alpha + 1)) / alpha;
      const hue = round % 3 === 0 ? Math.round(next() * 360 - 180) : next() * 2000 - 1000;
      const saturation = round % 4 === 0 ? 0 : next() * 2 - 1;
      const lightness = round % 4 === 1 ? 0 : next() * 2 - 1;
      fast.applyHsl(red, green, blue, hue, saturation, lightness, got);
      applyHsl(red, green, blue, hue, saturation, lightness, wanted);
      if (got[0] !== wanted[0] || got[1] !== wanted[1] || got[2] !== wanted[2]) {
        throw new Error(`${red}, ${green}, ${blue} turned by ${hue} came out differently.`);
      }
    }
  });

  it("changes the same pixels of every kind of paint, with and without a selection", () => {
    const width = 700;
    const height = 520;
    const document = { x: 0, y: 0, width, height };
    for (const [index, adjustment] of [...HSL_SETTINGS, ...LEVELS_SETTINGS].entries()) {
      if (adjustment.kind === "blur") continue;
      const tiles = paintedLayer(100 + index, width, height);
      const areas: (readonly [Rect, Selection | null])[] = [
        [document, null],
        [{ x: 37, y: 201, width: 430, height: 290 }, null],
      ];
      const bounds = { x: 90, y: 60, width: 500, height: 400 };
      areas.push([bounds, softSelection(index, bounds)]);
      // An area that only partly overlaps the selection, which the engine never asks for but allows.
      areas.push([{ x: 0, y: 0, width: 300, height: 300 }, softSelection(index + 50, bounds)]);
      areas.push([{ x: 600, y: 470, width: 100, height: 50 }, softSelection(index, bounds)]);
      for (const [area, selection] of areas) {
        sameChanges(
          fast.adjustColors(tiles, area, selection, adjustment),
          adjustColors(tiles, area, selection, adjustment),
        );
      }
    }
  });

  it("reads a tile that sits at an odd place in a file's buffer", () => {
    const next = random(9);
    const painted = paintedTile(next, "noise");
    const buffer = new Uint8ClampedArray(painted.length + 3);
    buffer.set(painted, 3);
    const tile = buffer.subarray(3) as Tile;
    const tiles: TileMap = new Map([[tileKey(0, 0), tile]]);
    const area = { x: 0, y: 0, width: TILE_SIZE, height: TILE_SIZE };
    for (const adjustment of [HSL_SETTINGS[0], LEVELS_SETTINGS[0]]) {
      if (adjustment === undefined || adjustment.kind === "blur") continue;
      sameChanges(
        fast.adjustColors(tiles, area, null, adjustment),
        adjustColors(tiles, area, null, adjustment),
      );
    }
    expect(fast.lightnessHistogram(tiles, area, null)).toEqual(
      lightnessHistogram(tiles, area, null),
    );
  });

  it("reports no change where the old engine reported none", () => {
    const tiles: TileMap = new Map([[tileKey(0, 0), createTile()]]);
    const area = { x: 0, y: 0, width: TILE_SIZE, height: TILE_SIZE };
    const adjustment = HSL_SETTINGS[0];
    if (adjustment === undefined || adjustment.kind === "blur") throw new Error("No setting.");
    expect(fast.adjustColors(tiles, area, null, adjustment)).toEqual([]);
    expect(fast.adjustColors(new Map(), area, null, adjustment)).toEqual([]);
  });

  it("counts the same lightness for every pixel", () => {
    const width = 700;
    const height = 520;
    const tiles = paintedLayer(7, width, height);
    const bounds = { x: 90, y: 60, width: 500, height: 400 };
    const selection = softSelection(3, bounds);
    for (const [area, chosen] of [
      [{ x: 0, y: 0, width, height }, null],
      [{ x: 13, y: 300, width: 300, height: 200 }, null],
      [bounds, selection],
      [{ x: 0, y: 0, width: 250, height: 250 }, selection],
    ] as const) {
      expect(fast.lightnessHistogram(tiles, area, chosen)).toEqual(
        lightnessHistogram(tiles, area, chosen),
      );
    }
  });
});

function fixedPicture(seed: number, width: number, height: number, texture: number): Uint16Array {
  const next = random(seed);
  const data = new Uint16Array(width * height * 4);
  for (let index = 0; index < data.length; index += 1) {
    const x = Math.floor(index / 4) % width;
    if (texture === 0) data[index] = Math.floor(next() * 256) * 256;
    else if (texture === 1) data[index] = next() * 65536;
    else if (texture === 2) data[index] = x % 9 < 4 ? 65535 : 0;
    else if (texture === 3) data[index] = next() < 0.02 ? 255 * 256 : 0;
  }
  if (texture !== 4) return data;
  // Flat color and bare canvas with a few marks on them, where whole stretches are copied along.
  for (let pixel = 0; pixel < width * height; pixel += 1) {
    const x = pixel % width;
    const y = Math.floor(pixel / width);
    const painted = x > width * 0.3 || y > height * 0.6;
    const marked = (x % 61 === 17 && y % 3 === 0) || (y % 47 === 9 && x % 5 < 2);
    for (let channel = 0; channel < 4; channel += 1) {
      const flat = painted ? (40 + channel * 50) * 256 : 0;
      data[pixel * 4 + channel] = marked ? next() * 65536 : flat;
    }
  }
  return data;
}

describe("blur matches the engine it replaced", () => {
  it("blurs any picture to the same values at any radius", () => {
    const sizes = [
      [1, 1],
      [1, 40],
      [40, 1],
      [2, 2],
      [7, 5],
      [33, 21],
      [130, 70],
      [64, 200],
      [300, 90],
    ] as const;
    const radii = [0, 0.2, 0.34, 1, 2.5, 3.99, 4, 4.5, 9.5, 12, 48, 300, 20_000];
    let seed = 0;
    for (const [width, height] of sizes) {
      for (const radius of radii) {
        seed += 1;
        const got = fixedPicture(seed, width, height, seed % 5);
        const wanted = got.slice();
        fast.gaussianBlur(got, width, height, radius);
        gaussianBlur(wanted, width, height, radius);
        const at = firstDifference(got, wanted);
        if (at !== -1) {
          throw new Error(`A ${width}×${height} picture blurred by ${radius} differs at ${at}.`);
        }
      }
    }
  });

  it("rounds the same way when a small blur lands on the edge of a half", () => {
    // Small blurs pair up their samples, and the few sums that come out on the edge of a half are
    // added up again in the old order. A picture this size has a handful of them in each pass.
    for (const radius of [1.3, 3.9]) {
      const got = fixedPicture(77, 640, 640, 1);
      const wanted = got.slice();
      fast.gaussianBlur(got, 640, 640, radius);
      gaussianBlur(wanted, 640, 640, radius);
      expect(firstDifference(got, wanted)).toBe(-1);
    }
  });

  it("reaches as far as it did", () => {
    for (const radius of [0, 0.2, 1, 3.99, 4, 12, 48, 300]) {
      expect(fast.blurReach(radius)).toBe(blurReach(radius));
    }
  });

  const layers = [
    { name: "a layer with gaps", seed: 21, width: 700, height: 520, holes: 0.3 },
    { name: "a full layer", seed: 22, width: 512, height: 512, holes: 0 },
    { name: "a layer off the tile grid", seed: 23, width: 300, height: 777, holes: 0.2 },
    { name: "a layer smaller than a tile", seed: 24, width: 90, height: 60, holes: 0 },
  ];

  for (const { name, seed, width, height, holes } of layers) {
    it(`applies the same blur to ${name}`, () => {
      const tiles = paintedLayer(seed, width, height, holes);
      const inside = {
        x: Math.floor(width * 0.1),
        y: Math.floor(height * 0.15),
        width: Math.floor(width * 0.7),
        height: Math.floor(height * 0.6),
      };
      const selections = [null, softSelection(seed, inside)];
      for (const radius of [0.6, 3, 4, 12, 48, 400]) {
        for (const selection of selections) {
          for (const lockAlpha of [false, true]) {
            sameChanges(
              fast.blurTiles(tiles, width, height, selection, radius, lockAlpha),
              blurTiles(tiles, width, height, selection, radius, lockAlpha),
            );
          }
        }
      }
    });
  }

  it("blurs an empty layer to nothing", () => {
    expect(fast.blurTiles(new Map(), 500, 500, null, 12)).toEqual([]);
  });

  function samePreview(
    tiles: TileMap,
    width: number,
    height: number,
    selection: Selection | null,
    radius: number,
    visible: Rect,
    lockAlpha: boolean,
  ): void {
    // Scratch tiles arrive holding whatever the last frame left in them.
    const stale = (): Map<number, Tile> => {
      const scratch = new Map<number, Tile>();
      const next = random(5);
      for (const key of [0, 1, 65536, 65537]) {
        const tile = createTile();
        for (let index = 0; index < tile.length; index += 1) tile[index] = next() * 255;
        scratch.set(key, tile);
      }
      return scratch;
    };
    const gotWrites: Tile[] = [];
    const wantedWrites: Tile[] = [];
    const gotScratch = stale();
    const wantedScratch = stale();
    const got = fast.previewBlur(
      tiles,
      width,
      height,
      selection,
      radius,
      visible,
      gotScratch,
      (tile) => gotWrites.push(tile),
      lockAlpha,
    );
    const wanted = previewBlur(
      tiles,
      width,
      height,
      selection,
      radius,
      visible,
      wantedScratch,
      (tile) => wantedWrites.push(tile),
      lockAlpha,
    );
    expect(got === null).toBe(wanted === null);
    if (got === null || wanted === null) return;
    expect(got.area).toEqual(wanted.area);
    expect([...got.tiles.keys()]).toEqual([...wanted.tiles.keys()]);
    expect([...gotScratch.keys()]).toEqual([...wantedScratch.keys()]);
    for (const [key, tile] of wanted.tiles) {
      const mine = got.tiles.get(key) as Tile;
      // A tile outside the preview is the layer's own, untouched.
      if (tile === tiles.get(key)) expect(mine).toBe(tile);
      else {
        expect(mine).toBe(gotScratch.get(key));
        const at = firstDifference(mine, tile);
        if (at !== -1) throw new Error(`Tile ${key} differs at ${at} with radius ${radius}.`);
      }
    }
    expect(gotWrites.map((tile) => [...gotScratch.values()].indexOf(tile))).toEqual(
      wantedWrites.map((tile) => [...wantedScratch.values()].indexOf(tile)),
    );
  }

  it("previews the same blur at full size", () => {
    const width = 700;
    const height = 520;
    const tiles = paintedLayer(31, width, height, 0.3);
    const inside = { x: 60, y: 80, width: 480, height: 330 };
    for (const radius of [0.6, 3, 12, 48]) {
      for (const selection of [null, softSelection(4, inside)]) {
        for (const lockAlpha of [false, true]) {
          for (const visible of [
            { x: 0, y: 0, width, height },
            { x: 130, y: 97, width: 333, height: 301 },
            { x: -50, y: 400, width: 200, height: 500 },
            { x: 5000, y: 5000, width: 10, height: 10 },
          ]) {
            samePreview(tiles, width, height, selection, radius, visible, lockAlpha);
          }
        }
      }
    }
  });

  it("previews the same blur on a shrunken copy of a large painting", () => {
    // Past a million pixels the preview works at half size, and past four million at a third.
    for (const [width, height] of [
      [1400, 1100],
      [2300, 1900],
    ] as const) {
      const tiles = paintedLayer(41, width, height, 0.3);
      const inside = { x: 100, y: 50, width: width - 130, height: height - 75 };
      for (const radius of [3, 10, 48]) {
        samePreview(tiles, width, height, null, radius, { x: 0, y: 0, width, height }, false);
      }
      samePreview(tiles, width, height, softSelection(8, inside), 20, inside, false);
      samePreview(tiles, width, height, softSelection(8, inside), 20, inside, true);
      samePreview(tiles, width, height, null, 20, { x: 3, y: 5, width, height }, true);
    }
  });
});
