import type { Rgb } from "../engine/brush";
import { resizeRgba } from "../engine/image";

/** How close to the paper a pixel can be and still count as paper a fill could run across. */
const OPEN_DISTANCE = 17;
/** Fills cannot squeeze through a gap in the outlines this narrow, in the model's pixels. */
const GAP_RADIUS = 1;
/** How far transparency reaches into the subject, so its edge has no fringe of white. */
const EDGE_RADIUS = 2;
/** How wide paint can be and still be a line, in the model's pixels. */
const LINE_RADIUS = 3;
/** Line art leaves almost nothing behind once its lines have been thinned away. */
const LINE_ART_SOLID_SHARE = 0.12;
const INK_DISTANCE = 30;
const WHITE: Rgb = [255, 255, 255];

export interface Matte {
  /** From 0 (see through, except for ink) to 255 (opaque subject), at the size it was built for. */
  readonly inside: Uint8Array;
  readonly lineArt: boolean;
}

/*
 * Everything below works on masks of 0 and 255 with a rim of zeros one pixel wide all round, so a
 * pixel's four neighbors can be read without asking whether it sits on an edge. `stride` is the
 * width with its rim.
 */

/** One row of growing by a pixel: set wherever it or one of its four neighbors is. */
function growRow(
  from: Uint8Array,
  to: Uint8Array,
  start: number,
  stride: number,
  width: number,
): void {
  for (let at = start; at < start + width; at += 1) {
    to[at] =
      (from[at] as number) |
      (from[at - 1] as number) |
      (from[at + 1] as number) |
      (from[at - stride] as number) |
      (from[at + stride] as number);
  }
}

/** Grows a rimmed mask by `radius` pixels, a pixel at a time. */
function grow(mask: Uint8Array, width: number, height: number, radius: number): Uint8Array {
  const stride = width + 2;
  let from = mask;
  let to: Uint8Array = new Uint8Array(mask.length);
  for (let pass = 0; pass < radius; pass += 1) {
    for (let y = 0; y < height; y += 1) growRow(from, to, (y + 1) * stride + 1, stride, width);
    const spare = from === mask ? new Uint8Array(mask.length) : from;
    from = to;
    to = spare;
  }
  return from;
}

/** Everything inside the rim swapped, set for clear and clear for set. */
function invert(mask: Uint8Array, width: number, height: number): Uint8Array {
  const stride = width + 2;
  const output = new Uint8Array(mask.length);
  for (let y = 0; y < height; y += 1) {
    const start = (y + 1) * stride + 1;
    for (let at = start; at < start + width; at += 1) output[at] = mask[at] === 0 ? 255 : 0;
  }
  return output;
}

/** Shrinking is growing what is not there. Past the edge of the image counts as nothing to grow. */
function shrink(mask: Uint8Array, width: number, height: number, radius: number): Uint8Array {
  return invert(grow(invert(mask, width, height), width, height, radius), width, height);
}

function countSet(mask: Uint8Array): number {
  let count = 0;
  for (let at = 0; at < mask.length; at += 1) if (mask[at] !== 0) count += 1;
  return count;
}

/** Marks everything in `open` connected to the edge of the image. */
function floodFromEdge(open: Uint8Array, width: number, height: number): Uint8Array {
  const stride = width + 2;
  const reached = new Uint8Array(open.length);
  // A pixel goes on the stack once, when it is first reached.
  const stack = new Int32Array(width * height);
  let top = 0;
  const seed = (at: number) => {
    if (open[at] !== 0 && reached[at] === 0) {
      reached[at] = 255;
      stack[top] = at;
      top += 1;
    }
  };
  for (let x = 0; x < width; x += 1) {
    seed(stride + 1 + x);
    seed(height * stride + 1 + x);
  }
  for (let y = 0; y < height; y += 1) {
    seed((y + 1) * stride + 1);
    seed((y + 1) * stride + width);
  }
  while (top > 0) {
    top -= 1;
    const at = stack[top] as number;
    // The rim is never open, so no neighbor can lead off the image.
    const left = at - 1;
    if (open[left] !== 0 && reached[left] === 0) {
      reached[left] = 255;
      stack[top] = left;
      top += 1;
    }
    const right = at + 1;
    if (open[right] !== 0 && reached[right] === 0) {
      reached[right] = 255;
      stack[top] = right;
      top += 1;
    }
    const above = at - stride;
    if (open[above] !== 0 && reached[above] === 0) {
      reached[above] = 255;
      stack[top] = above;
      top += 1;
    }
    const below = at + stride;
    if (open[below] !== 0 && reached[below] === 0) {
      reached[below] = 255;
      stack[top] = below;
      top += 1;
    }
  }
  return reached;
}

/**
 * Works out which parts of an image on its paper are subject and which are just the paper, for
 * line art and for models that cannot return transparency. Line art counts as ink only, so the
 * inside of every shape stays open for color. On a painting only paper connected to the edge is
 * removed, because white cloth and white paper look identical, and a hole in a shirt is worse than
 * a pocket of paper left between strands of hair.
 */
export function buildMatte(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  paper: Rgb = WHITE,
): Matte {
  const count = width * height;
  const stride = width + 2;
  const open = new Uint8Array(stride * (height + 2));
  const ink = new Uint8Array(open.length);
  let inked = 0;
  for (let y = 0; y < height; y += 1) {
    let at = y * width * 4;
    const start = (y + 1) * stride + 1;
    for (let to = start; to < start + width; to += 1, at += 4) {
      const distance = Math.max(
        Math.abs((pixels[at] as number) - paper[0]),
        Math.abs((pixels[at + 1] as number) - paper[1]),
        Math.abs((pixels[at + 2] as number) - paper[2]),
      );
      if (distance <= OPEN_DISTANCE) open[to] = 255;
      if (distance > INK_DISTANCE) {
        ink[to] = 255;
        inked += 1;
      }
    }
  }

  const solid = inked === 0 ? 0 : countSet(shrink(ink, width, height, LINE_RADIUS));
  if (inked > 0 && solid / inked < LINE_ART_SOLID_SHARE) {
    return { inside: new Uint8Array(count), lineArt: true };
  }

  const passable = shrink(open, width, height, GAP_RADIUS);
  const background = grow(
    floodFromEdge(passable, width, height),
    width,
    height,
    GAP_RADIUS + EDGE_RADIUS,
  );
  const inside = new Uint8Array(count);
  for (let y = 0; y < height; y += 1) {
    const from = (y + 1) * stride + 1;
    const to = y * width;
    for (let x = 0; x < width; x += 1) inside[to + x] = background[from + x] === 0 ? 255 : 0;
  }
  return { inside, lineArt: false };
}

/**
 * Builds a matte at a working size, so a huge painting costs no more than a small one. `shrunk` is
 * `pixels` already resized to that working size, for a caller that has it to hand.
 */
export function matteAtScale(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  scale: number,
  paper: Rgb = WHITE,
  shrunk: Uint8ClampedArray | null = null,
): { readonly matte: Matte; readonly width: number; readonly height: number } {
  if (scale >= 1) return { matte: buildMatte(pixels, width, height, paper), width, height };
  const smallWidth = Math.max(1, Math.round(width * scale));
  const smallHeight = Math.max(1, Math.round(height * scale));
  return {
    matte: buildMatte(
      shrunk ?? resizeRgba(pixels, width, height, smallWidth, smallHeight),
      smallWidth,
      smallHeight,
      paper,
    ),
    width: smallWidth,
    height: smallHeight,
  };
}
