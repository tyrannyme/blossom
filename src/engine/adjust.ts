import { expandRect, intersectRect, unionRect, type Rect } from "./geometry";
import type { Selection } from "./selection";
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
 * A color or blur change to a layer. Hue is in degrees from -180 to 180. Saturation and lightness
 * run from -1 to 1. Levels are in 0-255 sRGB, as artists know them, and gamma is 1 at the middle.
 */
export type Adjustment =
  | {
      readonly kind: "hsl";
      readonly hue: number;
      readonly saturation: number;
      readonly lightness: number;
    }
  | {
      readonly kind: "levels";
      readonly black: number;
      readonly gamma: number;
      readonly white: number;
      readonly outputBlack: number;
      readonly outputWhite: number;
    }
  | { readonly kind: "blur"; readonly radius: number };

export const NEUTRAL_HSL = { kind: "hsl", hue: 0, saturation: 0, lightness: 0 } as const;
export const NEUTRAL_LEVELS = {
  kind: "levels",
  black: 0,
  gamma: 1,
  white: 255,
  outputBlack: 0,
  outputWhite: 255,
} as const;

/** An adjustment that would change nothing leaves no step in the history. */
export function isNeutral(adjustment: Adjustment): boolean {
  switch (adjustment.kind) {
    case "hsl":
      return adjustment.hue === 0 && adjustment.saturation === 0 && adjustment.lightness === 0;
    case "levels":
      return (
        adjustment.black === 0 &&
        adjustment.gamma === 1 &&
        adjustment.white === 255 &&
        adjustment.outputBlack === 0 &&
        adjustment.outputWhite === 255
      );
    case "blur":
      return adjustment.radius <= 0;
  }
}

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
export function applyHsl(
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
      // Wraps into 0 to 1. Taking the whole part off is the same number a remainder gives, exactly,
      // and far quicker to work out.
      h = h / 6 + hue / 360;
      h = h - Math.trunc(h) + 1;
      h -= Math.trunc(h);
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

export function applyLevels(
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

/**
 * A tile's pixels as whole numbers, so one comparison tells two pixels apart. Only ever compared and
 * copied whole, so the order of the bytes inside never matters.
 */
function wordsOf(pixels: Uint8ClampedArray): Int32Array {
  // A view needs its bytes lined up on fours, which a tile cut out of a file's buffer may not be.
  const aligned = pixels.byteOffset % 4 === 0 ? pixels : pixels.slice();
  // Signed, because a browser handles those quickest and nothing here cares what the number is.
  return new Int32Array(aligned.buffer, aligned.byteOffset, aligned.length >> 2);
}

type HslAdjustment = Extract<Adjustment, { kind: "hsl" }>;
type LevelsAdjustment = Extract<Adjustment, { kind: "levels" }>;
type ColorAdjustment = HslAdjustment | LevelsAdjustment;

/** The adjusted color of the pixel being worked on, not premultiplied. */
const COLOR = new Float64Array(3);

/**
 * Adjusts one pixel and mixes it in by `amount`, writing the channels that moved into `target` if
 * there is one, and says whether any did. A channel that would only round back to what it was is
 * left alone, so it keeps its exact byte.
 */
function mixPixel(
  tile: Tile,
  at: number,
  alpha: number,
  amount: number,
  adjustment: ColorAdjustment,
  target: Tile | null,
): boolean {
  const red = (tile[at] as number) / alpha;
  const green = (tile[at + 1] as number) / alpha;
  const blue = (tile[at + 2] as number) / alpha;
  if (adjustment.kind === "hsl") {
    applyHsl(red, green, blue, adjustment.hue, adjustment.saturation, adjustment.lightness, COLOR);
  } else {
    const { black, gamma, white, outputBlack, outputWhite } = adjustment;
    COLOR[0] = applyLevels(red, black, gamma, white, outputBlack, outputWhite);
    COLOR[1] = applyLevels(green, black, gamma, white, outputBlack, outputWhite);
    COLOR[2] = applyLevels(blue, black, gamma, white, outputBlack, outputWhite);
  }
  let changed = false;
  for (let channel = 0; channel < 3; channel += 1) {
    const before = tile[at + channel] as number;
    const value = before * (1 - amount) + (COLOR[channel] as number) * alpha * amount;
    if (Math.round(value) === before) continue;
    changed = true;
    if (target !== null) target[at + channel] = value;
  }
  return changed;
}

let straightened: Float64Array | null = null;

/**
 * Every premultiplied byte divided by every alpha: a channel's true color from 0 to 1. Dividing is
 * the slowest thing a pixel asks for, and there are few enough answers to work each out just once.
 * It is found at `alpha * 256 + byte`.
 */
function straightColors(): Float64Array {
  if (straightened === null) {
    straightened = new Float64Array(256 * 256);
    for (let alpha = 1; alpha < 256; alpha += 1) {
      for (let byte = 0; byte < 256; byte += 1) straightened[(alpha << 8) | byte] = byte / alpha;
    }
  }
  return straightened;
}

const REMEMBERED_BITS = 14;

/**
 * What is remembered while hue and saturation are applied. They depend on all of a pixel at once,
 * so no table can hold every answer, but paintings repeat their colors heavily, so recent answers
 * are kept and looked up by pixel. An empty slot reads as a clear pixel that stays clear, which is
 * the right answer for one.
 */
interface Remembered {
  readonly pixels: Int32Array;
  readonly answers: Int32Array;
  readonly moved: Uint8Array;
}

/*
 * The functions below each adjust `count` pixels of one row, from pixel `index` of the tile. With
 * nowhere to write yet they stop at the first pixel that needs changing and return how far along it
 * is, so a tile nothing happens to is never copied. Otherwise they write into `target` and return -1.
 *
 * Each is a small function called once per row, because a browser only compiles a function properly
 * once it has been called many times, and an adjustment is a single call from the artist's side.
 */

function hslRow(
  tile: Tile,
  words: Int32Array,
  target: Tile | null,
  targetWords: Int32Array | null,
  index: number,
  count: number,
  mask: Uint8Array | null,
  covered: number,
  adjustment: HslAdjustment,
  remembered: Remembered,
  straight: Float64Array,
): number {
  const { hue, saturation, lightness } = adjustment;
  const { pixels, answers, moved } = remembered;
  // Neighboring pixels are very often the same, and the same pixel always gets the same answer.
  // A clear pixel stays clear, which is where this starts.
  let lastWord = 0;
  let lastAt = 0;
  let lastChanged = false;
  for (let step = 0; step < count; step += 1) {
    const at = index + step;
    if (mask !== null) {
      const coverage = mask[covered + step] as number;
      if (coverage === 0) continue;
      if (coverage !== 255) {
        const alpha = tile[at * 4 + 3] as number;
        if (alpha === 0) continue;
        if (!mixPixel(tile, at * 4, alpha, coverage / 255, adjustment, target)) continue;
        if (target === null) return step;
        continue;
      }
    }
    const word = words[at] as number;
    if (word === lastWord) {
      if (!lastChanged) continue;
      if (targetWords === null) return step;
      targetWords[at] = targetWords[lastAt] as number;
      continue;
    }
    const slot = Math.imul(word, 0x9e3779b1) >>> (32 - REMEMBERED_BITS);
    if (pixels[slot] === word) {
      const changed = moved[slot] === 1;
      if (changed) {
        if (targetWords === null) return step;
        targetWords[at] = answers[slot] as number;
      }
      lastWord = word;
      lastAt = at;
      lastChanged = changed;
      continue;
    }
    const from = at * 4;
    const alpha = tile[from + 3] as number;
    let changed = false;
    if (alpha !== 0) {
      const red = tile[from] as number;
      const green = tile[from + 1] as number;
      const blue = tile[from + 2] as number;
      const row = alpha << 8;
      applyHsl(
        straight[row | red] as number,
        straight[row | green] as number,
        straight[row | blue] as number,
        hue,
        saturation,
        lightness,
        COLOR,
      );
      // At full strength nothing of the old byte is left in the mix, so it is the new color alone.
      const newRed = (COLOR[0] as number) * alpha;
      const newGreen = (COLOR[1] as number) * alpha;
      const newBlue = (COLOR[2] as number) * alpha;
      const redMoved = Math.round(newRed) !== red;
      const greenMoved = Math.round(newGreen) !== green;
      const blueMoved = Math.round(newBlue) !== blue;
      changed = redMoved || greenMoved || blueMoved;
      if (changed) {
        if (target === null || targetWords === null) return step;
        if (redMoved) target[from] = newRed;
        if (greenMoved) target[from + 1] = newGreen;
        if (blueMoved) target[from + 2] = newBlue;
        answers[slot] = targetWords[at] as number;
      }
    }
    pixels[slot] = word;
    moved[slot] = changed ? 1 : 0;
    if (!changed) answers[slot] = word;
    lastWord = word;
    lastAt = at;
    lastChanged = changed;
  }
  return -1;
}

const UNKNOWN = 0xffff;
const MOVED = 0x100;
const ROUNDED = new Uint8ClampedArray(1);

/** What levels make of one channel at one alpha: the new byte, and whether that is a change. */
function levelsAnswer(
  known: Uint16Array,
  adjustment: LevelsAdjustment,
  before: number,
  alpha: number,
): number {
  const { black, gamma, white, outputBlack, outputWhite } = adjustment;
  const color = applyLevels(before / alpha, black, gamma, white, outputBlack, outputWhite);
  // At full strength nothing of the old byte is left in the mix, so it is the new color alone.
  const value = color * alpha;
  let answer = before;
  if (Math.round(value) !== before) {
    ROUNDED[0] = value;
    answer = (ROUNDED[0] as number) | MOVED;
  }
  known[(alpha << 8) | before] = answer;
  return answer;
}

/**
 * Levels treat each channel alone, so the answer depends only on a channel's byte and the pixel's
 * alpha. That is few enough to keep every answer in `known` once it has been worked out.
 */
function levelsRow(
  tile: Tile,
  words: Int32Array,
  target: Tile | null,
  targetWords: Int32Array | null,
  index: number,
  count: number,
  mask: Uint8Array | null,
  covered: number,
  adjustment: LevelsAdjustment,
  known: Uint16Array,
): number {
  let lastWord = 0;
  let lastAt = 0;
  let lastChanged = false;
  for (let step = 0; step < count; step += 1) {
    const at = index + step;
    if (mask !== null) {
      const coverage = mask[covered + step] as number;
      if (coverage === 0) continue;
      if (coverage !== 255) {
        const alpha = tile[at * 4 + 3] as number;
        if (alpha === 0) continue;
        if (!mixPixel(tile, at * 4, alpha, coverage / 255, adjustment, target)) continue;
        if (target === null) return step;
        continue;
      }
    }
    const word = words[at] as number;
    if (word === lastWord) {
      if (!lastChanged) continue;
      if (targetWords === null) return step;
      targetWords[at] = targetWords[lastAt] as number;
      continue;
    }
    const from = at * 4;
    const alpha = tile[from + 3] as number;
    let changed = false;
    if (alpha !== 0) {
      const row = alpha << 8;
      const red = tile[from] as number;
      const green = tile[from + 1] as number;
      const blue = tile[from + 2] as number;
      let r = known[row | red] as number;
      if (r === UNKNOWN) r = levelsAnswer(known, adjustment, red, alpha);
      let g = known[row | green] as number;
      if (g === UNKNOWN) g = levelsAnswer(known, adjustment, green, alpha);
      let b = known[row | blue] as number;
      if (b === UNKNOWN) b = levelsAnswer(known, adjustment, blue, alpha);
      changed = ((r | g | b) & MOVED) !== 0;
      if (changed) {
        if (target === null) return step;
        target[from] = r & 255;
        target[from + 1] = g & 255;
        target[from + 2] = b & 255;
      }
    }
    lastWord = word;
    lastAt = at;
    lastChanged = changed;
  }
  return -1;
}

/** The change this makes to a tile's pixels, in `area` and under the selection, if any. */
export function adjustColors(
  tiles: TileMap,
  area: Rect,
  selection: Selection | null,
  adjustment: ColorAdjustment,
): (readonly [number, Tile, Tile | null])[] {
  const changes: (readonly [number, Tile, Tile | null])[] = [];
  // Nothing outside the selection's bounds is selected, so there is no reason to look there.
  const within = selection === null ? area : intersectRect(area, selection.bounds);
  if (within === null) return changes;
  const remembered: Remembered = {
    pixels: new Int32Array(1 << REMEMBERED_BITS),
    answers: new Int32Array(1 << REMEMBERED_BITS),
    moved: new Uint8Array(1 << REMEMBERED_BITS),
  };
  const known = new Uint16Array(adjustment.kind === "levels" ? 256 * 256 : 0).fill(UNKNOWN);
  const straight = straightColors();
  const mask = selection === null ? null : selection.mask;
  const maskX = selection === null ? 0 : selection.bounds.x;
  const maskY = selection === null ? 0 : selection.bounds.y;
  const maskWidth = selection === null ? 0 : selection.bounds.width;
  forEachTile(within, (column, row, left, top, right, bottom) => {
    const key = tileKey(column, row);
    const tile = tiles.get(key);
    if (tile === undefined) return;
    const words = wordsOf(tile);
    const originX = column * TILE_SIZE;
    const originY = row * TILE_SIZE;
    let next: Tile | null = null;
    let nextWords: Int32Array | null = null;
    for (let y = top; y < bottom; y += 1) {
      let index = (y - originY) * TILE_SIZE + (left - originX);
      let count = right - left;
      let covered = (y - maskY) * maskWidth + (left - maskX);
      // The row is gone over once, or twice if the first change in the tile is found along it.
      for (;;) {
        const first =
          adjustment.kind === "hsl"
            ? hslRow(
                tile,
                words,
                next,
                nextWords,
                index,
                count,
                mask,
                covered,
                adjustment,
                remembered,
                straight,
              )
            : levelsRow(
                tile,
                words,
                next,
                nextWords,
                index,
                count,
                mask,
                covered,
                adjustment,
                known,
              );
        if (first < 0) break;
        next = tile.slice() as Tile;
        nextWords = wordsOf(next);
        index += first;
        count -= first;
        covered += first;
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
export function blurReach(radius: number): number {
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

/*
 * Every pass below is a small function that handles one row and is called once per row. A blur is a
 * single call from the artist's side, and a browser only compiles a function properly once it has
 * been called many times, so one function looping over the whole picture ran half compiled.
 */

/**
 * How near a blurred value has to come to a half before it is worked out again the slow way. The
 * quick sums below differ from the slow one only in their last digits, around one part in a
 * billion of a level, so this is thousands of times more room than they need.
 */
const NEAR_HALF = 1e-6;

/**
 * One value of the kernel along a row, added up first weight first. The last digits of a sum of
 * fractions depend on the order, and this order is the one a painting was made with, so it is the
 * one that decides which way a value on the edge of a half rounds.
 */
function kernelAlongRow(
  row: Uint16Array,
  width: number,
  x: number,
  channel: number,
  weights: Float64Array,
): number {
  const reach = (weights.length - 1) / 2;
  let sum = 0;
  for (let tap = 0; tap < weights.length; tap += 1) {
    const from = Math.max(0, Math.min(width - 1, x + tap - reach));
    sum += (row[from * 4 + channel] as number) * (weights[tap] as number);
  }
  return sum;
}

/**
 * One row of the kernel. Its weights are the same either side of the middle, so each pair of
 * samples is added together first and weighed once, which is nearly half the multiplying. That
 * changes only the last digits of a sum, and a sum is then rounded to a whole number, so the
 * answer is the same unless the sum sits right on a half. Those few are added up again in the
 * original order.
 */
function kernelRow(
  data: Uint16Array,
  offset: number,
  row: Uint16Array,
  rowPairs: Int32Array,
  changes: Int32Array,
  width: number,
  weights: Float64Array,
): void {
  const reach = (weights.length - 1) / 2;
  const middle = weights[reach] as number;
  // How many times the pixel has changed on the way along the row to each place. Where that count
  // is the same at both ends of the kernel, everything under it is one pixel, and the weights add
  // up to one, so the blur of it is that pixel and there is nothing to work out or write.
  let count = 0;
  changes[0] = 0;
  for (let x = 1; x < width; x += 1) {
    if (rowPairs[x * 2] !== rowPairs[x * 2 - 2] || rowPairs[x * 2 + 1] !== rowPairs[x * 2 - 1]) {
      count += 1;
    }
    changes[x] = count;
  }
  if (count === 0) return;
  // Between these the whole kernel is on the row, so no sample needs holding at an edge.
  const inner = Math.min(width, reach);
  const outer = Math.max(inner, width - reach);
  const last = (width - 1) * 4;
  for (let x = 0; x < width; x += 1) {
    if (changes[Math.min(width - 1, x + reach)] === changes[Math.max(0, x - reach)]) continue;
    const center = x * 4;
    let red = (row[center] as number) * middle;
    let green = (row[center + 1] as number) * middle;
    let blue = (row[center + 2] as number) * middle;
    let alpha = (row[center + 3] as number) * middle;
    if (x >= inner && x < outer) {
      for (let tap = 1; tap <= reach; tap += 1) {
        const weight = weights[reach + tap] as number;
        const before = center - tap * 4;
        const after = center + tap * 4;
        red += ((row[before] as number) + (row[after] as number)) * weight;
        green += ((row[before + 1] as number) + (row[after + 1] as number)) * weight;
        blue += ((row[before + 2] as number) + (row[after + 2] as number)) * weight;
        alpha += ((row[before + 3] as number) + (row[after + 3] as number)) * weight;
      }
    } else {
      for (let tap = 1; tap <= reach; tap += 1) {
        const weight = weights[reach + tap] as number;
        const before = Math.max(0, center - tap * 4);
        const after = Math.min(last, center + tap * 4);
        red += ((row[before] as number) + (row[after] as number)) * weight;
        green += ((row[before + 1] as number) + (row[after + 1] as number)) * weight;
        blue += ((row[before + 2] as number) + (row[after + 2] as number)) * weight;
        alpha += ((row[before + 3] as number) + (row[after + 3] as number)) * weight;
      }
    }
    // Rounding is adding a half and dropping the fraction, which storing a whole number does.
    red += 0.5;
    green += 0.5;
    blue += 0.5;
    alpha += 0.5;
    const redPart = red - Math.floor(red);
    const greenPart = green - Math.floor(green);
    const bluePart = blue - Math.floor(blue);
    const alphaPart = alpha - Math.floor(alpha);
    const to = offset + center;
    if (
      redPart < NEAR_HALF ||
      redPart > 1 - NEAR_HALF ||
      greenPart < NEAR_HALF ||
      greenPart > 1 - NEAR_HALF ||
      bluePart < NEAR_HALF ||
      bluePart > 1 - NEAR_HALF ||
      alphaPart < NEAR_HALF ||
      alphaPart > 1 - NEAR_HALF
    ) {
      data[to] = Math.round(kernelAlongRow(row, width, x, 0, weights));
      data[to + 1] = Math.round(kernelAlongRow(row, width, x, 1, weights));
      data[to + 2] = Math.round(kernelAlongRow(row, width, x, 2, weights));
      data[to + 3] = Math.round(kernelAlongRow(row, width, x, 3, weights));
      continue;
    }
    data[to] = red;
    data[to + 1] = green;
    data[to + 2] = blue;
    data[to + 3] = alpha;
  }
}

function blurRowsKernel(
  data: Uint16Array,
  width: number,
  height: number,
  weights: Float64Array,
): void {
  const stride = width * 4;
  const row = new Uint16Array(stride);
  const rowPairs = new Int32Array(row.buffer);
  const changes = new Int32Array(width);
  for (let y = 0; y < height; y += 1) {
    const offset = y * stride;
    row.set(data.subarray(offset, offset + stride));
    kernelRow(data, offset, row, rowPairs, changes, width, weights);
  }
}

/** Starts a run of sums with the middle weight. */
function kernelStart(
  line: Float64Array,
  from: Uint16Array,
  at: number,
  weight: number,
  count: number,
): void {
  for (let index = 0; index < count; index += 1) {
    line[index] = (from[at + index] as number) * weight;
  }
}

/** Adds the two rows the same distance above and below, which share a weight, to a run of sums. */
function kernelAdd(
  line: Float64Array,
  above: Uint16Array,
  aboveAt: number,
  below: Uint16Array,
  belowAt: number,
  weight: number,
  count: number,
): void {
  for (let index = 0; index < count; index += 1) {
    line[index] =
      (line[index] as number) +
      ((above[aboveAt + index] as number) + (below[belowAt + index] as number)) * weight;
  }
}

/**
 * One value of the kernel down a column, added up first weight first, for a value on the edge of
 * a half. Rows up to and including `y` are read from the ring of originals.
 */
function kernelDownColumn(
  data: Uint16Array,
  past: Uint16Array,
  kept: number,
  y: number,
  lastRow: number,
  stride: number,
  index: number,
  weights: Float64Array,
): number {
  const reach = (weights.length - 1) / 2;
  let sum = 0;
  for (let tap = 0; tap < weights.length; tap += 1) {
    const row = Math.max(0, Math.min(lastRow, y + tap - reach));
    const value = row > y ? data[row * stride + index] : past[(row % kept) * stride + index];
    sum += (value as number) * (weights[tap] as number);
  }
  return sum;
}

/** Rounds a run of sums into the image, working out again any that sit on the edge of a half. */
function kernelSettle(
  data: Uint16Array,
  past: Uint16Array,
  kept: number,
  y: number,
  lastRow: number,
  line: Float64Array,
  first: number,
  count: number,
  stride: number,
  weights: Float64Array,
): void {
  const offset = y * stride + first;
  for (let index = 0; index < count; index += 1) {
    const sum = (line[index] as number) + 0.5;
    const part = sum - Math.floor(sum);
    data[offset + index] =
      part < NEAR_HALF || part > 1 - NEAR_HALF
        ? Math.round(kernelDownColumn(data, past, kept, y, lastRow, stride, first + index, weights))
        : sum;
  }
}

/** Notes, for each column, that `row` is the latest one whose pixel differs from the row above. */
function noteChanges(
  pairs: Int32Array,
  row: number,
  pairStride: number,
  changed: Int32Array,
): void {
  const here = row * pairStride;
  const above = here - pairStride;
  for (let x = 0; x < changed.length; x += 1) {
    if (
      pairs[here + x * 2] !== pairs[above + x * 2] ||
      pairs[here + x * 2 + 1] !== pairs[above + x * 2 + 1]
    ) {
      changed[x] = row;
    }
  }
}

/**
 * The stretches of a row whose columns have changed since `since`, as starts and ends in `runs`.
 * Returns how many there are.
 */
function changedRuns(changed: Int32Array, since: number, runs: Int32Array): number {
  let count = 0;
  let x = 0;
  const width = changed.length;
  while (x < width) {
    while (x < width && (changed[x] as number) <= since) x += 1;
    if (x === width) break;
    runs[count * 2] = x;
    while (x < width && (changed[x] as number) > since) x += 1;
    runs[count * 2 + 1] = x;
    count += 1;
  }
  return count;
}

function blurColumnsKernel(
  data: Uint16Array,
  width: number,
  height: number,
  weights: Float64Array,
): void {
  const reach = (weights.length - 1) / 2;
  const stride = width * 4;
  // Rows above the current one have been overwritten, so their originals are kept in a ring. It
  // holds the current row as well, which a value being worked out again still needs.
  const kept = reach + 1;
  const past = new Uint16Array(kept * stride);
  const line = new Float64Array(stride);
  const lastRow = height - 1;
  // As along a row, a column that is one pixel all the way under the kernel blurs to that pixel,
  // so only columns that changed somewhere under it are worked out. Rows are compared before any
  // of them has been written, as the kernel first reaches them.
  const pairs = new Int32Array(data.buffer, data.byteOffset, data.length >> 1);
  const changed = new Int32Array(width);
  const runs = new Int32Array(width + 2);
  let compared = 0;
  for (let y = 0; y < height; y += 1) {
    const offset = y * stride;
    const through = Math.min(lastRow, y + reach);
    for (; compared < through; compared += 1) noteChanges(pairs, compared + 1, width * 2, changed);
    const count = changedRuns(changed, Math.max(0, y - reach), runs);
    // The row is put away before anything is written, so every run reads it from the ring.
    const saved = (y % kept) * stride;
    past.set(data.subarray(offset, offset + stride), saved);
    for (let run = 0; run < count; run += 1) {
      const first = (runs[run * 2] as number) * 4;
      const length = (runs[run * 2 + 1] as number) * 4 - first;
      kernelStart(line, past, saved + first, weights[reach] as number, length);
      for (let tap = 1; tap <= reach; tap += 1) {
        const above = Math.max(0, y - tap);
        const below = Math.min(lastRow, y + tap);
        kernelAdd(
          line,
          past,
          (above % kept) * stride + first,
          below > y ? data : past,
          (below > y ? below : below % kept) * stride + first,
          weights[reach + tap] as number,
          length,
        );
      }
      kernelSettle(data, past, kept, y, lastRow, line, first, length, stride, weights);
    }
  }
}

/** How often a row is checked for a stretch where nothing changes, in pixels. */
const PROBE = 16;

/**
 * One row of an average over `radius` pixels either side. The window always holds an odd number of
 * whole values, so its average is never within reach of a half, and multiplying by the window's
 * share then cutting off after adding a half lands on the same whole number that rounding a division
 * does. A division for every value is what made this slow.
 *
 * Where the pixel coming into the window is the one going out, the sums stay as they were and so
 * does the answer, which is simply copied along. That is all of a flat fill and all of bare canvas.
 * Looking for it at every pixel would cost more than it saves on paint with any texture, so the row
 * is only checked every few pixels, and a stretch is followed once one has been found. `pairs` and
 * `rowPairs` are the same values two channels at a time, so a whole pixel is compared or copied in
 * two steps.
 */
function boxRow(
  data: Uint16Array,
  pairs: Int32Array,
  offset: number,
  row: Uint16Array,
  rowPairs: Int32Array,
  width: number,
  radius: number,
  share: number,
): void {
  // Between these the window is whole, so nothing is held at an edge.
  const inner = Math.min(width, radius);
  const outer = Math.max(inner, width - radius - 1);
  const ahead = (radius + 1) * 4;
  const behind = radius * 4;
  let red = (row[0] as number) * (radius + 1);
  let green = (row[1] as number) * (radius + 1);
  let blue = (row[2] as number) * (radius + 1);
  let alpha = (row[3] as number) * (radius + 1);
  for (let i = 1; i <= radius; i += 1) {
    const at = Math.min(width - 1, i) * 4;
    red += row[at] as number;
    green += row[at + 1] as number;
    blue += row[at + 2] as number;
    alpha += row[at + 3] as number;
  }
  let to = offset;
  let x = 0;
  for (; x < inner; x += 1, to += 4) {
    data[to] = red * share + 0.5;
    data[to + 1] = green * share + 0.5;
    data[to + 2] = blue * share + 0.5;
    data[to + 3] = alpha * share + 0.5;
    const arriving = Math.min(width - 1, x + radius + 1) * 4;
    red += (row[arriving] as number) - (row[0] as number);
    green += (row[arriving + 1] as number) - (row[1] as number);
    blue += (row[arriving + 2] as number) - (row[2] as number);
    alpha += (row[arriving + 3] as number) - (row[3] as number);
  }
  while (x < outer) {
    const probe = Math.min(outer, x + PROBE);
    for (; x < probe; x += 1, to += 4) {
      data[to] = red * share + 0.5;
      data[to + 1] = green * share + 0.5;
      data[to + 2] = blue * share + 0.5;
      data[to + 3] = alpha * share + 0.5;
      const arriving = to - offset + ahead;
      const leaving = to - offset - behind;
      red += (row[arriving] as number) - (row[leaving] as number);
      green += (row[arriving + 1] as number) - (row[leaving + 1] as number);
      blue += (row[arriving + 2] as number) - (row[leaving + 2] as number);
      alpha += (row[arriving + 3] as number) - (row[leaving + 3] as number);
    }
    if (x >= outer) break;
    let arriving = (to - offset + ahead) >> 1;
    let leaving = (to - offset - behind) >> 1;
    if (
      rowPairs[arriving] !== rowPairs[leaving] ||
      rowPairs[arriving + 1] !== rowPairs[leaving + 1]
    ) {
      continue;
    }
    // This pixel's answer holds for as long as the same pixel keeps coming in as goes out.
    data[to] = red * share + 0.5;
    data[to + 1] = green * share + 0.5;
    data[to + 2] = blue * share + 0.5;
    data[to + 3] = alpha * share + 0.5;
    const low = pairs[to >> 1] as number;
    const high = pairs[(to >> 1) + 1] as number;
    do {
      x += 1;
      to += 4;
      arriving += 2;
      leaving += 2;
      if (x >= outer) break;
      pairs[to >> 1] = low;
      pairs[(to >> 1) + 1] = high;
    } while (
      rowPairs[arriving] === rowPairs[leaving] &&
      rowPairs[arriving + 1] === rowPairs[leaving + 1]
    );
    if (x >= outer) break;
    // The stretch ended here: this pixel has its answer, and the window moves on as usual.
    red += (row[arriving * 2] as number) - (row[leaving * 2] as number);
    green += (row[arriving * 2 + 1] as number) - (row[leaving * 2 + 1] as number);
    blue += (row[arriving * 2 + 2] as number) - (row[leaving * 2 + 2] as number);
    alpha += (row[arriving * 2 + 3] as number) - (row[leaving * 2 + 3] as number);
    x += 1;
    to += 4;
  }
  for (; x < width; x += 1, to += 4) {
    data[to] = red * share + 0.5;
    data[to + 1] = green * share + 0.5;
    data[to + 2] = blue * share + 0.5;
    data[to + 3] = alpha * share + 0.5;
    const arriving = Math.min(width - 1, x + radius + 1) * 4;
    const leaving = Math.max(0, x - radius) * 4;
    red += (row[arriving] as number) - (row[leaving] as number);
    green += (row[arriving + 1] as number) - (row[leaving + 1] as number);
    blue += (row[arriving + 2] as number) - (row[leaving + 2] as number);
    alpha += (row[arriving + 3] as number) - (row[leaving + 3] as number);
  }
}

function boxRows(data: Uint16Array, width: number, height: number, radius: number): void {
  if (radius <= 0) return;
  const stride = width * 4;
  const share = 1 / (radius * 2 + 1);
  const row = new Uint16Array(stride);
  const rowPairs = new Int32Array(row.buffer);
  const pairs = new Int32Array(data.buffer, data.byteOffset, data.length >> 1);
  for (let y = 0; y < height; y += 1) {
    const offset = y * stride;
    row.set(data.subarray(offset, offset + stride));
    boxRow(data, pairs, offset, row, rowPairs, width, radius, share);
  }
}

function boxSettle(
  data: Uint16Array,
  offset: number,
  sums: Float64Array,
  share: number,
  stride: number,
): void {
  for (let at = 0; at < stride; at += 1) data[offset + at] = (sums[at] as number) * share + 0.5;
}

/**
 * Moves every column's window down one row and writes the row at `offset`. `arriving` is the row
 * coming in at the far end and `leaving`, in `past`, the one dropping off the top. Where the two
 * hold the same pixel the column's answer is the one in the row above, and a stretch of those is
 * copied down in one go. As along a row, it is only looked for every few pixels.
 */
function boxColumnsRow(
  data: Uint16Array,
  pairs: Int32Array,
  offset: number,
  arriving: number,
  past: Uint16Array,
  pastPairs: Int32Array,
  leaving: number,
  sums: Float64Array,
  share: number,
  stride: number,
): void {
  const above = (offset - stride) >> 1;
  const here = offset >> 1;
  const arrivingPair = arriving >> 1;
  const leavingPair = leaving >> 1;
  let at = 0;
  while (at < stride) {
    const probe = Math.min(stride, at + PROBE * 4);
    for (; at < probe; at += 4) {
      // Each value is read before it is written, so it is safe that at the last row the arriving
      // row is the very one being written.
      const red =
        (sums[at] as number) + (data[arriving + at] as number) - (past[leaving + at] as number);
      const green =
        (sums[at + 1] as number) +
        (data[arriving + at + 1] as number) -
        (past[leaving + at + 1] as number);
      const blue =
        (sums[at + 2] as number) +
        (data[arriving + at + 2] as number) -
        (past[leaving + at + 2] as number);
      const alpha =
        (sums[at + 3] as number) +
        (data[arriving + at + 3] as number) -
        (past[leaving + at + 3] as number);
      sums[at] = red;
      sums[at + 1] = green;
      sums[at + 2] = blue;
      sums[at + 3] = alpha;
      data[offset + at] = red * share + 0.5;
      data[offset + at + 1] = green * share + 0.5;
      data[offset + at + 2] = blue * share + 0.5;
      data[offset + at + 3] = alpha * share + 0.5;
    }
    let pair = at >> 1;
    const first = pair;
    const last = stride >> 1;
    while (
      pair < last &&
      pairs[arrivingPair + pair] === pastPairs[leavingPair + pair] &&
      pairs[arrivingPair + pair + 1] === pastPairs[leavingPair + pair + 1]
    ) {
      pair += 2;
    }
    if (pair === first) continue;
    pairs.copyWithin(here + first, above + first, above + pair);
    at = pair * 2;
  }
}

function boxColumns(data: Uint16Array, width: number, height: number, radius: number): void {
  if (radius <= 0) return;
  const stride = width * 4;
  const share = 1 / (radius * 2 + 1);
  // Rows already written are needed once more, as they slide out of the window. There is room for
  // one more than the window reaches back, because a row is put away before the one it replaces
  // has been taken off the sums.
  const kept = radius + 2;
  const past = new Uint16Array(kept * stride);
  const pastPairs = new Int32Array(past.buffer);
  const pairs = new Int32Array(data.buffer, data.byteOffset, data.length >> 1);
  const sums = new Float64Array(stride);
  for (let at = 0; at < stride; at += 1) sums[at] = (data[at] as number) * (radius + 1);
  for (let i = 1; i <= radius; i += 1) {
    const from = Math.min(height - 1, i) * stride;
    for (let at = 0; at < stride; at += 1) {
      sums[at] = (sums[at] as number) + (data[from + at] as number);
    }
  }
  past.set(data.subarray(0, stride), 0);
  boxSettle(data, 0, sums, share, stride);
  for (let y = 1; y < height; y += 1) {
    const offset = y * stride;
    past.set(data.subarray(offset, offset + stride), (y % kept) * stride);
    boxColumnsRow(
      data,
      pairs,
      offset,
      Math.min(height - 1, y + radius) * stride,
      past,
      pastPairs,
      (Math.max(0, y - 1 - radius) % kept) * stride,
      sums,
      share,
      stride,
    );
  }
}

/** Blurs 8.8 fixed-point RGBA in place, holding paint at the edges of the area. */
export function gaussianBlur(
  data: Uint16Array,
  width: number,
  height: number,
  radius: number,
): void {
  if (radius <= 0 || width === 0 || height === 0) return;
  if (data.byteOffset % 4 !== 0) {
    // Pixels are compared whole, which needs them lined up in memory. A caller's odd view is not.
    const aligned = data.slice();
    gaussianBlur(aligned, width, height, radius);
    data.set(aligned);
    return;
  }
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

/** One row of a tile in 8.8, which is the byte moved up by eight bits. */
function widenRow(tile: Tile, at: number, output: Uint16Array, to: number, span: number): void {
  for (let index = 0; index < span; index += 1) {
    output[to + index] = (tile[at + index] as number) << 8;
  }
}

function readFixed(tiles: TileMap, area: Rect, output: Uint16Array): void {
  forEachTile(area, (column, row, left, top, right, bottom) => {
    const tile = tiles.get(tileKey(column, row));
    if (tile === undefined) return;
    const originX = column * TILE_SIZE;
    const originY = row * TILE_SIZE;
    const span = (right - left) * 4;
    for (let y = top; y < bottom; y += 1) {
      widenRow(
        tile,
        ((y - originY) * TILE_SIZE + (left - originX)) * 4,
        output,
        ((y - area.y) * area.width + (left - area.x)) * 4,
        span,
      );
    }
  });
}

let fixedBytes: Uint8ClampedArray | null = null;

/** Every 8.8 value as the byte a tile stores for it, which is how a store rounds and stops at 255. */
function bytesOfFixed(): Uint8ClampedArray {
  if (fixedBytes === null) {
    fixedBytes = new Uint8ClampedArray(65536);
    for (let value = 0; value < 65536; value += 1) fixedBytes[value] = value / FIXED_ONE;
  }
  return fixedBytes;
}

/** Stands in for a tile that is not there. Never written. */
const BARE = createTile();
const BARE_WORDS = new Int32Array(BARE.buffer);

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

/**
 * Settles one row of a plain blur, with no selection and no alpha lock, where each pixel simply
 * becomes its blurred value and whole numbers decide whether that is a change. With nowhere to
 * write yet it stops at the first pixel that changes and returns how far along it is. Otherwise it
 * writes the changes into `target` and returns -1.
 *
 * A pixel that matches the one before it, both as painted and as blurred, gets the same answer.
 */
function settleRow(
  fixed: Uint16Array,
  fixedPairs: Int32Array,
  from: number,
  tile: Tile,
  words: Int32Array,
  target: Tile | null,
  targetWords: Int32Array | null,
  at: number,
  count: number,
  bytes: Uint8ClampedArray,
): number {
  const pair = from >> 1;
  const word = at >> 2;
  let last = -1;
  let lastChanged = false;
  for (let step = 0; step < count; step += 1) {
    if (
      last >= 0 &&
      fixedPairs[pair + step * 2] === fixedPairs[pair + last * 2] &&
      fixedPairs[pair + step * 2 + 1] === fixedPairs[pair + last * 2 + 1] &&
      words[word + step] === words[word + last]
    ) {
      if (!lastChanged) continue;
      if (targetWords === null) return step;
      targetWords[word + step] = targetWords[word + last] as number;
      continue;
    }
    const source = from + step * 4;
    const to = at + step * 4;
    const red = fixed[source] as number;
    const green = fixed[source + 1] as number;
    const blue = fixed[source + 2] as number;
    const alpha = fixed[source + 3] as number;
    const redMoved = (red + 128) >> 8 !== tile[to];
    const greenMoved = (green + 128) >> 8 !== tile[to + 1];
    const blueMoved = (blue + 128) >> 8 !== tile[to + 2];
    const alphaMoved = (alpha + 128) >> 8 !== tile[to + 3];
    lastChanged = redMoved || greenMoved || blueMoved || alphaMoved;
    last = step;
    if (!lastChanged) continue;
    if (target === null) return step;
    if (redMoved) target[to] = bytes[red] as number;
    if (greenMoved) target[to + 1] = bytes[green] as number;
    if (blueMoved) target[to + 2] = bytes[blue] as number;
    if (alphaMoved) target[to + 3] = bytes[alpha] as number;
  }
  return -1;
}

/**
 * Settles one row of a blur mixed in by a selection, or held to the layer's alpha, or both. The
 * mix is a fraction, so this is the arithmetic spelled out. Returns the same as `settleRow`.
 */
function mixRow(
  fixed: Uint16Array,
  from: number,
  tile: Tile,
  words: Int32Array,
  target: Tile | null,
  at: number,
  count: number,
  mask: Uint8Array | null,
  covered: number,
  lockAlpha: boolean,
): number {
  for (let step = 0; step < count; step += 1) {
    const coverage = mask === null ? 255 : (mask[covered + step] as number);
    if (coverage === 0) continue;
    // A clear pixel under alpha lock stays clear whatever was blurred across it.
    if (lockAlpha && words[(at >> 2) + step] === 0) continue;
    const amount = coverage / 255;
    for (let channel = 0; channel < 4; channel += 1) {
      const before = tile[at + step * 4 + channel] as number;
      const blurred = lockAlpha
        ? keptAlpha(fixed, from + step * 4, tile, at + step * 4, channel)
        : (fixed[from + step * 4 + channel] as number) / FIXED_ONE;
      const value = before * (1 - amount) + blurred * amount;
      if (Math.round(value) === before) continue;
      if (target === null) return step;
      target[at + step * 4 + channel] = value;
    }
  }
  return -1;
}

/** Everything a blur changes, as tile replacements. New paint can spread into empty tiles. */
export function blurTiles(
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

  const bytes = bytesOfFixed();
  const fixedPairs = new Int32Array(fixed.buffer);
  const mask = selection === null ? null : selection.mask;
  const maskX = selection === null ? 0 : selection.bounds.x;
  const maskY = selection === null ? 0 : selection.bounds.y;
  const maskWidth = selection === null ? 0 : selection.bounds.width;
  const plain = mask === null && !lockAlpha;
  const changes: (readonly [number, Tile | null, Tile | null])[] = [];
  forEachTile(write, (column, row, left, top, right, bottom) => {
    const key = tileKey(column, row);
    const tile = tiles.get(key) ?? null;
    // With alpha locked nothing may appear on bare canvas, so a tile with no paint is left out.
    if (lockAlpha && tile === null) return;
    const before = tile ?? BARE;
    const words = tile === null ? BARE_WORDS : wordsOf(tile);
    const originX = column * TILE_SIZE;
    const originY = row * TILE_SIZE;
    const count = right - left;
    let next: Tile | null = null;
    let nextWords: Int32Array | null = null;
    for (let y = top; y < bottom; y += 1) {
      const from = ((y - read.y) * read.width + left - read.x) * 4;
      const at = ((y - originY) * TILE_SIZE + (left - originX)) * 4;
      const covered = (y - maskY) * maskWidth + (left - maskX);
      const first = plain
        ? settleRow(fixed, fixedPairs, from, before, words, next, nextWords, at, count, bytes)
        : mixRow(fixed, from, before, words, next, at, count, mask, covered, lockAlpha);
      if (first < 0) continue;
      next = tile === null ? createTile() : (tile.slice() as Tile);
      nextWords = wordsOf(next);
      const rest = count - first;
      if (plain) {
        settleRow(
          fixed,
          fixedPairs,
          from + first * 4,
          before,
          words,
          next,
          nextWords,
          at + first * 4,
          rest,
          bytes,
        );
      } else {
        mixRow(
          fixed,
          from + first * 4,
          before,
          words,
          next,
          at + first * 4,
          rest,
          mask,
          covered + first,
          lockAlpha,
        );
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

export interface BlurPreview {
  /** The layer's tiles with `area` replaced by blurred copies. Reuse tiles from `previous`. */
  readonly tiles: TileMap;
  readonly area: Rect;
}

/** Adds one row of a tile onto the cells of the shrunken picture it lies over. */
function shrinkRow(
  tile: Tile,
  at: number,
  count: number,
  cells: Int32Array,
  cell: number,
  fixed: Uint16Array,
  line: number,
): void {
  let from = at;
  let step = 0;
  while (step < count) {
    // Every pixel over the same cell is added up first, then put down once.
    const to = cells[cell + step] as number;
    let red = 0;
    let green = 0;
    let blue = 0;
    let alpha = 0;
    do {
      red += tile[from] as number;
      green += tile[from + 1] as number;
      blue += tile[from + 2] as number;
      alpha += tile[from + 3] as number;
      from += 4;
      step += 1;
    } while (step < count && cells[cell + step] === to);
    if (alpha === 0 && red === 0 && green === 0 && blue === 0) continue;
    fixed[line + to] = (fixed[line + to] as number) + red;
    fixed[line + to + 1] = (fixed[line + to + 1] as number) + green;
    fixed[line + to + 2] = (fixed[line + to + 2] as number) + blue;
    fixed[line + to + 3] = (fixed[line + to + 3] as number) + alpha;
  }
}

/**
 * Adds up the paint under each cell of a picture `divisor` times smaller, then turns each total into
 * the cell's average in 8.8. The totals are kept in the same 16 bits the blur works in.
 */
function readShrunk(
  tiles: TileMap,
  read: Rect,
  divisor: number,
  width: number,
  cells: Int32Array,
  fixed: Uint16Array,
): void {
  forEachTile(read, (column, row, left, top, right, bottom) => {
    const tile = tiles.get(tileKey(column, row));
    if (tile === undefined) return;
    const originX = column * TILE_SIZE;
    const originY = row * TILE_SIZE;
    for (let y = top; y < bottom; y += 1) {
      shrinkRow(
        tile,
        ((y - originY) * TILE_SIZE + (left - originX)) * 4,
        right - left,
        cells,
        left - read.x,
        fixed,
        Math.floor((y - read.y) / divisor) * width * 4,
      );
    }
  });
  // A total is a small whole number, so each possible one is averaged once and looked up after.
  // A cell no tile reached holds nothing, and nothing averages to nothing.
  const most = Math.min(65535, divisor * divisor * 255);
  const averages = new Uint16Array(most + 1);
  for (let total = 0; total <= most; total += 1) {
    averages[total] = Math.round((total * FIXED_ONE) / divisor / divisor);
  }
  for (let index = 0; index < fixed.length; index += 1) {
    const total = fixed[index] as number;
    if (total !== 0) fixed[index] = averages[total] as number;
  }
}

/** One row of a plain preview, where every pixel simply becomes its blurred value. */
function previewRow(
  fixed: Uint16Array,
  line: number,
  cells: Int32Array,
  cell: number,
  tile: Tile,
  at: number,
  count: number,
  bytes: Uint8ClampedArray,
): void {
  for (let step = 0; step < count; step += 1) {
    const from = line + (cells[cell + step] as number);
    const to = at + step * 4;
    tile[to] = bytes[fixed[from] as number] as number;
    tile[to + 1] = bytes[fixed[from + 1] as number] as number;
    tile[to + 2] = bytes[fixed[from + 2] as number] as number;
    tile[to + 3] = bytes[fixed[from + 3] as number] as number;
  }
}

/** One row of a preview mixed in by a selection, or held to the layer's alpha, or both. */
function previewMixRow(
  fixed: Uint16Array,
  line: number,
  cells: Int32Array,
  cell: number,
  tile: Tile,
  base: Tile,
  baseWords: Int32Array,
  at: number,
  count: number,
  mask: Uint8Array | null,
  covered: number,
  lockAlpha: boolean,
): void {
  for (let step = 0; step < count; step += 1) {
    const coverage = mask === null ? 255 : (mask[covered + step] as number);
    if (coverage === 0) continue;
    const to = at + step * 4;
    // A clear pixel under alpha lock stays clear whatever was blurred across it.
    if (lockAlpha && baseWords[to >> 2] === 0) continue;
    const from = line + (cells[cell + step] as number);
    const amount = coverage / 255;
    for (let channel = 0; channel < 4; channel += 1) {
      const before = tile[to + channel] as number;
      const blurred = lockAlpha
        ? keptAlpha(fixed, from, base, to, channel)
        : (fixed[from + channel] as number) / FIXED_ONE;
      tile[to + channel] = before * (1 - amount) + blurred * amount;
    }
  }
}

/**
 * A quick look at the blur, for the area on screen only. Past a certain size it is worked out on a
 * shrunken copy, since a screen could not show the difference, and Apply always does the whole layer
 * at full resolution.
 */
export function previewBlur(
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
  // Where each column of the area lands in a row of the shrunken picture.
  const cells = new Int32Array(read.width);
  for (let x = 0; x < read.width; x += 1) cells[x] = Math.floor(x / divisor) * 4;
  if (divisor === 1) readFixed(tiles, read, fixed);
  else readShrunk(tiles, read, divisor, width, cells, fixed);
  gaussianBlur(fixed, width, height, radius / divisor);

  const bytes = bytesOfFixed();
  const mask = selection === null ? null : selection.mask;
  const maskX = selection === null ? 0 : selection.bounds.x;
  const maskY = selection === null ? 0 : selection.bounds.y;
  const maskWidth = selection === null ? 0 : selection.bounds.width;
  const plain = mask === null && !lockAlpha;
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
    const originX = column * TILE_SIZE;
    const originY = row * TILE_SIZE;
    const count = right - left;
    // A tile that is about to be written all over has no need of what was under it.
    if (!(plain && count === TILE_SIZE && bottom - top === TILE_SIZE)) {
      if (base === null) tile.fill(0);
      else tile.set(base);
    }
    const under = base ?? BARE;
    const underWords = base === null ? BARE_WORDS : wordsOf(base);
    let lineAbove = -1;
    for (let y = top; y < bottom; y += 1) {
      const line = Math.floor((y - read.y) / divisor) * width * 4;
      const at = ((y - originY) * TILE_SIZE + (left - originX)) * 4;
      if (!plain) {
        previewMixRow(
          fixed,
          line,
          cells,
          left - read.x,
          tile,
          under,
          underWords,
          at,
          count,
          mask,
          (y - maskY) * maskWidth + (left - maskX),
          lockAlpha,
        );
      } else if (line === lineAbove) {
        // Rows over the same row of the shrunken picture come out alike, so only the first is
        // worked out and the rest are copies of the row above.
        tile.copyWithin(at, at - TILE_SIZE * 4, at - TILE_SIZE * 4 + count * 4);
      } else {
        previewRow(fixed, line, cells, left - read.x, tile, at, count, bytes);
        lineAbove = line;
      }
    }
    result.set(key, tile);
    wrote(tile);
  });
  return { tiles: result, area: write };
}

const UNSEEN = -1;

/** Counts one row of pixels into `bins`. */
function lightnessRow(
  tile: Tile,
  words: Int32Array,
  index: number,
  count: number,
  mask: Uint8Array | null,
  covered: number,
  bins: Int32Array,
  straight: Float64Array,
): void {
  // A pixel's bin depends only on the pixel, and neighbors are very often the same pixel. A clear
  // one has no bin, which is where this starts.
  let lastWord = 0;
  let lastBin = UNSEEN;
  for (let step = 0; step < count; step += 1) {
    if (mask !== null && mask[covered + step] === 0) continue;
    const word = words[index + step] as number;
    if (word !== lastWord) {
      lastWord = word;
      const at = (index + step) * 4;
      const alpha = tile[at + 3] as number;
      lastBin = UNSEEN;
      if (alpha !== 0) {
        const row = alpha << 8;
        const red = straight[row | (tile[at] as number)] as number;
        const green = straight[row | (tile[at + 1] as number)] as number;
        const blue = straight[row | (tile[at + 2] as number)] as number;
        const value = Math.round(255 * (0.2126 * red + 0.7152 * green + 0.0722 * blue));
        lastBin = Math.min(255, value);
      }
    }
    if (lastBin !== UNSEEN) bins[lastBin] = (bins[lastBin] as number) + 1;
  }
}

/** Counts each visible pixel's lightness, for the Levels chart, under the selection if any. */
export function lightnessHistogram(
  tiles: TileMap,
  area: Rect,
  selection: Selection | null,
): readonly number[] {
  const bins = new Int32Array(256);
  const within = selection === null ? area : intersectRect(area, selection.bounds);
  if (within === null) return Array.from(bins);
  const straight = straightColors();
  const mask = selection === null ? null : selection.mask;
  const maskX = selection === null ? 0 : selection.bounds.x;
  const maskY = selection === null ? 0 : selection.bounds.y;
  const maskWidth = selection === null ? 0 : selection.bounds.width;
  forEachTile(within, (column, row, left, top, right, bottom) => {
    const tile = tiles.get(tileKey(column, row));
    if (tile === undefined) return;
    const words = wordsOf(tile);
    const originX = column * TILE_SIZE;
    const originY = row * TILE_SIZE;
    for (let y = top; y < bottom; y += 1) {
      lightnessRow(
        tile,
        words,
        (y - originY) * TILE_SIZE + (left - originX),
        right - left,
        mask,
        (y - maskY) * maskWidth + (left - maskX),
        bins,
        straight,
      );
    }
  });
  return Array.from(bins);
}
