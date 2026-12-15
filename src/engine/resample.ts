import type { Rect } from "./geometry";
import { blankMaskTile, isMaskTileBlank, type LayerMask } from "./mask";
import { createTile, TILE_BYTES, TILE_SIZE, tileKey, type Tile, type TileMap } from "./tiles";
import {
  ALPHA,
  ALPHA_SHIFT,
  BLUE_SHIFT,
  GREEN_SHIFT,
  RED_SHIFT,
  wordAligned,
  wordsOf,
} from "./words";

/** Catmull-Rom. Sharp without the halos a Lanczos filter leaves around ink, and only arithmetic. */
function catmullRom(distance: number): number {
  const t = Math.abs(distance);
  if (t < 1) return 1.5 * t * t * t - 2.5 * t * t + 1;
  if (t < 2) return -0.5 * t * t * t + 2.5 * t * t - 4 * t + 2;
  return 0;
}

/** A flat stretch shorter than this is not worth treating apart from the pixels around it. */
const SHORT_RUN = 8;
/** After this many outputs in a row that were not flat, flat is only looked for now and then. */
const PATIENCE = 4;
const LOOK_EVERY = 8;
/** Past this many inputs to one output, rounding could add up to more than nothing. */
const MOST_TAPS = 4096;

/** Four bytes to build one pixel in, and the same four read as one number. */
const PIXEL = new Uint8ClampedArray(4);
const PIXEL_WORD = new Int32Array(PIXEL.buffer);

/**
 * For each output position, which input positions feed it and by how much. Output `index` reads
 * `positions[at]` with `weights[at]`, for `at` from `starts[index]` up to `starts[index + 1]`.
 */
interface Taps {
  readonly starts: Int32Array;
  /** Held to the image, so an output at the edge reads the edge again rather than past it. */
  readonly positions: Int32Array;
  readonly weights: Float64Array;
  /**
   * Whether inputs that are all the same whole number are sure to weigh out to that number. The
   * weights add up to one, so they do unless there are so many that rounding could pile up.
   */
  readonly steady: Uint8Array;
}

function tapsFor(sourceSize: number, targetSize: number, smooth: boolean): Taps {
  const scale = sourceSize / targetSize;
  const starts = new Int32Array(targetSize + 1);
  const steady = new Uint8Array(targetSize);
  if (!smooth) {
    const positions = new Int32Array(targetSize);
    for (let index = 0; index < targetSize; index += 1) {
      positions[index] = Math.min(sourceSize - 1, Math.floor((index + 0.5) * scale));
      starts[index + 1] = index + 1;
    }
    return {
      starts,
      positions,
      weights: new Float64Array(targetSize).fill(1),
      steady: steady.fill(1),
    };
  }
  // Shrinking widens the filter, so every input pixel still counts for something.
  const filterScale = Math.max(1, scale);
  const support = 2 * filterScale;
  const most = Math.ceil(2 * support) + 3;
  const positions = new Int32Array(targetSize * most);
  const weights = new Float64Array(targetSize * most);
  const row = new Float64Array(most);
  let filled = 0;
  for (let index = 0; index < targetSize; index += 1) {
    const center = (index + 0.5) * scale;
    const first = Math.floor(center - support);
    const last = Math.ceil(center + support);
    let total = 0;
    for (let at = first; at <= last; at += 1) {
      const weight = catmullRom((at + 0.5 - center) / filterScale);
      row[at - first] = weight;
      total += weight;
    }
    // The filter is exactly nothing at its outer ends, and adding nothing changes no sum.
    let from = 0;
    let to = last - first + 1;
    while (from < to && (row[from] as number) / total === 0) from += 1;
    while (to > from && (row[to - 1] as number) / total === 0) to -= 1;
    let reach = 0;
    for (let at = from; at < to; at += 1) {
      const weight = (row[at] as number) / total;
      positions[filled] = Math.max(0, Math.min(sourceSize - 1, first + at));
      weights[filled] = weight;
      reach += Math.abs(weight);
      filled += 1;
    }
    starts[index + 1] = filled;
    // A sum of float32 steps drifts by about one part in 2^24 of its size at each step.
    const drift = (to - from) * reach * 255 * 2 ** -23;
    steady[index] = to - from <= MOST_TAPS && drift < 0.25 ? 1 : 0;
  }
  return { starts, positions, weights, steady };
}

function occupiedRows(tiles: TileMap): ReadonlySet<number> {
  const rows = new Set<number>();
  for (const key of tiles.keys()) rows.add(Math.floor(key / 65536));
  return rows;
}

/** One input row scaled across, and the stretches of it that came out as one flat pixel. */
interface ScaledRow {
  readonly values: Float32Array;
  /** Triples of first column, one past the last, and the pixel. In order, and never overlapping. */
  readonly runs: Int32Array;
  count: number;
}

/**
 * Where every row in a set is the same flat pixel, as triples like a row's own. `into` is the
 * stretches found so far, and comes back narrowed to where `runs` agrees.
 */
function narrow(
  into: Int32Array,
  count: number,
  runs: Int32Array,
  runCount: number,
  output: Int32Array,
): number {
  let written = 0;
  let other = 0;
  for (let index = 0; index < count * 3 && other < runCount * 3; index += 3) {
    const left = into[index] as number;
    const right = into[index + 1] as number;
    const word = into[index + 2] as number;
    while (other < runCount * 3 && (runs[other + 1] as number) <= left) other += 3;
    for (let at = other; at < runCount * 3 && (runs[at] as number) < right; at += 3) {
      if (runs[at + 2] !== word) continue;
      const from = Math.max(left, runs[at] as number);
      const to = Math.min(right, runs[at + 1] as number);
      if (to - from < SHORT_RUN) continue;
      output[written] = from;
      output[written + 1] = to;
      output[written + 2] = word;
      written += 3;
    }
  }
  return written / 3;
}

/** Adds up to four rows into `line`, each by its weight, one float32 step at a time. */
function addRows(
  line: Float32Array,
  from: number,
  to: number,
  rows: readonly Float32Array[],
  weights: readonly number[],
  first: number,
  count: number,
): void {
  const r0 = rows[first] as Float32Array;
  const w0 = weights[first] as number;
  if (count === 1) {
    for (let at = from; at < to; at += 1) line[at] = (line[at] as number) + (r0[at] as number) * w0;
    return;
  }
  const r1 = rows[first + 1] as Float32Array;
  const w1 = weights[first + 1] as number;
  if (count === 2) {
    for (let at = from; at < to; at += 1) {
      line[at] =
        Math.fround((line[at] as number) + (r0[at] as number) * w0) + (r1[at] as number) * w1;
    }
    return;
  }
  const r2 = rows[first + 2] as Float32Array;
  const w2 = weights[first + 2] as number;
  if (count === 3) {
    for (let at = from; at < to; at += 1) {
      line[at] =
        Math.fround(
          Math.fround((line[at] as number) + (r0[at] as number) * w0) + (r1[at] as number) * w1,
        ) +
        (r2[at] as number) * w2;
    }
    return;
  }
  const r3 = rows[first + 3] as Float32Array;
  const w3 = weights[first + 3] as number;
  for (let at = from; at < to; at += 1) {
    line[at] =
      Math.fround(
        Math.fround(
          Math.fround((line[at] as number) + (r0[at] as number) * w0) + (r1[at] as number) * w1,
        ) +
          (r2[at] as number) * w2,
      ) +
      (r3[at] as number) * w3;
  }
}

/**
 * Resamples a whole layer to a new size, line by line, holding only the rows a filter can still
 * reach, so a large painting does not need a large buffer. Premultiplied throughout, since sampling
 * across a soft edge must not bleed the color of empty canvas into the paint.
 *
 * Wherever everything a filter reaches is one flat pixel, the answer is that pixel, and it is
 * written without the arithmetic. Empty canvas is flat too, so a layer with little on it costs
 * little. The filter's weights add up to one, and an output is rounded to a whole number, so the
 * sum could not have come to anything else.
 */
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
  const xs = tapsFor(sourceWidth, targetWidth, smooth);
  const ys = tapsFor(sourceHeight, targetHeight, smooth);
  const occupied = occupiedRows(tiles);
  const rows = new Map<number, ScaledRow>();
  const free: ScaledRow[] = [];
  const empty = new Set<number>();
  const mostRuns = Math.ceil(targetWidth / SHORT_RUN) + 1;

  const source = new Uint8ClampedArray(sourceWidth * 4);
  const sourceWords = wordsOf(source);
  /** The first and last input pixel each output reads. Both only ever grow along a row. */
  const lows = new Int32Array(targetWidth);
  const highs = new Int32Array(targetWidth);
  for (let x = 0; x < targetWidth; x += 1) {
    lows[x] = xs.positions[xs.starts[x] as number] as number;
    highs[x] = xs.positions[(xs.starts[x + 1] as number) - 1] as number;
  }
  // Flat color is only taken as read across the row if every output can take it so.
  const flatAcross = xs.steady.every((steady) => steady !== 0);
  const redAt = RED_SHIFT;
  const greenAt = GREEN_SHIFT;
  const blueAt = BLUE_SHIFT;
  const alphaAt = ALPHA_SHIFT;
  /** One input row, scaled across, or null if nothing is painted on it. */
  const scaledRow = (y: number): ScaledRow | null => {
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
    const row = free.pop() ?? {
      values: new Float32Array(targetWidth * 4),
      runs: new Int32Array(mostRuns * 3),
      count: 0,
    };
    const { values, runs } = row;
    const { starts, positions, weights } = xs;
    let count = 0;
    // The flat stretch of the input found last: its first and last pixel, and what the pixel is.
    let sameFrom = 0;
    let sameUntil = -1;
    let same = 0;
    // How many outputs in a row were not flat. After a few, flat is looked for less often, so a
    // row with nothing flat on it does not pay to keep asking.
    let misses = 0;
    for (let x = 0; x < targetWidth;) {
      const at = x * 4;
      const lowest = lows[x] as number;
      const highest = highs[x] as number;
      if (flatAcross && (misses < PATIENCE || x % LOOK_EVERY === 0)) {
        if (lowest > sameUntil) {
          sameFrom = lowest;
          same = sourceWords[lowest] as number;
          sameUntil = lowest;
          while (sameUntil + 1 < sourceWidth && sourceWords[sameUntil + 1] === same) sameUntil += 1;
        }
        if (lowest >= sameFrom && highest <= sameUntil) {
          // Outputs only move rightward along the input, so every one that still ends inside
          // this stretch is the same flat pixel, and they are filled in together.
          let end = x + 1;
          while (end < targetWidth && (highs[end] as number) <= sameUntil) end += 1;
          values[at] = source[lowest * 4] as number;
          values[at + 1] = source[lowest * 4 + 1] as number;
          values[at + 2] = source[lowest * 4 + 2] as number;
          values[at + 3] = source[lowest * 4 + 3] as number;
          const total = (end - x) * 4;
          for (let filled = 4; filled < total;) {
            const more = Math.min(filled, total - filled);
            values.copyWithin(at + filled, at, at + more);
            filled += more;
          }
          if (end - x >= SHORT_RUN) {
            runs[count * 3] = x;
            runs[count * 3 + 1] = end;
            runs[count * 3 + 2] = same;
            count += 1;
          }
          misses = 0;
          x = end;
          continue;
        }
        misses += 1;
      }
      let red = 0;
      let green = 0;
      let blue = 0;
      let alpha = 0;
      const from = starts[x] as number;
      const to = starts[x + 1] as number;
      if (highest - lowest === to - from - 1) {
        // Away from the edges an output reads pixels that sit side by side.
        for (let index = from, pixel = lowest; index < to; index += 1, pixel += 1) {
          const weight = weights[index] as number;
          const word = sourceWords[pixel] as number;
          red += ((word >>> redAt) & 255) * weight;
          green += ((word >>> greenAt) & 255) * weight;
          blue += ((word >>> blueAt) & 255) * weight;
          alpha += ((word >>> alphaAt) & 255) * weight;
        }
      } else {
        for (let index = from; index < to; index += 1) {
          const weight = weights[index] as number;
          const word = sourceWords[positions[index] as number] as number;
          red += ((word >>> redAt) & 255) * weight;
          green += ((word >>> greenAt) & 255) * weight;
          blue += ((word >>> blueAt) & 255) * weight;
          alpha += ((word >>> alphaAt) & 255) * weight;
        }
      }
      values[at] = red;
      values[at + 1] = green;
      values[at + 2] = blue;
      values[at + 3] = alpha;
      x += 1;
    }
    row.count = count;
    rows.set(y, row);
    return row;
  };

  /** A row with nothing on it is one flat stretch of nothing. */
  const nothing = new Int32Array([0, targetWidth, 0]);
  let flat = new Int32Array(mostRuns * 3);
  let spare = new Int32Array(mostRuns * 3);
  const line = new Float32Array(targetWidth * 4);
  /** One finished row of the result, before it is cut into tiles. */
  const finished = new Uint8ClampedArray(targetWidth * 4);
  const finishedWords = wordsOf(finished);
  const reached: Float32Array[] = [];
  const reachedWeights: number[] = [];

  /** Works out columns `from` to `to` of the finished row from the rows the filter reaches. */
  const blend = (from: number, to: number): void => {
    if (to <= from) return;
    const count = reached.length;
    // All but the last four rows are added up first, and the last four along with the rounding.
    const last = count < 4 ? count : count - 4;
    if (last > 0) {
      line.fill(0, from * 4, to * 4);
      const odd = last % 4;
      if (odd > 0) addRows(line, from * 4, to * 4, reached, reachedWeights, 0, odd);
      for (let first = odd; first < last; first += 4) {
        addRows(line, from * 4, to * 4, reached, reachedWeights, first, 4);
      }
    }
    if (count < 4) {
      for (let x = from; x < to; x += 1) {
        const at = x * 4;
        const rawAlpha = line[at + 3] as number;
        if (rawAlpha < 0.5) {
          finishedWords[x] = 0;
          continue;
        }
        // A sharp filter dips below zero beside an edge, and color can never exceed its own alpha.
        const alpha = Math.min(255, Math.round(rawAlpha));
        finished[at] = Math.max(0, Math.min(alpha, line[at] as number));
        finished[at + 1] = Math.max(0, Math.min(alpha, line[at + 1] as number));
        finished[at + 2] = Math.max(0, Math.min(alpha, line[at + 2] as number));
        finished[at + 3] = alpha;
      }
      return;
    }
    const carried = last > 0;
    const r0 = reached[last] as Float32Array;
    const r1 = reached[last + 1] as Float32Array;
    const r2 = reached[last + 2] as Float32Array;
    const r3 = reached[last + 3] as Float32Array;
    const w0 = reachedWeights[last] as number;
    const w1 = reachedWeights[last + 1] as number;
    const w2 = reachedWeights[last + 2] as number;
    const w3 = reachedWeights[last + 3] as number;
    for (let x = from; x < to; x += 1) {
      const at = x * 4;
      const rawAlpha = Math.fround(
        Math.fround(
          Math.fround(
            Math.fround((carried ? (line[at + 3] as number) : 0) + (r0[at + 3] as number) * w0) +
              (r1[at + 3] as number) * w1,
          ) +
            (r2[at + 3] as number) * w2,
        ) +
          (r3[at + 3] as number) * w3,
      );
      if (rawAlpha < 0.5) {
        finishedWords[x] = 0;
        continue;
      }
      const alpha = Math.min(255, Math.round(rawAlpha));
      const red = Math.fround(
        Math.fround(
          Math.fround(
            Math.fround((carried ? (line[at] as number) : 0) + (r0[at] as number) * w0) +
              (r1[at] as number) * w1,
          ) +
            (r2[at] as number) * w2,
        ) +
          (r3[at] as number) * w3,
      );
      const green = Math.fround(
        Math.fround(
          Math.fround(
            Math.fround((carried ? (line[at + 1] as number) : 0) + (r0[at + 1] as number) * w0) +
              (r1[at + 1] as number) * w1,
          ) +
            (r2[at + 1] as number) * w2,
        ) +
          (r3[at + 1] as number) * w3,
      );
      const blue = Math.fround(
        Math.fround(
          Math.fround(
            Math.fround((carried ? (line[at + 2] as number) : 0) + (r0[at + 2] as number) * w0) +
              (r1[at + 2] as number) * w1,
          ) +
            (r2[at + 2] as number) * w2,
        ) +
          (r3[at + 2] as number) * w3,
      );
      finished[at] = Math.max(0, Math.min(alpha, red));
      finished[at + 1] = Math.max(0, Math.min(alpha, green));
      finished[at + 2] = Math.max(0, Math.min(alpha, blue));
      finished[at + 3] = alpha;
    }
  };

  for (let targetY = 0; targetY < targetHeight; targetY += 1) {
    const from = ys.starts[targetY] as number;
    const to = ys.starts[targetY + 1] as number;
    const first = ys.positions[from] as number;
    // Rows the filter has passed are done, and their buffers can be used again.
    for (const [y, row] of rows) {
      if (y < first) {
        free.push(row);
        rows.delete(y);
      }
    }
    for (const y of empty) if (y < first) empty.delete(y);
    reached.length = 0;
    reachedWeights.length = 0;
    let flatCount = -1;
    for (let index = from; index < to; index += 1) {
      const row = scaledRow(ys.positions[index] as number);
      if (row !== null) {
        reached.push(row.values);
        reachedWeights.push(ys.weights[index] as number);
      }
      if (ys.steady[targetY] === 0) continue;
      const runs = row === null ? nothing : row.runs;
      const runCount = row === null ? 1 : row.count;
      if (flatCount < 0) {
        flat.set(runs.subarray(0, runCount * 3));
        flatCount = runCount;
      } else if (flatCount > 0) {
        flatCount = narrow(flat, flatCount, runs, runCount, spare);
        const swap = flat;
        flat = spare;
        spare = swap;
      }
    }
    if (reached.length === 0) continue;
    let x = 0;
    for (let index = 0; index < flatCount * 3; index += 3) {
      const left = flat[index] as number;
      const right = flat[index + 1] as number;
      const word = flat[index + 2] as number;
      blend(x, left);
      x = right;
      if ((word & ALPHA) === 0) {
        finishedWords.fill(0, left, right);
        continue;
      }
      // What the arithmetic comes to for a flat pixel: itself, with color held to its alpha.
      PIXEL_WORD[0] = word;
      const alpha = PIXEL[3] as number;
      PIXEL[0] = Math.min(alpha, PIXEL[0] as number);
      PIXEL[1] = Math.min(alpha, PIXEL[1] as number);
      PIXEL[2] = Math.min(alpha, PIXEL[2] as number);
      finishedWords.fill(PIXEL_WORD[0] as number, left, right);
    }
    blend(x, targetWidth);
    const tileRow = Math.floor(targetY / TILE_SIZE);
    const rowAt = (targetY - tileRow * TILE_SIZE) * TILE_SIZE * 4;
    for (let left = 0; left < targetWidth; left += TILE_SIZE) {
      const right = Math.min(targetWidth, left + TILE_SIZE);
      let painted = left;
      while (painted < right && finishedWords[painted] === 0) painted += 1;
      if (painted === right) continue;
      const key = tileKey(left / TILE_SIZE, tileRow);
      let tile = result.get(key);
      if (tile === undefined) {
        tile = createTile();
        result.set(key, tile);
      }
      tile.set(finished.subarray(left * 4, right * 4), rowAt);
    }
  }
  return result;
}

/**
 * Moves a layer by whole pixels onto a canvas of a new size, keeping only what lands on it. Tiles
 * that move by whole tiles stay the same objects, which keeps undo history light.
 */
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
    const words = wordsOf(wordAligned(tile));
    const firstX = Math.max(0, left);
    const lastX = Math.min(width, right);
    // A tile lands on at most two tiles across, and a row of it on each is one run of pixels.
    const split = Math.min(lastX, (Math.floor(firstX / TILE_SIZE) + 1) * TILE_SIZE);
    for (let y = Math.max(0, top); y < Math.min(height, bottom); y += 1) {
      const destinationRow = Math.floor(y / TILE_SIZE);
      const sourceAt = (y - top) * TILE_SIZE - left;
      const targetAt = (y - destinationRow * TILE_SIZE) * TILE_SIZE;
      for (let x = firstX; x < lastX;) {
        const end = x < split ? split : lastX;
        let painted = sourceAt + x;
        const stop = sourceAt + end;
        while (painted < stop && ((words[painted] as number) & ALPHA) === 0) painted += 1;
        if (painted < stop) {
          const destinationColumn = Math.floor(x / TILE_SIZE);
          const targetKey = tileKey(destinationColumn, destinationRow);
          let target = result.get(targetKey);
          if (target === undefined) {
            target = createTile();
            result.set(targetKey, target);
          }
          const from = (sourceAt + x) * 4;
          target.set(
            tile.subarray(from, from + (end - x) * 4),
            (targetAt + x - destinationColumn * TILE_SIZE) * 4,
          );
        }
        x = end;
      }
    }
  }
  return result;
}

/**
 * A mask's tiles on a canvas of a new size. Where nobody has painted it, a mask is its fill value,
 * not empty, so a tile the move only partly fills has to start out as fill.
 */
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
    const firstX = Math.max(0, left);
    const lastX = Math.min(width, left + TILE_SIZE);
    const split = Math.min(lastX, (Math.floor(firstX / TILE_SIZE) + 1) * TILE_SIZE);
    for (let y = Math.max(0, top); y < Math.min(height, top + TILE_SIZE); y += 1) {
      const toRow = Math.floor(y / TILE_SIZE);
      const sourceAt = ((y - top) * TILE_SIZE - left) * 4;
      for (let x = firstX; x < lastX;) {
        const end = x < split ? split : lastX;
        const toColumn = Math.floor(x / TILE_SIZE);
        const toKey = tileKey(toColumn, toRow);
        const targetAt = ((y - toRow * TILE_SIZE) * TILE_SIZE - toColumn * TILE_SIZE) * 4;
        let target = result.get(toKey);
        for (; x < end; x += 1) {
          const value = tile[sourceAt + x * 4] as number;
          if (value === fill) continue;
          if (target === undefined) {
            target = blankMaskTile(fill).slice() as Tile;
            result.set(toKey, target);
          }
          const at = targetAt + x * 4;
          target[at] = value;
          target[at + 1] = value;
          target[at + 2] = value;
        }
      }
    }
  }
  return result;
}

/** A mask resampled to a new size. Stored as its distance from fill, so unpainted stays sparse. */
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
      encoded[at] = distance;
      encoded[at + 1] = distance;
      encoded[at + 2] = distance;
      encoded[at + 3] = distance;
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
      const value = fill === 0 ? distance : 255 - distance;
      decoded[at] = value;
      decoded[at + 1] = value;
      decoded[at + 2] = value;
    }
    if (!isMaskTileBlank(decoded, fill)) result.set(key, decoded);
  }
  return result;
}

/** Whether a layer has paint anywhere the new canvas will not cover. */
export function hasPaintOutside(tiles: TileMap, rect: Rect): boolean {
  for (const [key, tile] of tiles) {
    const left = (key % 65536) * TILE_SIZE;
    const top = Math.floor(key / 65536) * TILE_SIZE;
    // The part of this tile the canvas keeps, in the tile's own coordinates.
    const keptLeft = Math.max(0, rect.x - left);
    const keptTop = Math.max(0, rect.y - top);
    const keptRight = Math.min(TILE_SIZE, rect.x + rect.width - left);
    const keptBottom = Math.min(TILE_SIZE, rect.y + rect.height - top);
    if (keptLeft === 0 && keptTop === 0 && keptRight === TILE_SIZE && keptBottom === TILE_SIZE) {
      continue;
    }
    for (let y = 0; y < TILE_SIZE; y += 1) {
      const kept = y >= keptTop && y < keptBottom && keptLeft < keptRight;
      const alpha = y * TILE_SIZE * 4 + 3;
      const before = kept ? keptLeft : TILE_SIZE;
      for (let x = 0; x < before; x += 1) if (tile[alpha + x * 4] !== 0) return true;
      if (!kept) continue;
      for (let x = keptRight; x < TILE_SIZE; x += 1) if (tile[alpha + x * 4] !== 0) return true;
    }
  }
  return false;
}
