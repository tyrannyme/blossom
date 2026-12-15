/**
 * How one side of an image is resampled: for each pixel of the new side, which run of pixels on the
 * old side goes into it and how much of each. The weights of every new pixel sit `taps` apart, and
 * `counts` says how many of them it really has.
 */
interface Resampling {
  readonly taps: number;
  readonly starts: Int32Array;
  readonly counts: Int32Array;
  /** Held as 32-bit floats because that is how the weights have always been rounded. */
  readonly weights: Float32Array;
}

function resampling(sourceSize: number, size: number): Resampling {
  const ratio = sourceSize / size;
  const starts = new Int32Array(size);
  const counts = new Int32Array(size);
  let taps = 1;
  for (let index = 0; index < size; index += 1) {
    if (ratio >= 1) {
      const start = Math.floor(index * ratio);
      const end = Math.min(sourceSize, Math.ceil((index + 1) * ratio));
      starts[index] = start;
      counts[index] = end - start;
    } else {
      const position = (index + 0.5) * ratio - 0.5;
      const lower = Math.max(0, Math.floor(position));
      const upper = Math.min(sourceSize - 1, lower + 1);
      starts[index] = lower;
      counts[index] = upper === lower ? 1 : 2;
    }
    taps = Math.max(taps, counts[index] as number);
  }
  const weights = new Float32Array(size * taps);
  for (let index = 0; index < size; index += 1) {
    const start = starts[index] as number;
    const count = counts[index] as number;
    if (ratio >= 1) {
      const from = index * ratio;
      const to = (index + 1) * ratio;
      for (let at = start; at < start + count; at += 1) {
        weights[index * taps + at - start] = (Math.min(to, at + 1) - Math.max(from, at)) / ratio;
      }
    } else if (count === 1) {
      weights[index * taps] = 1;
    } else {
      const position = (index + 0.5) * ratio - 0.5;
      const t = Math.max(0, position - start);
      weights[index * taps] = 1 - t;
      weights[index * taps + 1] = t;
    }
  }
  return { taps, starts, counts, weights };
}

/*
 * The two functions below each do one row and are called once per row. A browser only compiles a
 * function properly once it has been called many times, and a resize is one call from outside.
 * Sums are added up first sample first, because the last digits of a sum of fractions depend on
 * the order.
 */

/** Resamples one row of RGBA bytes along its length into `count` RGB pixels of floats. */
function resampleRow(
  source: Uint8ClampedArray,
  from: number,
  output: Float32Array,
  to: number,
  first: number,
  count: number,
  { taps, starts, counts, weights }: Resampling,
): void {
  for (let x = first; x < first + count; x += 1, to += 3) {
    const at = from + (starts[x] as number) * 4;
    const tap = x * taps;
    // Two samples is by far the commonest case, growing an image or shrinking it a little.
    if (counts[x] === 2) {
      const weightA = weights[tap] as number;
      const weightB = weights[tap + 1] as number;
      output[to] = (source[at] as number) * weightA + (source[at + 4] as number) * weightB;
      output[to + 1] = (source[at + 1] as number) * weightA + (source[at + 5] as number) * weightB;
      output[to + 2] = (source[at + 2] as number) * weightA + (source[at + 6] as number) * weightB;
      continue;
    }
    let red = 0;
    let green = 0;
    let blue = 0;
    for (let index = 0; index < (counts[x] as number); index += 1) {
      const weight = weights[tap + index] as number;
      red += (source[at + index * 4] as number) * weight;
      green += (source[at + index * 4 + 1] as number) * weight;
      blue += (source[at + index * 4 + 2] as number) * weight;
    }
    output[to] = red;
    output[to + 1] = green;
    output[to + 2] = blue;
  }
}

/**
 * Blends `taps` rows of RGB floats, one after another from `from` and `stride` apart, into one row
 * of RGBA bytes. `weights` says from `tap` on how much of each to take.
 */
function blendRows(
  source: Float32Array,
  from: number,
  stride: number,
  weights: Float32Array,
  tap: number,
  taps: number,
  output: Uint8ClampedArray,
  to: number,
  count: number,
  alpha: number,
): void {
  if (taps === 2) {
    const weightA = weights[tap] as number;
    const weightB = weights[tap + 1] as number;
    const end = from + count * 3;
    for (let a = from, b = from + stride; a < end; a += 3, b += 3, to += 4) {
      output[to] = (source[a] as number) * weightA + (source[b] as number) * weightB;
      output[to + 1] = (source[a + 1] as number) * weightA + (source[b + 1] as number) * weightB;
      output[to + 2] = (source[a + 2] as number) * weightA + (source[b + 2] as number) * weightB;
      output[to + 3] = alpha;
    }
    return;
  }
  for (let x = 0; x < count; x += 1, to += 4) {
    let red = 0;
    let green = 0;
    let blue = 0;
    for (let index = 0; index < taps; index += 1) {
      const row = from + index * stride + x * 3;
      const weight = weights[tap + index] as number;
      red += (source[row] as number) * weight;
      green += (source[row + 1] as number) * weight;
      blue += (source[row + 2] as number) * weight;
    }
    output[to] = red;
    output[to + 1] = green;
    output[to + 2] = blue;
    output[to + 3] = alpha;
  }
}

/**
 * Part of what `resizeRgba` makes: the `area` of the resized image, with `alpha` in every pixel.
 * Each pixel of a resized image depends only on the pixels around its own place, so a part comes
 * out the same as it would cut from the whole, for the cost of the part.
 */
export function resizeRgbaArea(
  source: Uint8ClampedArray,
  sourceWidth: number,
  sourceHeight: number,
  width: number,
  height: number,
  area: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
  alpha = 255,
): Uint8ClampedArray<ArrayBuffer> {
  const output = new Uint8ClampedArray(area.width * area.height * 4);
  if (sourceWidth === width && sourceHeight === height) {
    // Nothing to resample, so the colors are copied as they are.
    for (let y = 0; y < area.height; y += 1) {
      let from = ((area.y + y) * width + area.x) * 4;
      let to = y * area.width * 4;
      for (let x = 0; x < area.width; x += 1, from += 4, to += 4) {
        output[to] = source[from] as number;
        output[to + 1] = source[from + 1] as number;
        output[to + 2] = source[from + 2] as number;
        output[to + 3] = alpha;
      }
    }
    return output;
  }
  const horizontal = resampling(sourceWidth, width);
  const vertical = resampling(sourceHeight, height);
  // Only the source rows that the area's rows are made from are resampled along their length.
  const firstRow = vertical.starts[area.y] as number;
  const last = area.y + area.height - 1;
  const lastRow = (vertical.starts[last] as number) + (vertical.counts[last] as number) - 1;
  const stride = area.width * 3;
  const intermediate = new Float32Array(stride * (lastRow - firstRow + 1));
  for (let row = firstRow; row <= lastRow; row += 1) {
    resampleRow(
      source,
      row * sourceWidth * 4,
      intermediate,
      (row - firstRow) * stride,
      area.x,
      area.width,
      horizontal,
    );
  }
  for (let y = 0; y < area.height; y += 1) {
    blendRows(
      intermediate,
      ((vertical.starts[area.y + y] as number) - firstRow) * stride,
      stride,
      vertical.weights,
      (area.y + y) * vertical.taps,
      vertical.counts[area.y + y] as number,
      output,
      y * area.width * 4,
      area.width,
      alpha,
    );
  }
  return output;
}

/** High-quality resize of opaque RGBA: area averaging down, bilinear up. */
export function resizeRgba(
  source: Uint8ClampedArray,
  sourceWidth: number,
  sourceHeight: number,
  width: number,
  height: number,
): Uint8ClampedArray<ArrayBuffer> {
  if (sourceWidth === width && sourceHeight === height) {
    return source.slice() as Uint8ClampedArray<ArrayBuffer>;
  }
  return resizeRgbaArea(source, sourceWidth, sourceHeight, width, height, {
    x: 0,
    y: 0,
    width,
    height,
  });
}

export function premultiply(rgba: Uint8ClampedArray): void {
  for (let index = 0; index < rgba.length; index += 4) {
    const alpha = rgba[index + 3] as number;
    if (alpha === 255) continue;
    const scale = alpha / 255;
    rgba[index] = (rgba[index] as number) * scale;
    rgba[index + 1] = (rgba[index + 1] as number) * scale;
    rgba[index + 2] = (rgba[index + 2] as number) * scale;
  }
}

/** How far a color has to be from the paper to contain any ink. */
const PAPER_MARGIN = 5;
const WHITE_PAPER: readonly [number, number, number] = [255, 255, 255];

/** The most ink seen so far, or what this channel needs if that is more. */
function channelInk(alpha: number, value: number, base: number): number {
  if (value < base - PAPER_MARGIN) {
    return Math.max(alpha, (base - PAPER_MARGIN - value) / (base - PAPER_MARGIN));
  }
  if (value > base + PAPER_MARGIN) {
    return Math.max(alpha, (value - base - PAPER_MARGIN) / (255 - base - PAPER_MARGIN));
  }
  return alpha;
}

/**
 * How much ink is in a color on a given paper, from 0 to 1. It is the least ink that could produce
 * the color, so the same color over that paper looks identical and also works over anything else.
 */
export function inkAlpha(
  red: number,
  green: number,
  blue: number,
  paper: readonly [number, number, number] = WHITE_PAPER,
): number {
  return channelInk(channelInk(channelInk(0, red, paper[0]), green, paper[1]), blue, paper[2]);
}

/**
 * The ink each possible byte of one channel calls for on paper of `base`, so a pixel's ink is the
 * most of three lookups. A byte close to the paper calls for none.
 */
export function inkTable(base: number): Float64Array {
  const table = new Float64Array(256);
  for (let value = 0; value < 256; value += 1) table[value] = channelInk(0, value, base);
  return table;
}
