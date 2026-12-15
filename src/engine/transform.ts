import { intersectRect, unionRect, type Rect } from "./geometry";
import { isMaskTileBlank } from "./mask";
import { trim, type Selection } from "./selection";
import {
  createTile,
  forEachTile,
  isTileEmpty,
  TILE_SIZE,
  tileKey,
  type Tile,
  type TileMap,
} from "./tiles";
import {
  ALPHA,
  ALPHA_SHIFT,
  BLUE_SHIFT,
  GREEN_SHIFT,
  GREY,
  RED_SHIFT,
  wordAligned,
  wordsOf,
} from "./words";

/** x' = a x + c y + e, and y' = b x + d y + f, in document coordinates. */
export interface Affine {
  readonly a: number;
  readonly b: number;
  readonly c: number;
  readonly d: number;
  readonly e: number;
  readonly f: number;
}

export const IDENTITY: Affine = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };

/** Premultiplied RGBA over `bounds`. */
export interface Raster {
  readonly bounds: Rect;
  readonly pixels: Uint8ClampedArray<ArrayBuffer>;
}

const EPSILON = 1e-6;

/** Runs shorter than this copy faster one pixel at a time than through a view of the source. */
const SHORT_RUN = 24;

function copyWords(
  source: Int32Array,
  from: number,
  target: Int32Array,
  to: number,
  count: number,
): void {
  if (count < SHORT_RUN) {
    for (let index = 0; index < count; index += 1) target[to + index] = source[from + index];
    return;
  }
  target.set(source.subarray(from, from + count), to);
}

function isUnscaled(matrix: Affine): boolean {
  return (
    Math.abs(matrix.a - 1) < EPSILON &&
    Math.abs(matrix.d - 1) < EPSILON &&
    Math.abs(matrix.b) < EPSILON &&
    Math.abs(matrix.c) < EPSILON
  );
}

/** A move lands on whole pixels, so it never softens the artwork however often it is repeated. */
export function isIdentity(matrix: Affine): boolean {
  return isUnscaled(matrix) && Math.round(matrix.e) === 0 && Math.round(matrix.f) === 0;
}

/** Whether two matrices draw the same picture, which every sub-pixel step of a slow drag does. */
function drawsTheSame(one: Affine, other: Affine): boolean {
  if (isUnscaled(one) && isUnscaled(other)) {
    return Math.round(one.e) === Math.round(other.e) && Math.round(one.f) === Math.round(other.f);
  }
  return (
    one.a === other.a &&
    one.b === other.b &&
    one.c === other.c &&
    one.d === other.d &&
    one.e === other.e &&
    one.f === other.f
  );
}

function invert(matrix: Affine): Affine | null {
  const determinant = matrix.a * matrix.d - matrix.b * matrix.c;
  if (Math.abs(determinant) < EPSILON) return null;
  const a = matrix.d / determinant;
  const b = -matrix.b / determinant;
  const c = -matrix.c / determinant;
  const d = matrix.a / determinant;
  return {
    a,
    b,
    c,
    d,
    e: -(a * matrix.e + c * matrix.f),
    f: -(b * matrix.e + d * matrix.f),
  };
}

/** The whole pixels `rect` can touch once transformed. */
export function transformedBounds(rect: Rect, matrix: Affine): Rect {
  if (isUnscaled(matrix)) {
    return {
      x: rect.x + Math.round(matrix.e),
      y: rect.y + Math.round(matrix.f),
      width: rect.width,
      height: rect.height,
    };
  }
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const [x, y] of [
    [rect.x, rect.y],
    [rect.x + rect.width, rect.y],
    [rect.x, rect.y + rect.height],
    [rect.x + rect.width, rect.y + rect.height],
  ] as const) {
    const px = matrix.a * x + matrix.c * y + matrix.e;
    const py = matrix.b * x + matrix.d * y + matrix.f;
    left = Math.min(left, px);
    right = Math.max(right, px);
    top = Math.min(top, py);
    bottom = Math.max(bottom, py);
  }
  const x = Math.floor(left);
  const y = Math.floor(top);
  return { x, y, width: Math.ceil(right) - x, height: Math.ceil(bottom) - y };
}

interface Level {
  readonly width: number;
  readonly height: number;
  readonly pixels: Uint8ClampedArray;
  readonly words: Int32Array;
  /** Which blocks of this level are one flat color. Worked out the first time it is sampled. */
  flat: Int32Array | null;
}

/** Half the size, averaging premultiplied pixels, so shrinking a lot does not sparkle. */
function halve(level: Level): Level {
  const width = Math.max(1, Math.ceil(level.width / 2));
  const height = Math.max(1, Math.ceil(level.height / 2));
  const pixels = new Uint8ClampedArray(width * height * 4);
  const source = level.pixels;
  const stride = level.width * 4;
  for (let y = 0; y < height; y += 1) {
    const below = y * 2 + 1 < level.height;
    for (let x = 0; x < width; x += 1) {
      const at = (y * width + x) * 4;
      const from = y * 2 * stride + x * 8;
      const beside = x * 2 + 1 < level.width;
      // What lies past the last row or column counts as nothing, so it is simply left out.
      for (let channel = 0; channel < 4; channel += 1) {
        let sum = source[from + channel] as number;
        if (beside) sum += source[from + 4 + channel] as number;
        if (below) {
          sum += source[from + stride + channel] as number;
          if (beside) sum += source[from + stride + 4 + channel] as number;
        }
        pixels[at + channel] = sum / 4;
      }
    }
  }
  return { width, height, pixels, words: wordsOf(pixels), flat: null };
}

/** Flat color is looked for in squares this many pixels on a side, as a power of two. */
const BLOCK_SHIFT = 5;
const BLOCK = 1 << BLOCK_SHIFT;

/**
 * For each square of a level, its pixel and whether every sample taken inside the square can only
 * be that pixel. A sample reads one pixel further right and down than where it lands, so a square
 * is checked one pixel past its own right and bottom edges.
 */
function flatBlocks(level: Level): Int32Array {
  if (level.flat !== null) return level.flat;
  const { width, height, words } = level;
  const across = Math.ceil(width / BLOCK);
  const down = Math.ceil(height / BLOCK);
  const flat = new Int32Array(across * down * 2);
  for (let blockY = 0; blockY < down; blockY += 1) {
    const top = blockY * BLOCK;
    const bottom = Math.min(height - 1, top + BLOCK);
    for (let blockX = 0; blockX < across; blockX += 1) {
      const left = blockX * BLOCK;
      const right = Math.min(width - 1, left + BLOCK);
      const first = words[top * width + left] as number;
      let same = 1;
      for (let y = top; y <= bottom && same === 1; y += 1) {
        const start = y * width;
        for (let x = left; x <= right; x += 1) {
          if (words[start + x] !== first) {
            same = 0;
            break;
          }
        }
      }
      const at = (blockY * across + blockX) * 2;
      flat[at] = first;
      flat[at + 1] = same;
    }
  }
  level.flat = flat;
  return flat;
}

/** Every pixel on this row with any alpha is fully opaque, so the row hides whatever is under it. */
const ROW_OPAQUE = 1;
/** No pixel on this row has color without alpha, so copying the row is the same as drawing it. */
const ROW_CLEAN = 2;

/** Where one row of sampling stopped, for the next stretch of the same row to carry on from. */
const CARRY = new Float64Array(2);
/** The first column a row drew to, and one past the last, in document coordinates. */
const SPAN = new Int32Array(2);

/**
 * Samples a run of pixels along one row, stopping at the first that falls outside the artwork, and
 * returns how many it drew. It starts from `CARRY` and leaves it where it stopped.
 *
 * Each pixel is written once. With `compose`, what is written is the sample laid over `under`, which
 * is nothing when `under` is null. Without it, the sample is written as it is.
 *
 * Where all four neighbors are the same pixel, the weighted sum is that pixel again: the weights
 * add up to one within a few parts in 10^16, far too little to round a whole number any other
 * way. Flat color is most of most paintings, so a square known to be flat is crossed by stepping
 * alone, without reading the artwork at all. The stepping itself is never skipped, because adding
 * the step once per pixel is what gives each pixel exactly the coordinates it has always had.
 */
function sampleRun(
  level: Level,
  stepU: number,
  stepV: number,
  target: Uint8ClampedArray,
  targetWords: Int32Array,
  at: number,
  count: number,
  under: Uint8ClampedArray | null,
  underWords: Int32Array | null,
  compose: boolean,
): number {
  const { pixels, words, width, height } = level;
  const flat = flatBlocks(level);
  const across = Math.ceil(width / BLOCK);
  const maximumX = width - 1;
  const maximumY = height - 1;
  // Kept in hand, because a loop this hot should not go looking for a constant on every pixel.
  const shift = BLOCK_SHIFT;
  const alphaOf = ALPHA;
  const redAt = RED_SHIFT;
  const greenAt = GREEN_SHIFT;
  const blueAt = BLUE_SHIFT;
  const alphaAt = ALPHA_SHIFT;
  const greyOf = GREY;
  let u = CARRY[0] as number;
  let v = CARRY[1] as number;
  let done = 0;
  let mixed = -1;
  while (done < count) {
    if (u >= 0 && v >= 0 && u < maximumX && v < maximumY) {
      const column = u | 0;
      const row = v | 0;
      const block = ((row >> shift) * across + (column >> shift)) * 2;
      // A square found not to be flat is not looked up again while the row stays inside it.
      if (block !== mixed && flat[block + 1] === 0) mixed = block;
      if (block !== mixed) {
        const left = (column >> shift) << shift;
        const top = (row >> shift) << shift;
        const right = Math.min(maximumX, left + BLOCK);
        const bottom = Math.min(maximumY, top + BLOCK);
        const start = done;
        do {
          done += 1;
          u += stepU;
          v += stepV;
        } while (done < count && u >= left && u < right && v >= top && v < bottom);
        const from = at >> 2;
        const to = from + done - start;
        at += (done - start) * 4;
        layRun(flat[block] as number, target, targetWords, from, to, under, underWords);
        continue;
      }
      const index = row * width + column;
      const p00 = words[index] as number;
      const p10 = words[index + 1] as number;
      const p01 = words[index + width] as number;
      const p11 = words[index + width + 1] as number;
      if (p00 === p10 && p00 === p01 && p00 === p11) {
        const opacity = p00 & alphaOf;
        if (opacity === 0) {
          targetWords[at >> 2] = underWords === null ? 0 : (underWords[at >> 2] as number);
        } else if (under === null || opacity === alphaOf) {
          targetWords[at >> 2] = p00;
        } else {
          layRun(p00, target, targetWords, at >> 2, (at >> 2) + 1, under, underWords);
        }
      } else if (((p00 | p10 | p01 | p11) & alphaOf) === 0) {
        targetWords[at >> 2] = underWords === null ? 0 : (underWords[at >> 2] as number);
      } else {
        const fx = u - column;
        const fy = v - row;
        const w11 = fx * fy;
        const w10 = fx - w11;
        const w01 = fy - w11;
        const w00 = 1 - fx - fy + w11;
        const differing = (p00 ^ p10) | (p00 ^ p01) | (p00 ^ p11);
        if ((differing & ~alphaOf) === 0) {
          // One color under a changing alpha, as the soft edge of black ink is. A channel that
          // all four share weighs out to itself, the way four equal pixels do, so only alpha is
          // worked out, and the pixel is written in one go.
          const alpha =
            ((p00 >>> alphaAt) & 255) * w00 +
            ((p10 >>> alphaAt) & 255) * w10 +
            ((p01 >>> alphaAt) & 255) * w01 +
            ((p11 >>> alphaAt) & 255) * w11;
          // Rounded the way storing a byte rounds: to the nearest, and a half to the even one.
          let opacity = (alpha + 0.5) | 0;
          const over = opacity - alpha;
          if (over > 0.5 || (over === 0.5 && (opacity & 1) !== 0)) opacity -= 1;
          const word = (p00 & ~alphaOf) | (opacity << alphaAt);
          if (!compose) {
            targetWords[at >> 2] = word;
          } else if (opacity === 0) {
            targetWords[at >> 2] = underWords === null ? 0 : (underWords[at >> 2] as number);
          } else if (under === null || opacity === 255) {
            targetWords[at >> 2] = word;
          } else {
            layRun(word, target, targetWords, at >> 2, (at >> 2) + 1, under, underWords);
          }
          done += 1;
          at += 4;
          u += stepU;
          v += stepV;
          continue;
        }
        // The channels come out of the four pixels already in hand, and every sum is worked out
        // before any is stored, so the artwork is read once per pixel rather than sixteen times.
        const red =
          ((p00 >>> redAt) & 255) * w00 +
          ((p10 >>> redAt) & 255) * w10 +
          ((p01 >>> redAt) & 255) * w01 +
          ((p11 >>> redAt) & 255) * w11;
        let green = red;
        let blue = red;
        const uneven =
          (p00 ^ (p00 >>> 8)) | (p10 ^ (p10 >>> 8)) | (p01 ^ (p01 >>> 8)) | (p11 ^ (p11 >>> 8));
        // Grey has the same number in all three channels, so they come to the same sum.
        if ((uneven & greyOf) !== 0) {
          green =
            ((p00 >>> greenAt) & 255) * w00 +
            ((p10 >>> greenAt) & 255) * w10 +
            ((p01 >>> greenAt) & 255) * w01 +
            ((p11 >>> greenAt) & 255) * w11;
          blue =
            ((p00 >>> blueAt) & 255) * w00 +
            ((p10 >>> blueAt) & 255) * w10 +
            ((p01 >>> blueAt) & 255) * w01 +
            ((p11 >>> blueAt) & 255) * w11;
        }
        if ((differing & alphaOf) === 0) {
          // Four pixels of one alpha weigh out to that alpha, the way four equal pixels weigh out
          // to themselves. None of them is clear, or the pixel would have been skipped above.
          const opacity = (p00 >>> alphaAt) & 255;
          target[at] = red;
          target[at + 1] = green;
          target[at + 2] = blue;
          target[at + 3] = opacity;
          if (compose && under !== null && opacity !== 255) {
            layOver(target, targetWords, at, under, underWords);
          }
        } else {
          const alpha =
            ((p00 >>> alphaAt) & 255) * w00 +
            ((p10 >>> alphaAt) & 255) * w10 +
            ((p01 >>> alphaAt) & 255) * w01 +
            ((p11 >>> alphaAt) & 255) * w11;
          if (compose && !(alpha > 0.5)) {
            // Alpha this low is stored as none at all, and a sample with none changes nothing.
            targetWords[at >> 2] = underWords === null ? 0 : (underWords[at >> 2] as number);
          } else {
            target[at] = red;
            target[at + 1] = green;
            target[at + 2] = blue;
            target[at + 3] = alpha;
            if (compose && under !== null) layOver(target, targetWords, at, under, underWords);
          }
        }
      }
    } else if (u > -1 && v > -1 && u < width && v < height) {
      sampleEdge(pixels, width, height, u, v, target, at);
      if (compose) layOver(target, targetWords, at, under, underWords);
    } else {
      break;
    }
    done += 1;
    at += 4;
    u += stepU;
    v += stepV;
  }
  CARRY[0] = u;
  CARRY[1] = v;
  return done;
}

/** Lays one flat pixel over what is under it, for every pixel from `from` up to `to`. */
function layRun(
  word: number,
  target: Uint8ClampedArray,
  targetWords: Int32Array,
  from: number,
  to: number,
  under: Uint8ClampedArray | null,
  underWords: Int32Array | null,
): void {
  const alpha = word & ALPHA;
  if (alpha === 0) {
    if (underWords === null) {
      for (let index = from; index < to; index += 1) targetWords[index] = 0;
    } else {
      for (let index = from; index < to; index += 1)
        targetWords[index] = underWords[index] as number;
    }
    return;
  }
  if (under === null || alpha === ALPHA) {
    for (let index = from; index < to; index += 1) targetWords[index] = word;
    return;
  }
  const red = (word >>> RED_SHIFT) & 255;
  const green = (word >>> GREEN_SHIFT) & 255;
  const blue = (word >>> BLUE_SHIFT) & 255;
  const opacity = (word >>> ALPHA_SHIFT) & 255;
  const keep = 1 - opacity / 255;
  for (let at = from * 4; at < to * 4; at += 4) {
    target[at] = red + (under[at] as number) * keep;
    target[at + 1] = green + (under[at + 1] as number) * keep;
    target[at + 2] = blue + (under[at + 2] as number) * keep;
    target[at + 3] = opacity + (under[at + 3] as number) * keep;
  }
}

/** Lays a sample, just rounded to bytes by being stored, over what is under it. */
function layOver(
  target: Uint8ClampedArray,
  targetWords: Int32Array,
  at: number,
  under: Uint8ClampedArray | null,
  underWords: Int32Array | null,
): void {
  const alpha = target[at + 3] as number;
  if (alpha === 255) return;
  if (alpha === 0) {
    targetWords[at >> 2] = underWords === null ? 0 : (underWords[at >> 2] as number);
  } else if (under !== null) {
    const keep = 1 - alpha / 255;
    target[at] = (target[at] as number) + (under[at] as number) * keep;
    target[at + 1] = (target[at + 1] as number) + (under[at + 1] as number) * keep;
    target[at + 2] = (target[at + 2] as number) + (under[at + 2] as number) * keep;
    target[at + 3] = alpha + (under[at + 3] as number) * keep;
  }
}

/** The same sampling for the outermost pixels, where what lies outside counts as transparent. */
function sampleEdge(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  u: number,
  v: number,
  output: Uint8ClampedArray,
  at: number,
): void {
  const column = Math.floor(u);
  const row = Math.floor(v);
  const fx = u - column;
  const fy = v - row;
  const left = column >= 0 && column < width;
  const right = column + 1 >= 0 && column + 1 < width;
  const top = row >= 0 && row < height;
  const bottom = row + 1 >= 0 && row + 1 < height;
  const i00 = (row * width + column) * 4;
  const i10 = i00 + 4;
  const i01 = i00 + width * 4;
  const i11 = i01 + 4;
  for (let channel = 0; channel < 4; channel += 1) {
    output[at + channel] =
      (left && top ? (pixels[i00 + channel] as number) : 0) * (1 - fx) * (1 - fy) +
      (right && top ? (pixels[i10 + channel] as number) : 0) * fx * (1 - fy) +
      (left && bottom ? (pixels[i01 + channel] as number) : 0) * (1 - fx) * fy +
      (right && bottom ? (pixels[i11 + channel] as number) : 0) * fx * fy;
  }
}

/** Everything about one placement that stays the same for every row of it. */
interface Sampling {
  readonly level: Level;
  readonly inverse: Affine;
  readonly factor: number;
  readonly stepU: number;
  readonly stepV: number;
}

/** A floating piece of artwork, and the smaller versions of it that were needed so far. */
export class FloatingImage {
  readonly bounds: Rect;
  readonly #levels: Level[];
  /** For each row, the first column with any alpha and one past the last. Found when first needed. */
  #spans: Int32Array | null = null;
  #rows: Uint8Array | null = null;

  constructor({ bounds, pixels }: Raster) {
    this.bounds = bounds;
    const own = wordAligned(pixels);
    this.#levels = [
      { width: bounds.width, height: bounds.height, pixels: own, words: wordsOf(own), flat: null },
    ];
  }

  #level(index: number): Level {
    while (this.#levels.length <= index) {
      this.#levels.push(halve(this.#levels.at(-1) as Level));
    }
    return this.#levels[index] as Level;
  }

  /** What sampling through `matrix` needs, or null if the matrix flattens the artwork to nothing. */
  #sampling(matrix: Affine): Sampling | null {
    const inverse = invert(matrix);
    if (inverse === null) return null;
    const scale = Math.min(Math.hypot(matrix.a, matrix.b), Math.hypot(matrix.c, matrix.d));
    const levelIndex = scale >= 0.5 ? 0 : Math.floor(Math.log2(1 / scale));
    const factor = 2 ** levelIndex;
    return {
      level: this.#level(levelIndex),
      inverse,
      factor,
      stepU: inverse.a / factor,
      stepV: inverse.b / factor,
    };
  }

  /**
   * Leaves `CARRY` at the first pixel of row `y` that lands on the artwork, and returns its column,
   * counted from `left`. Each pixel asks where it came from, so there are no holes at any angle or
   * scale. A row meets the artwork in one unbroken run, because both coordinates only ever step one
   * way along it, so everything after the run can be skipped. Everything before it is still stepped
   * through, since stepping is what gives each pixel exactly the coordinates it has always had.
   */
  #enter(sampling: Sampling, left: number, width: number, y: number): number {
    const { inverse, factor, stepU, stepV, level } = sampling;
    const { bounds } = this;
    const firstX = left + 0.5;
    const py = y + 0.5;
    let u = (inverse.a * firstX + inverse.c * py + inverse.e - bounds.x) / factor - 0.5;
    let v = (inverse.b * firstX + inverse.d * py + inverse.f - bounds.y) / factor - 0.5;
    let x = 0;
    while (x < width && !(u > -1 && v > -1 && u < level.width && v < level.height)) {
      x += 1;
      u += stepU;
      v += stepV;
    }
    CARRY[0] = u;
    CARRY[1] = v;
    return x;
  }

  /** Draws into premultiplied `output` covering `target`. The output is cleared first. */
  render(matrix: Affine, target: Rect, output: Uint8ClampedArray): void {
    const size = target.width * target.height * 4;
    output.fill(0, 0, size);
    if (isUnscaled(matrix)) {
      this.#copy(Math.round(matrix.e), Math.round(matrix.f), target, output);
      return;
    }
    const sampling = this.#sampling(matrix);
    if (sampling === null) return;
    const canvas = (output.byteOffset & 3) === 0 ? output : new Uint8ClampedArray(size);
    const words = wordsOf(canvas);
    for (let y = 0; y < target.height; y += 1) {
      const x = this.#enter(sampling, target.x, target.width, target.y + y);
      if (x === target.width) continue;
      sampleRun(
        sampling.level,
        sampling.stepU,
        sampling.stepV,
        canvas,
        words,
        (y * target.width + x) * 4,
        target.width - x,
        null,
        null,
        false,
      );
    }
    if (canvas !== output) output.set(canvas.subarray(0, size));
  }

  #copy(dx: number, dy: number, target: Rect, output: Uint8ClampedArray): void {
    const { bounds } = this;
    const placed = {
      x: bounds.x + dx,
      y: bounds.y + dy,
      width: bounds.width,
      height: bounds.height,
    };
    const overlap = intersectRect(placed, target);
    if (overlap === null) return;
    const { pixels } = this.#level(0);
    for (let y = 0; y < overlap.height; y += 1) {
      const from = ((overlap.y + y - placed.y) * bounds.width + (overlap.x - placed.x)) * 4;
      const to = ((overlap.y + y - target.y) * target.width + (overlap.x - target.x)) * 4;
      output.set(pixels.subarray(from, from + overlap.width * 4), to);
    }
  }

  /** Looks once at where each row has anything on it, and whether a plain copy would draw it. */
  #scan(): void {
    const { width, height, words } = this.#level(0);
    const spans = new Int32Array(height * 2);
    const rows = new Uint8Array(height);
    for (let y = 0; y < height; y += 1) {
      const start = y * width;
      let first = 0;
      while (first < width && ((words[start + first] as number) & ALPHA) === 0) first += 1;
      let last = width;
      while (last > first && ((words[start + last - 1] as number) & ALPHA) === 0) last -= 1;
      let opaque = true;
      let clean = true;
      for (let x = first; x < last; x += 1) {
        const word = words[start + x] as number;
        const alpha = word & ALPHA;
        if (alpha !== ALPHA) {
          opaque = false;
          if (alpha === 0 && word !== 0) clean = false;
        }
      }
      spans[y * 2] = first;
      spans[y * 2 + 1] = last;
      rows[y] = (opaque ? ROW_OPAQUE : 0) | (clean ? ROW_CLEAN : 0);
    }
    this.#spans = spans;
    this.#rows = rows;
  }

  /**
   * Draws row `y` of the artwork, moved by whole pixels, into the tiles of `band`, and leaves what it
   * covered in `SPAN`. Only the stretch of the row that has anything on it is touched.
   */
  #moveRow(
    dx: number,
    dy: number,
    clip: Rect,
    y: number,
    band: readonly (Sheet | null)[],
    firstColumn: number,
    bandTop: number,
  ): void {
    if (this.#spans === null) this.#scan();
    const spans = this.#spans as Int32Array;
    const { pixels, words, width } = this.#level(0);
    const placedX = this.bounds.x + dx;
    const row = y - (this.bounds.y + dy);
    const enter = Math.max(clip.x, placedX + (spans[row * 2] as number));
    const exit = Math.min(clip.x + clip.width, placedX + (spans[row * 2 + 1] as number));
    if (enter >= exit) {
      SPAN[0] = 0;
      SPAN[1] = 0;
      return;
    }
    SPAN[0] = enter;
    SPAN[1] = exit;
    const kind = (this.#rows as Uint8Array)[row] as number;
    let from = row * width + (enter - placedX);
    for (let x = enter; x < exit;) {
      const column = Math.floor(x / TILE_SIZE);
      const end = Math.min(exit, (column + 1) * TILE_SIZE);
      const sheet = band[column - firstColumn] as Sheet;
      const to = (y - bandTop) * TILE_SIZE + (x - column * TILE_SIZE);
      placeRun(pixels, words, from, sheet, to, end - x, kind);
      from += end - x;
      x = end;
    }
  }

  /** The same for artwork that is turned or scaled, sampling as it goes. */
  #sampleRow(
    sampling: Sampling,
    clip: Rect,
    y: number,
    band: readonly (Sheet | null)[],
    firstColumn: number,
    bandTop: number,
  ): void {
    const right = clip.x + clip.width;
    let x = clip.x + this.#enter(sampling, clip.x, clip.width, y);
    SPAN[0] = x;
    while (x < right) {
      const column = Math.floor(x / TILE_SIZE);
      const count = Math.min(right, (column + 1) * TILE_SIZE) - x;
      const sheet = band[column - firstColumn] as Sheet;
      const done = sampleRun(
        sampling.level,
        sampling.stepU,
        sampling.stepV,
        sheet.tile,
        sheet.words,
        ((y - bandTop) * TILE_SIZE + (x - column * TILE_SIZE)) * 4,
        count,
        sheet.under,
        sheet.underWords,
        true,
      );
      x += done;
      if (done < count) break;
    }
    SPAN[1] = x;
  }

  /**
   * Draws the artwork into `band`, the preview tiles of one row of tiles, over rows `top` to
   * `bottom`. Each tile is left holding what is under it everywhere the artwork is not, and
   * remembers the area that now differs, so the next frame has only that much to put back.
   */
  drawBand(
    matrix: Affine,
    clip: Rect | null,
    top: number,
    bottom: number,
    band: readonly (Sheet | null)[],
    firstColumn: number,
    bandTop: number,
  ): void {
    const unscaled = isUnscaled(matrix);
    const sampling = clip === null || unscaled ? null : this.#sampling(matrix);
    const dx = Math.round(matrix.e);
    const dy = Math.round(matrix.f);
    for (let y = top; y < bottom; y += 1) {
      SPAN[0] = 0;
      SPAN[1] = 0;
      if (clip !== null && y >= clip.y && y < clip.y + clip.height) {
        if (unscaled) this.#moveRow(dx, dy, clip, y, band, firstColumn, bandTop);
        else if (sampling !== null) this.#sampleRow(sampling, clip, y, band, firstColumn, bandTop);
      }
      const enter = SPAN[0] as number;
      const exit = SPAN[1] as number;
      const row = y - bandTop;
      for (let index = 0; index < band.length; index += 1) {
        const sheet = band[index];
        if (sheet === null || sheet === undefined) continue;
        const left = (firstColumn + index) * TILE_SIZE;
        const from = Math.max(0, Math.min(TILE_SIZE, enter - left));
        const to = Math.max(0, Math.min(TILE_SIZE, exit - left));
        if (row >= sheet.top && row < sheet.bottom) {
          if (to <= from) {
            restore(sheet, row, sheet.left, sheet.right);
          } else {
            restore(sheet, row, sheet.left, Math.min(from, sheet.right));
            restore(sheet, row, Math.max(to, sheet.left), sheet.right);
          }
        }
        if (to <= from) continue;
        if (from < sheet.nextLeft) sheet.nextLeft = from;
        if (to > sheet.nextRight) sheet.nextRight = to;
        if (row < sheet.nextTop) sheet.nextTop = row;
        sheet.nextBottom = row + 1;
      }
    }
  }
}

/**
 * One tile of a preview. It is written to on every frame of a drag, and becomes an ordinary
 * immutable tile only when the transform is committed.
 */
interface Sheet {
  readonly tile: Tile;
  readonly words: Int32Array;
  /** What this tile holds wherever the artwork is not: the layer's own tile, or a mask's blank. */
  readonly under: Uint8ClampedArray | null;
  readonly underWords: Int32Array | null;
  /** The part of the tile that differs from `under`, in tile coordinates. Empty when it has no width. */
  left: number;
  top: number;
  right: number;
  bottom: number;
  /** The same, for the frame being drawn. */
  nextLeft: number;
  nextTop: number;
  nextRight: number;
  nextBottom: number;
}

/** Puts part of one row of a preview tile back to what is under it. */
function restore(sheet: Sheet, row: number, from: number, to: number): void {
  if (to <= from) return;
  const start = row * TILE_SIZE + from;
  if (sheet.underWords === null) sheet.words.fill(0, start, start + to - from);
  else copyWords(sheet.underWords, start, sheet.words, start, to - from);
}

/** Lays a run of unmoved pixels over what is under them, the way sampling lays its samples. */
function placeRun(
  pixels: Uint8ClampedArray,
  words: Int32Array,
  from: number,
  sheet: Sheet,
  to: number,
  count: number,
  kind: number,
): void {
  const { tile, words: target, under, underWords } = sheet;
  if (under === null || underWords === null) {
    if ((kind & ROW_CLEAN) !== 0) {
      copyWords(words, from, target, to, count);
      return;
    }
    for (let index = 0; index < count; index += 1) {
      const word = words[from + index] as number;
      target[to + index] = (word & ALPHA) === 0 ? 0 : word;
    }
    return;
  }
  if ((kind & ROW_OPAQUE) !== 0) {
    copyWords(words, from, target, to, count);
    return;
  }
  for (let index = 0; index < count; index += 1) {
    const word = words[from + index] as number;
    const alpha = word & ALPHA;
    if (alpha === 0) {
      target[to + index] = underWords[to + index] as number;
    } else if (alpha === ALPHA) {
      target[to + index] = word;
    } else {
      const source = (from + index) * 4;
      const at = (to + index) * 4;
      const opacity = pixels[source + 3] as number;
      const keep = 1 - opacity / 255;
      tile[at] = (pixels[source] as number) + (under[at] as number) * keep;
      tile[at + 1] = (pixels[source + 1] as number) + (under[at + 1] as number) * keep;
      tile[at + 2] = (pixels[source + 2] as number) + (under[at + 2] as number) * keep;
      tile[at + 3] = opacity + (under[at + 3] as number) * keep;
    }
  }
}

/**
 * A surface with lifted artwork drawn back into it wherever the artist has dragged it. The preview
 * is drawn straight into tiles, so it is exactly what committing produces, and each frame touches
 * only what differs from the frame before.
 */
export class TransformPreview {
  readonly floating: FloatingImage;
  /** Where the artwork was last drawn, within the painting. */
  shown: Rect | null = null;
  readonly #base: TileMap;
  readonly #blank: Tile | null;
  readonly #sheets = new Map<number, Sheet>();
  readonly #band: (Sheet | null)[] = [];
  #drawn: Affine | null = null;

  /** `base` is the surface with the artwork lifted out, and `blank` what an absent tile of it holds. */
  constructor(floating: FloatingImage, base: TileMap, blank: Tile | null) {
    this.floating = floating;
    this.#base = base;
    this.#blank = blank;
  }

  /**
   * Redraws the artwork in `tiles` as `matrix` places it, and returns the area that may have
   * changed. `wrote` hears about every part of a tile that did.
   */
  draw(
    matrix: Affine,
    document: Rect,
    tiles: TileMap,
    wrote: ((tile: Tile, area: Rect) => void) | null,
  ): Rect | null {
    const next = intersectRect(transformedBounds(this.floating.bounds, matrix), document);
    const dirty = unionRect(this.shown, next);
    if (dirty === null) return null;
    if (this.#drawn !== null && drawsTheSame(this.#drawn, matrix)) return dirty;
    this.#drawn = matrix;
    const band = this.#band;
    const firstColumn = Math.floor(dirty.x / TILE_SIZE);
    const lastColumn = Math.floor((dirty.x + dirty.width - 1) / TILE_SIZE);
    const lastRow = Math.floor((dirty.y + dirty.height - 1) / TILE_SIZE);
    band.length = lastColumn - firstColumn + 1;
    for (let row = Math.floor(dirty.y / TILE_SIZE); row <= lastRow; row += 1) {
      const bandTop = row * TILE_SIZE;
      let drawing = false;
      for (let column = firstColumn; column <= lastColumn; column += 1) {
        const key = tileKey(column, row);
        const left = column * TILE_SIZE;
        if (
          next === null ||
          left >= next.x + next.width ||
          left + TILE_SIZE <= next.x ||
          bandTop >= next.y + next.height ||
          bandTop + TILE_SIZE <= next.y
        ) {
          this.#leave(key, tiles, wrote);
          band[column - firstColumn] = null;
          continue;
        }
        const sheet = this.#sheet(key);
        tiles.set(key, sheet.tile);
        band[column - firstColumn] = sheet;
        drawing = true;
      }
      if (!drawing) continue;
      this.floating.drawBand(
        matrix,
        next,
        Math.max(dirty.y, bandTop),
        Math.min(dirty.y + dirty.height, bandTop + TILE_SIZE),
        band,
        firstColumn,
        bandTop,
      );
      for (const sheet of band) {
        if (sheet === null) continue;
        const left = Math.min(sheet.left, sheet.nextLeft);
        const top = Math.min(sheet.top, sheet.nextTop);
        const right = Math.max(sheet.right, sheet.nextRight);
        const bottom = Math.max(sheet.bottom, sheet.nextBottom);
        if (right > left && wrote !== null) {
          wrote(sheet.tile, { x: left, y: top, width: right - left, height: bottom - top });
        }
        sheet.left = sheet.nextLeft;
        sheet.top = sheet.nextTop;
        sheet.right = sheet.nextRight;
        sheet.bottom = sheet.nextBottom;
        sheet.nextLeft = TILE_SIZE;
        sheet.nextTop = TILE_SIZE;
        sheet.nextRight = 0;
        sheet.nextBottom = 0;
      }
    }
    this.shown = next;
    return dirty;
  }

  #sheet(key: number): Sheet {
    const known = this.#sheets.get(key);
    if (known !== undefined) return known;
    const base = this.#base.get(key) ?? this.#blank;
    const under = base === null ? null : wordAligned(base);
    const tile = createTile();
    if (under !== null) tile.set(under);
    const sheet: Sheet = {
      tile,
      words: wordsOf(tile),
      under,
      underWords: under === null ? null : wordsOf(under),
      left: TILE_SIZE,
      top: TILE_SIZE,
      right: 0,
      bottom: 0,
      nextLeft: TILE_SIZE,
      nextTop: TILE_SIZE,
      nextRight: 0,
      nextBottom: 0,
    };
    this.#sheets.set(key, sheet);
    return sheet;
  }

  /**
   * The artwork no longer reaches this tile, so the surface shows its own tile there again. The
   * preview tile is put back to match, ready for the artwork to come back to.
   */
  #leave(key: number, tiles: TileMap, wrote: ((tile: Tile, area: Rect) => void) | null): void {
    const sheet = this.#sheets.get(key);
    if (sheet !== undefined && sheet.right > sheet.left) {
      for (let row = sheet.top; row < sheet.bottom; row += 1) {
        restore(sheet, row, sheet.left, sheet.right);
      }
      wrote?.(sheet.tile, {
        x: sheet.left,
        y: sheet.top,
        width: sheet.right - sheet.left,
        height: sheet.bottom - sheet.top,
      });
      sheet.left = TILE_SIZE;
      sheet.top = TILE_SIZE;
      sheet.right = 0;
      sheet.bottom = 0;
    }
    const under = this.#base.get(key);
    if (under === undefined) tiles.delete(key);
    else tiles.set(key, under);
  }
}

/**
 * The smallest rectangle holding what would be lifted: selected, and different from `empty` in the
 * byte at `channel`. That is alpha for paint, and for a mask its value against its fill.
 *
 * A row can only widen the rectangle at its ends, so once the rectangle is known to reach a row,
 * the row is read only as far in from each end as would be news.
 */
export function contentFrame(
  tiles: TileMap,
  channel: number,
  empty: number,
  selection: Selection | null,
  document: Rect,
): Rect | null {
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  const coverage = selection === null ? null : selection.mask;
  const within = selection === null ? document : selection.bounds;
  forEachTile(within, (column, row, x0, y0, x1, y1) => {
    const tile = tiles.get(tileKey(column, row));
    if (tile === undefined) return;
    const originX = column * TILE_SIZE;
    const originY = row * TILE_SIZE;
    for (let y = y0; y < y1; y += 1) {
      // Index of this row's byte for x = 0, in the tile and in the selection.
      const pixel = ((y - originY) * TILE_SIZE - originX) * 4 + channel;
      const selected = (y - within.y) * within.width - within.x;
      const reached = y >= top && y <= bottom;
      const stop = reached ? Math.min(x1, left) : x1;
      let first = x0;
      while (
        first < stop &&
        (tile[pixel + first * 4] === empty ||
          (coverage !== null && coverage[selected + first] === 0))
      ) {
        first += 1;
      }
      if (first < stop) {
        left = Math.min(left, first);
        if (y < top) top = y;
        if (y > bottom) bottom = y;
      } else if (!reached) {
        continue;
      }
      const floor = Math.max(x0 - 1, right);
      let last = x1 - 1;
      while (
        last > floor &&
        (tile[pixel + last * 4] === empty || (coverage !== null && coverage[selected + last] === 0))
      ) {
        last -= 1;
      }
      if (last > floor) right = last;
    }
  });
  if (right < left) return null;
  return { x: left, y: top, width: right - left + 1, height: bottom - top + 1 };
}

/** Artwork taken off a surface, and the surface that is left without it. */
export interface Lifted {
  readonly pixels: Uint8ClampedArray<ArrayBuffer>;
  readonly base: TileMap;
}

/**
 * Takes what is selected within `frame` off a layer's paint, or all of it with no selection. A
 * tile the lift does not touch stays the same object, and no committed tile is written to.
 */
export function liftPaint(tiles: TileMap, selection: Selection | null, frame: Rect): Lifted {
  const pixels = new Uint8ClampedArray(frame.width * frame.height * 4);
  if (selection === null) {
    forEachTile(frame, (column, row, left, top, right, bottom) => {
      const tile = tiles.get(tileKey(column, row));
      if (tile === undefined) return;
      for (let y = top; y < bottom; y += 1) {
        const from = ((y - row * TILE_SIZE) * TILE_SIZE + (left - column * TILE_SIZE)) * 4;
        const to = ((y - frame.y) * frame.width + (left - frame.x)) * 4;
        pixels.set(tile.subarray(from, from + (right - left) * 4), to);
      }
    });
    return { pixels, base: new Map() };
  }
  const base: TileMap = new Map(tiles);
  const { bounds, mask } = selection;
  const area = intersectRect(frame, bounds);
  if (area === null) return { pixels, base };
  forEachTile(area, (column, row, left, top, right, bottom) => {
    const key = tileKey(column, row);
    const tile = tiles.get(key);
    if (tile === undefined) return;
    let copy: Tile | null = null;
    for (let y = top; y < bottom; y += 1) {
      let at = ((y - row * TILE_SIZE) * TILE_SIZE + (left - column * TILE_SIZE)) * 4;
      let to = ((y - frame.y) * frame.width + (left - frame.x)) * 4;
      let selected = (y - bounds.y) * bounds.width + (left - bounds.x);
      for (let x = left; x < right; x += 1, at += 4, to += 4, selected += 1) {
        const coverage = mask[selected] as number;
        if (coverage === 0 || tile[at + 3] === 0) continue;
        copy ??= tile.slice() as Tile;
        if (coverage === 255) {
          pixels[to] = tile[at] as number;
          pixels[to + 1] = tile[at + 1] as number;
          pixels[to + 2] = tile[at + 2] as number;
          pixels[to + 3] = tile[at + 3] as number;
          copy[at] = 0;
          copy[at + 1] = 0;
          copy[at + 2] = 0;
          copy[at + 3] = 0;
          continue;
        }
        const keep = (255 - coverage) / 255;
        for (let channel = 0; channel < 4; channel += 1) {
          const value = tile[at + channel] as number;
          pixels[to + channel] = (value * coverage) / 255;
          copy[at + channel] = value * keep;
        }
      }
    }
    if (copy === null) return;
    if (isTileEmpty(copy)) base.delete(key);
    else base.set(key, copy);
  });
  return { pixels, base };
}

/**
 * Takes what is selected within `frame` off a mask. A mask is opaque grey, so it is lifted as the
 * amount it differs from its own fill. Then a move blends it over the base with the same arithmetic
 * as paint, and resampling cannot darken an edge.
 */
export function liftMask(
  tiles: TileMap,
  fill: 0 | 255,
  selection: Selection | null,
  frame: Rect,
): Lifted {
  const pixels = new Uint8ClampedArray(frame.width * frame.height * 4);
  const base: TileMap = selection === null ? new Map() : new Map(tiles);
  const area = selection === null ? frame : intersectRect(frame, selection.bounds);
  if (area === null) return { pixels, base };
  forEachTile(area, (column, row, left, top, right, bottom) => {
    const key = tileKey(column, row);
    const tile = tiles.get(key);
    if (tile === undefined) return;
    let copy: Tile | null = null;
    for (let y = top; y < bottom; y += 1) {
      let at = ((y - row * TILE_SIZE) * TILE_SIZE + (left - column * TILE_SIZE)) * 4;
      let to = ((y - frame.y) * frame.width + (left - frame.x)) * 4;
      let selected =
        selection === null
          ? 0
          : (y - selection.bounds.y) * selection.bounds.width + (left - selection.bounds.x);
      for (let x = left; x < right; x += 1, at += 4, to += 4, selected += 1) {
        const value = tile[at] as number;
        if (value === fill) continue;
        const coverage = selection === null ? 255 : (selection.mask[selected] as number);
        if (coverage === 0) continue;
        const lifted = (Math.abs(value - fill) * coverage) / 255;
        const ink = fill === 0 ? lifted : 0;
        pixels[to] = ink;
        pixels[to + 1] = ink;
        pixels[to + 2] = ink;
        pixels[to + 3] = lifted;
        if (selection === null) continue;
        copy ??= tile.slice() as Tile;
        const remaining = value + ((fill - value) * coverage) / 255;
        copy[at] = remaining;
        copy[at + 1] = remaining;
        copy[at + 2] = remaining;
      }
    }
    if (copy === null) return;
    if (isMaskTileBlank(copy, fill)) base.delete(key);
    else base.set(key, copy);
  });
  return { pixels, base };
}

/** Half the size, the way artwork is halved, for coverage alone. */
function halveCoverage(
  source: Uint8Array | Uint8ClampedArray,
  sourceWidth: number,
  sourceHeight: number,
) {
  const width = Math.max(1, Math.ceil(sourceWidth / 2));
  const height = Math.max(1, Math.ceil(sourceHeight / 2));
  const mask = new Uint8ClampedArray(width * height);
  for (let y = 0; y < height; y += 1) {
    const below = y * 2 + 1 < sourceHeight;
    for (let x = 0; x < width; x += 1) {
      const from = y * 2 * sourceWidth + x * 2;
      const beside = x * 2 + 1 < sourceWidth;
      let sum = source[from] as number;
      if (beside) sum += source[from + 1] as number;
      if (below) {
        sum += source[from + sourceWidth] as number;
        if (beside) sum += source[from + sourceWidth + 1] as number;
      }
      mask[y * width + x] = sum / 4;
    }
  }
  return { width, height, mask };
}

/**
 * A selection's coverage through `matrix`, over `target`. It is the alpha of the selection drawn as
 * artwork, worked out for the one channel that matters.
 */
function sampleCoverage(selection: Selection, matrix: Affine, target: Rect): Uint8Array {
  const output = new Uint8ClampedArray(target.width * target.height);
  const result = new Uint8Array(output.buffer);
  const { bounds } = selection;
  if (isUnscaled(matrix)) {
    const placed = {
      x: bounds.x + Math.round(matrix.e),
      y: bounds.y + Math.round(matrix.f),
      width: bounds.width,
      height: bounds.height,
    };
    const overlap = intersectRect(placed, target);
    if (overlap === null) return result;
    for (let y = 0; y < overlap.height; y += 1) {
      const from = (overlap.y + y - placed.y) * bounds.width + (overlap.x - placed.x);
      const to = (overlap.y + y - target.y) * target.width + (overlap.x - target.x);
      result.set(selection.mask.subarray(from, from + overlap.width), to);
    }
    return result;
  }
  const inverse = invert(matrix);
  if (inverse === null) return result;
  const scale = Math.min(Math.hypot(matrix.a, matrix.b), Math.hypot(matrix.c, matrix.d));
  const levelIndex = scale >= 0.5 ? 0 : Math.floor(Math.log2(1 / scale));
  let level: { width: number; height: number; mask: Uint8Array | Uint8ClampedArray } = {
    width: bounds.width,
    height: bounds.height,
    mask: selection.mask,
  };
  for (let index = 0; index < levelIndex; index += 1) {
    level = halveCoverage(level.mask, level.width, level.height);
  }
  const factor = 2 ** levelIndex;
  const { mask, width, height } = level;
  const maximumX = width - 1;
  const maximumY = height - 1;
  const stepU = inverse.a / factor;
  const stepV = inverse.b / factor;
  const firstX = target.x + 0.5;
  for (let y = 0; y < target.height; y += 1) {
    const py = target.y + y + 0.5;
    let u = (inverse.a * firstX + inverse.c * py + inverse.e - bounds.x) / factor - 0.5;
    let v = (inverse.b * firstX + inverse.d * py + inverse.f - bounds.y) / factor - 0.5;
    let at = y * target.width;
    for (let x = 0; x < target.width; x += 1, at += 1, u += stepU, v += stepV) {
      if (u >= 0 && v >= 0 && u < maximumX && v < maximumY) {
        const column = u | 0;
        const row = v | 0;
        const index = row * width + column;
        const a00 = mask[index] as number;
        const a10 = mask[index + 1] as number;
        const a01 = mask[index + width] as number;
        const a11 = mask[index + width + 1] as number;
        // Four equal neighbors weigh out to themselves, as they do for artwork.
        if (a00 === a10 && a00 === a01 && a00 === a11) {
          output[at] = a00;
          continue;
        }
        const fx = u - column;
        const fy = v - row;
        const w11 = fx * fy;
        const w10 = fx - w11;
        const w01 = fy - w11;
        const w00 = 1 - fx - fy + w11;
        output[at] = a00 * w00 + a10 * w10 + a01 * w01 + a11 * w11;
      } else if (u > -1 && v > -1 && u < width && v < height) {
        const column = Math.floor(u);
        const row = Math.floor(v);
        const fx = u - column;
        const fy = v - row;
        const left = column >= 0 && column < width;
        const right = column + 1 >= 0 && column + 1 < width;
        const top = row >= 0 && row < height;
        const bottom = row + 1 >= 0 && row + 1 < height;
        const index = row * width + column;
        output[at] =
          (left && top ? (mask[index] as number) : 0) * (1 - fx) * (1 - fy) +
          (right && top ? (mask[index + 1] as number) : 0) * fx * (1 - fy) +
          (left && bottom ? (mask[index + width] as number) : 0) * (1 - fx) * fy +
          (right && bottom ? (mask[index + width + 1] as number) : 0) * fx * fy;
      }
    }
  }
  return result;
}

/** Moves a selection along with the artwork it selected. */
export function transformSelection(
  selection: Selection,
  matrix: Affine,
  documentWidth: number,
  documentHeight: number,
): Selection | null {
  const target = intersectRect(transformedBounds(selection.bounds, matrix), {
    x: 0,
    y: 0,
    width: documentWidth,
    height: documentHeight,
  });
  if (target === null) return null;
  return trim({ bounds: target, mask: sampleCoverage(selection, matrix, target) });
}
