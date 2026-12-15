import { describe, expect, it } from "vitest";

import type { Rgb } from "../engine/brush";
import type { Rect } from "../engine/geometry";
import { intersectRect } from "../engine/geometry";
import * as fastImage from "../engine/image";
import * as fastMatte from "./matte";
import * as fastRegions from "./regions";

/**
 * Placing a model's result was made fast under one rule: not a single pixel may come out
 * differently. What follows is the code as it was before, from the resize it leans on to the matte
 * and the placing itself, kept word for word as the thing to compare against. It is slow and plain
 * on purpose, and must never be tidied to match the code it checks.
 */

const fast = { ...fastImage, ...fastRegions };

// The engine's image helpers, as they were.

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
  const horizontal = weights(sourceWidth, width);
  const vertical = weights(sourceHeight, height);
  const intermediate = new Float32Array(width * sourceHeight * 3);
  for (let y = 0; y < sourceHeight; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let red = 0;
      let green = 0;
      let blue = 0;
      const { start, values } = horizontal[x] as AxisWeights;
      for (let index = 0; index < values.length; index += 1) {
        const offset = (y * sourceWidth + start + index) * 4;
        const weight = values[index] as number;
        red += (source[offset] as number) * weight;
        green += (source[offset + 1] as number) * weight;
        blue += (source[offset + 2] as number) * weight;
      }
      const target = (y * width + x) * 3;
      intermediate[target] = red;
      intermediate[target + 1] = green;
      intermediate[target + 2] = blue;
    }
  }
  const output = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    const { start, values } = vertical[y] as AxisWeights;
    for (let x = 0; x < width; x += 1) {
      let red = 0;
      let green = 0;
      let blue = 0;
      for (let index = 0; index < values.length; index += 1) {
        const offset = ((start + index) * width + x) * 3;
        const weight = values[index] as number;
        red += (intermediate[offset] as number) * weight;
        green += (intermediate[offset + 1] as number) * weight;
        blue += (intermediate[offset + 2] as number) * weight;
      }
      const target = (y * width + x) * 4;
      output[target] = red;
      output[target + 1] = green;
      output[target + 2] = blue;
      output[target + 3] = 255;
    }
  }
  return output;
}

interface AxisWeights {
  readonly start: number;
  readonly values: Float32Array;
}

function weights(sourceSize: number, size: number): readonly AxisWeights[] {
  const ratio = sourceSize / size;
  const result: AxisWeights[] = [];
  for (let index = 0; index < size; index += 1) {
    if (ratio >= 1) {
      const from = index * ratio;
      const to = (index + 1) * ratio;
      const start = Math.floor(from);
      const end = Math.min(sourceSize, Math.ceil(to));
      const values = new Float32Array(end - start);
      for (let at = start; at < end; at += 1) {
        values[at - start] = (Math.min(to, at + 1) - Math.max(from, at)) / ratio;
      }
      result.push({ start, values });
    } else {
      const position = (index + 0.5) * ratio - 0.5;
      const lower = Math.max(0, Math.floor(position));
      const upper = Math.min(sourceSize - 1, lower + 1);
      const t = Math.max(0, position - lower);
      result.push(
        upper === lower
          ? { start: lower, values: Float32Array.of(1) }
          : { start: lower, values: Float32Array.of(1 - t, t) },
      );
    }
  }
  return result;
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

/**
 * How much ink is in a color on a given paper, from 0 to 1. It is the least ink that could produce
 * the color, so the same color over that paper looks identical and also works over anything else.
 */
export function inkAlpha(
  red: number,
  green: number,
  blue: number,
  paper: readonly [number, number, number] = [255, 255, 255],
): number {
  let alpha = 0;
  for (const [value, base] of [
    [red, paper[0]],
    [green, paper[1]],
    [blue, paper[2]],
  ] as const) {
    if (value < base - PAPER_MARGIN) {
      alpha = Math.max(alpha, (base - PAPER_MARGIN - value) / (base - PAPER_MARGIN));
    } else if (value > base + PAPER_MARGIN) {
      alpha = Math.max(alpha, (value - base - PAPER_MARGIN) / (255 - base - PAPER_MARGIN));
    }
  }
  return alpha;
}

// Telling subject from paper, as it was.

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
const MATTE_WHITE: Rgb = [255, 255, 255];

export interface Matte {
  /** From 0 (see through, except for ink) to 255 (opaque subject), at the size it was built for. */
  readonly inside: Uint8Array;
  readonly lineArt: boolean;
}

function grow(values: Uint8Array, width: number, height: number, radius: number): Uint8Array {
  let from = values;
  for (let pass = 0; pass < radius; pass += 1) {
    const to = from.slice();
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const at = y * width + x;
        if (from[at] !== 0) continue;
        if (
          (x > 0 && from[at - 1] !== 0) ||
          (x < width - 1 && from[at + 1] !== 0) ||
          (y > 0 && from[at - width] !== 0) ||
          (y < height - 1 && from[at + width] !== 0)
        ) {
          to[at] = 255;
        }
      }
    }
    from = to;
  }
  return from;
}

function shrink(values: Uint8Array, width: number, height: number, radius: number): Uint8Array {
  const inverse = grow(
    values.map((value) => (value === 0 ? 255 : 0)),
    width,
    height,
    radius,
  );
  return inverse.map((value) => (value === 0 ? 255 : 0));
}

/** Marks everything in `open` connected to a seed. */
function flood(open: Uint8Array, width: number, seeds: readonly number[]): Uint8Array {
  const reached = new Uint8Array(open.length);
  const stack: number[] = [];
  const visit = (at: number) => {
    if (open[at] !== 0 && reached[at] === 0) {
      reached[at] = 255;
      stack.push(at);
    }
  };
  seeds.forEach(visit);
  while (stack.length > 0) {
    const at = stack.pop() as number;
    const x = at % width;
    if (x > 0) visit(at - 1);
    if (x < width - 1) visit(at + 1);
    if (at >= width) visit(at - width);
    if (at < open.length - width) visit(at + width);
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
  paper: Rgb = MATTE_WHITE,
): Matte {
  const count = width * height;
  const open = new Uint8Array(count);
  const ink = new Uint8Array(count);
  for (let index = 0; index < count; index += 1) {
    const at = index * 4;
    const distance = Math.max(
      Math.abs((pixels[at] as number) - paper[0]),
      Math.abs((pixels[at + 1] as number) - paper[1]),
      Math.abs((pixels[at + 2] as number) - paper[2]),
    );
    if (distance <= OPEN_DISTANCE) open[index] = 255;
    if (distance > INK_DISTANCE) ink[index] = 255;
  }

  let inked = 0;
  for (const value of ink) if (value !== 0) inked += 1;
  let solid = 0;
  for (const value of shrink(ink, width, height, LINE_RADIUS)) if (value !== 0) solid += 1;
  if (inked > 0 && solid / inked < LINE_ART_SOLID_SHARE) {
    return { inside: new Uint8Array(count), lineArt: true };
  }

  const passable = shrink(open, width, height, GAP_RADIUS);
  const seeds: number[] = [];
  for (let x = 0; x < width; x += 1) seeds.push(x, count - width + x);
  for (let y = 0; y < height; y += 1) seeds.push(y * width, y * width + width - 1);
  const background = grow(flood(passable, width, seeds), width, height, GAP_RADIUS + EDGE_RADIUS);
  return {
    inside: background.map((value) => (value === 0 ? 255 : 0)),
    lineArt: false,
  };
}

/** Builds a matte at a working size, so a huge painting costs no more than a small one. */
export function matteAtScale(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  scale: number,
  paper: Rgb = MATTE_WHITE,
): { readonly matte: Matte; readonly width: number; readonly height: number } {
  if (scale >= 1) return { matte: buildMatte(pixels, width, height, paper), width, height };
  const smallWidth = Math.max(1, Math.round(width * scale));
  const smallHeight = Math.max(1, Math.round(height * scale));
  return {
    matte: buildMatte(
      resizeRgba(pixels, width, height, smallWidth, smallHeight),
      smallWidth,
      smallHeight,
      paper,
    ),
    width: smallWidth,
    height: smallHeight,
  };
}

// Placing a result, as it was.

export const MODEL_IMAGE_SIZE = 1024;
const EDIT_MARGIN = 96;
const MINIMUM_EDIT_SIDE = 256;
const MAXIMUM_EDIT_SIDE = 1024;
const MINIMUM_CONTEXT_SIDE = 512;
const CONTEXT_FACTOR = 1.5;
const MAXIMUM_FEATHER = 32;
const ASPECT_TOLERANCE = 0.02;
const MINIMUM_RESULT_SIDE = 256;
const MAXIMUM_RESULT_SIDE = 8192;
const TINT_BAND = 16;
const MAXIMUM_TINT = 12;
const CHANGE_TOLERANCE_RADIUS = 3;
const CHANGE_THRESHOLD = 24;
/** Redrawing softens a thin line a lot, so paint counts as removed only once it has really gone. */
const REMOVAL_THRESHOLD = 96;
/** How far a color's hue can drift before it counts as gone, on the same 0 to 255 scale. */
const HUE_REMOVAL_THRESHOLD = 72;
const CHANGE_GROWTH = 8;
const CHANGE_SOFTNESS = 6;
/** Anything darker than this in the painting so far is paint a result must not silently overlap. */
const BARE_SOURCE_DISTANCE = 11;
const WHITE: Rgb = [255, 255, 255];
/** How much of the paint under it a result must have redrawn to count as a repaint. */
const REPAINT_SHARE = 0.6;
/** How thick a line can be and still count as covered by paint on both sides, in model pixels. */
const LINE_BRIDGE = 6;
const PAINT_NEIGHBORHOOD = 6;

/**
 * Everything needed to place a result. It is recorded when the crop is captured, because the view
 * and the painting can both change while a model is working.
 *
 * `edit` is where the result may change the painting. `context` is the artwork the model sees. Both
 * sit inside a square of `side` document pixels, sent to the model at `modelSize`. Where the document
 * is narrower than the square, `padLeft` and `padTop` place it on plain paper.
 */
export interface CropMapping {
  readonly edit: Rect;
  readonly context: Rect;
  readonly side: number;
  readonly padLeft: number;
  readonly padTop: number;
  readonly modelSize: number;
}

/** Whether marks this size fit a local crop. Anything larger would be cut off by it. */
export function fitsLocalCrop(marks: Rect): boolean {
  return Math.max(marks.width, marks.height) + EDIT_MARGIN * 2 <= MAXIMUM_EDIT_SIDE;
}

/**
 * A close crop around recent marks, which keeps as much detail as a model can return. It suits small
 * continuations, and a request that names no place at all should not use it.
 */
export function planCrop(marks: Rect, documentWidth: number, documentHeight: number): CropMapping {
  const edit = planEdit(marks, documentWidth, documentHeight);
  const side = Math.max(
    MINIMUM_CONTEXT_SIDE,
    Math.ceil(Math.max(edit.width, edit.height) * CONTEXT_FACTOR),
  );
  const horizontal = placeAxis(edit.x + edit.width / 2, side, documentWidth);
  const vertical = placeAxis(edit.y + edit.height / 2, side, documentHeight);
  return {
    edit,
    context: { x: horizontal.at, y: vertical.at, width: horizontal.size, height: vertical.size },
    side,
    padLeft: horizontal.pad,
    padTop: vertical.pad,
    modelSize: MODEL_IMAGE_SIZE,
  };
}

/**
 * Everything in `area`, usually what the artist can see. A request like "finish her hair" can land
 * anywhere, and a box around the last stroke would cut it off in a visible rectangle. The model may
 * change all that it is shown, so an edit that reaches the canvas edge has no seam at all.
 */
export function planViewCrop(
  area: Rect,
  documentWidth: number,
  documentHeight: number,
): CropMapping {
  const x = Math.max(0, Math.floor(area.x));
  const y = Math.max(0, Math.floor(area.y));
  const right = Math.min(documentWidth, Math.ceil(area.x + area.width));
  const bottom = Math.min(documentHeight, Math.ceil(area.y + area.height));
  const side = Math.max(MINIMUM_CONTEXT_SIDE, right - x, bottom - y);
  const horizontal = placeAxis((x + right) / 2, side, documentWidth);
  const vertical = placeAxis((y + bottom) / 2, side, documentHeight);
  const context = {
    x: horizontal.at,
    y: vertical.at,
    width: horizontal.size,
    height: vertical.size,
  };
  return {
    edit: context,
    context,
    side,
    padLeft: horizontal.pad,
    padTop: vertical.pad,
    modelSize: MODEL_IMAGE_SIZE,
  };
}

function planEdit(marks: Rect, documentWidth: number, documentHeight: number): Rect {
  const horizontal = editAxis(marks.x, marks.width, documentWidth);
  const vertical = editAxis(marks.y, marks.height, documentHeight);
  return { x: horizontal.at, y: vertical.at, width: horizontal.size, height: vertical.size };
}

function editAxis(at: number, size: number, documentSize: number): { at: number; size: number } {
  const wanted = Math.min(
    documentSize,
    MAXIMUM_EDIT_SIDE,
    Math.max(MINIMUM_EDIT_SIDE, Math.ceil(size + EDIT_MARGIN * 2)),
  );
  const center = at + size / 2;
  const start = Math.round(center - wanted / 2);
  return { at: Math.max(0, Math.min(documentSize - wanted, start)), size: wanted };
}

function placeAxis(
  center: number,
  side: number,
  documentSize: number,
): { at: number; size: number; pad: number } {
  if (side >= documentSize) {
    return { at: 0, size: documentSize, pad: Math.floor((side - documentSize) / 2) };
  }
  const start = Math.round(center - side / 2);
  return { at: Math.max(0, Math.min(documentSize - side, start)), size: side, pad: 0 };
}

/** Builds the exact image sent to a model, from opaque pixels of the context area. */
export function buildModelImage(
  context: Uint8ClampedArray,
  mapping: CropMapping,
  paper: Rgb = WHITE,
): Uint8ClampedArray<ArrayBuffer> {
  const square = new Uint8ClampedArray(mapping.side * mapping.side * 4).fill(255);
  if (paper !== WHITE) {
    for (let at = 0; at < square.length; at += 4) square.set(paper, at);
  }
  const { width, height } = mapping.context;
  for (let y = 0; y < height; y += 1) {
    const start = y * width * 4;
    square.set(
      context.subarray(start, start + width * 4),
      ((y + mapping.padTop) * mapping.side + mapping.padLeft) * 4,
    );
  }
  return resizeRgba(square, mapping.side, mapping.side, mapping.modelSize, mapping.modelSize);
}

export class IncompatibleResultError extends Error {}

/** A model may answer at another resolution, but a different shape means a different framing. */
export function assertCompatibleResult(width: number, height: number): void {
  if (
    Math.min(width, height) < MINIMUM_RESULT_SIDE ||
    Math.max(width, height) > MAXIMUM_RESULT_SIDE ||
    Math.abs(width / height - 1) > ASPECT_TOLERANCE
  ) {
    throw new IncompatibleResultError(`The model returned an unusable ${width}×${height} image.`);
  }
}

/**
 * Reverses the capture transform and applies the edit mask, returning premultiplied pixels for the
 * edit area, with the paper taken out. Nothing outside the edit area can change, whatever the model
 * returned.
 */
export function buildProposalPixels(
  result: Uint8ClampedArray,
  resultWidth: number,
  resultHeight: number,
  mapping: CropMapping,
  documentWidth: number,
  documentHeight: number,
  source: Uint8ClampedArray | null = null,
  /** Keeps only what the model visibly changed. Off when the point is to repaint everything. */
  changesOnly = false,
  /** The model's own transparency for `result`, one value per pixel, if it returned any. */
  resultAlpha: Uint8Array | null = null,
  paper: Rgb = WHITE,
): Uint8ClampedArray<ArrayBuffer> {
  assertCompatibleResult(resultWidth, resultHeight);
  const square = resizeRgba(result, resultWidth, resultHeight, mapping.side, mapping.side);
  const { edit, context } = mapping;
  const area = intersectRect(edit, context);
  if (area === null || area.width !== edit.width || area.height !== edit.height) {
    throw new IncompatibleResultError("The edit area is outside the captured context.");
  }
  const pixels = cropWithoutPadding(square, mapping);
  let changes: Uint8Array | null = null;
  let redrawn = false;
  let nearPaint: Uint8Array | null = null;
  if (source !== null) {
    removeTint(pixels, source, edit.width, edit.height);
    if (changesOnly) {
      ({
        mask: changes,
        redrawn,
        nearPaint,
      } = changesAtModelScale(pixels, source, edit, mapping, paper));
    }
  }
  const scaled = matteAtScale(
    pixels,
    edit.width,
    edit.height,
    mapping.modelSize / mapping.side,
    paper,
  );
  const inside = enlargeMask(
    scaled.matte.inside,
    scaled.width,
    scaled.height,
    edit.width,
    edit.height,
  );
  const modelAlpha =
    resultAlpha === null || scaled.matte.lineArt
      ? null
      : alphaForEdit(resultAlpha, resultWidth, resultHeight, mapping);
  const inkAt = (index: number): number => {
    if (modelAlpha !== null) return (modelAlpha[index] as number) / 255;
    const at = index * 4;
    return inkAlpha(
      pixels[at] as number,
      pixels[at + 1] as number,
      pixels[at + 2] as number,
      paper,
    );
  };
  const selfContained = scaled.matte.lineArt || (changes !== null && redrawn);
  const mask = featherMask(edit, documentWidth, documentHeight);
  for (let index = 0; index < mask.length; index += 1) {
    const at = index * 4;
    const red = pixels[at] as number;
    const green = pixels[at + 1] as number;
    const blue = pixels[at + 2] as number;
    const fade = mask[index] as number;
    const changed = changes === null ? 1 : (changes[index] as number) / 255;
    const onPaint = !selfContained && source !== null && awayFromPaper(source, at, paper);

    // Over existing paint a result has to cover it, or removing something could never show.
    if (onPaint) {
      const alpha = fade * changed;
      pixels[at] = red * alpha;
      pixels[at + 1] = green * alpha;
      pixels[at + 2] = blue * alpha;
      pixels[at + 3] = 255 * alpha;
      continue;
    }
    // Elsewhere only the subject lands, and ink keeps its soft edges without a fringe of paper.
    // A model's own edge is better than any guess, and it knows white cloth from white paper.
    const ink = inkAt(index);
    const body = modelAlpha === null ? (inside[index] as number) / 255 : 0;
    const modelSubject = modelAlpha === null ? 0 : ink;
    const bare = (1 - ink) * (1 - body);
    // A small edit keeps only its changes beside the artist's marks, so a soft redraw cannot blur
    // them. Away from any paint the subject stands, or a new white dress would be see-through.
    const clear = nearPaint === null ? 1 : 1 - (nearPaint[index] as number) / 255;
    const keep = fade * (selfContained ? 1 : Math.max(changed, body * clear, modelSubject * clear));
    pixels[at] = Math.max(0, red - bare * paper[0]) * keep;
    pixels[at + 1] = Math.max(0, green - bare * paper[1]) * keep;
    pixels[at + 2] = Math.max(0, blue - bare * paper[2]) * keep;
    pixels[at + 3] = (ink + (1 - ink) * body) * 255 * keep;
  }
  return pixels;
}

function awayFromPaper(pixels: Uint8ClampedArray, at: number, paper: Rgb): boolean {
  return (
    Math.abs((pixels[at] as number) - paper[0]) > BARE_SOURCE_DISTANCE ||
    Math.abs((pixels[at + 1] as number) - paper[1]) > BARE_SOURCE_DISTANCE ||
    Math.abs((pixels[at + 2] as number) - paper[2]) > BARE_SOURCE_DISTANCE
  );
}

/** Where existing paint is, grown a little. Only there can a soft redraw smear the artist's marks. */
function paintNeighborhood(
  source: Uint8ClampedArray,
  width: number,
  height: number,
  paper: Rgb,
): Uint8Array {
  const paint = new Uint8Array(width * height);
  for (let index = 0; index < paint.length; index += 1) {
    if (awayFromPaper(source, index * 4, paper)) paint[index] = 255;
  }
  return spread(paint, width, height, PAINT_NEIGHBORHOOD, true);
}

/**
 * Whether a result redrew most of the paint under it, which makes it stand alone. It must not lean
 * on the sketch beneath, or hiding that sketch would leave holes wherever the two lines agreed. A
 * line with new paint on both sides counts as redrawn, and a stroke beside a new mark does not.
 */
function redrawsPaint(
  changes: Uint8Array,
  source: Uint8ClampedArray,
  width: number,
  height: number,
  paper: Rgb,
): boolean {
  const changed = changes.map((value) => (value > 127 ? 255 : 0));
  const closed = spread(
    spread(changed, width, height, LINE_BRIDGE, true),
    width,
    height,
    LINE_BRIDGE,
    false,
  );
  let paint = 0;
  let covered = 0;
  for (let index = 0; index < closed.length; index += 1) {
    if (!awayFromPaper(source, index * 4, paper)) continue;
    paint += 1;
    if (closed[index] !== 0) covered += 1;
  }
  return paint > 0 && covered / paint >= REPAINT_SHARE;
}

/** Takes transparency through the same resize and crop as the colors it belongs to. */
function alphaForEdit(
  alpha: Uint8Array,
  width: number,
  height: number,
  mapping: CropMapping,
): Uint8Array {
  const carrier = new Uint8ClampedArray(width * height * 4);
  for (let index = 0; index < alpha.length; index += 1) carrier[index * 4] = alpha[index] as number;
  const square = resizeRgba(carrier, width, height, mapping.side, mapping.side);
  const cropped = cropWithoutPadding(square, mapping);
  const output = new Uint8Array(mapping.edit.width * mapping.edit.height);
  for (let index = 0; index < output.length; index += 1) {
    output[index] = cropped[index * 4] as number;
  }
  return output;
}

/**
 * A model drifts by a few of its own pixels, so changes are judged at the size it worked in. On a
 * crop larger than that, comparing every document pixel would count ordinary drift as new paint.
 */
function changesAtModelScale(
  pixels: Uint8ClampedArray,
  source: Uint8ClampedArray,
  edit: Rect,
  mapping: CropMapping,
  paper: Rgb,
): {
  readonly mask: Uint8Array | null;
  readonly redrawn: boolean;
  readonly nearPaint: Uint8Array;
} {
  const scale = mapping.modelSize / mapping.side;
  if (scale >= 1) {
    const mask = changeMask(pixels, source, edit.width, edit.height);
    return {
      mask,
      redrawn: mask !== null && redrawsPaint(mask, source, edit.width, edit.height, paper),
      nearPaint: paintNeighborhood(source, edit.width, edit.height, paper),
    };
  }
  const width = Math.max(1, Math.round(edit.width * scale));
  const height = Math.max(1, Math.round(edit.height * scale));
  const smallSource = resizeRgba(source, edit.width, edit.height, width, height);
  const small = changeMask(
    resizeRgba(pixels, edit.width, edit.height, width, height),
    smallSource,
    width,
    height,
  );
  const nearPaint = enlargeMask(
    paintNeighborhood(smallSource, width, height, paper),
    width,
    height,
    edit.width,
    edit.height,
  );
  return small === null
    ? { mask: null, redrawn: false, nearPaint }
    : {
        mask: enlargeMask(small, width, height, edit.width, edit.height),
        redrawn: redrawsPaint(small, smallSource, width, height, paper),
        nearPaint,
      };
}

function enlargeMask(
  mask: Uint8Array,
  width: number,
  height: number,
  targetWidth: number,
  targetHeight: number,
): Uint8Array {
  const output = new Uint8Array(targetWidth * targetHeight);
  for (let y = 0; y < targetHeight; y += 1) {
    const fromY = Math.max(0, ((y + 0.5) * height) / targetHeight - 0.5);
    const top = Math.floor(fromY);
    const bottom = Math.min(height - 1, top + 1);
    const down = fromY - top;
    for (let x = 0; x < targetWidth; x += 1) {
      const fromX = Math.max(0, ((x + 0.5) * width) / targetWidth - 0.5);
      const left = Math.floor(fromX);
      const right = Math.min(width - 1, left + 1);
      const across = fromX - left;
      const upper =
        (mask[top * width + left] as number) * (1 - across) +
        (mask[top * width + right] as number) * across;
      const lower =
        (mask[bottom * width + left] as number) * (1 - across) +
        (mask[bottom * width + right] as number) * across;
      output[y * targetWidth + x] = upper * (1 - down) + lower * down;
    }
  }
  return output;
}

/** Replaces each value with the lowest or highest within `radius`, on a square neighborhood. */
function spread(
  values: Uint8Array,
  width: number,
  height: number,
  radius: number,
  high: boolean,
): Uint8Array {
  // Every pass swaps twice, so without a copy the result would be `values`, overwritten.
  let from: Uint8Array = values.slice();
  let to: Uint8Array = new Uint8Array(values.length);
  const pick = high
    ? (a: number, b: number, c: number) => (a > b ? (a > c ? a : c) : b > c ? b : c)
    : (a: number, b: number, c: number) => (a < b ? (a < c ? a : c) : b < c ? b : c);
  for (let pass = 0; pass < radius; pass += 1) {
    for (let y = 0; y < height; y += 1) {
      const row = y * width;
      for (let x = 0; x < width; x += 1) {
        to[row + x] = pick(
          from[row + (x > 0 ? x - 1 : x)] as number,
          from[row + x] as number,
          from[row + (x < width - 1 ? x + 1 : x)] as number,
        );
      }
    }
    [from, to] = [to, from];
    for (let y = 0; y < height; y += 1) {
      const row = y * width;
      const above = (y > 0 ? y - 1 : y) * width;
      const below = (y < height - 1 ? y + 1 : y) * width;
      for (let x = 0; x < width; x += 1) {
        to[row + x] = pick(
          from[above + x] as number,
          from[row + x] as number,
          from[below + x] as number,
        );
      }
    }
    [from, to] = [to, from];
  }
  return from;
}

/** A box blur along both axes, which softens the edge of a mask. */
function soften(values: Uint8Array, width: number, height: number, radius: number): Uint8Array {
  const size = radius * 2 + 1;
  const across = new Uint8Array(values.length);
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    let sum = 0;
    for (let x = -radius; x <= radius; x += 1) sum += values[row + Math.max(0, x)] as number;
    for (let x = 0; x < width; x += 1) {
      across[row + x] = sum / size;
      sum +=
        (values[row + Math.min(width - 1, x + radius + 1)] as number) -
        (values[row + Math.max(0, x - radius)] as number);
    }
  }
  const output = new Uint8Array(values.length);
  for (let x = 0; x < width; x += 1) {
    let sum = 0;
    for (let y = -radius; y <= radius; y += 1) sum += across[Math.max(0, y) * width + x] as number;
    for (let y = 0; y < height; y += 1) {
      output[y * width + x] = sum / size;
      sum +=
        (across[Math.min(height - 1, y + radius + 1) * width + x] as number) -
        (across[Math.max(0, y - radius) * width + x] as number);
    }
  }
  return output;
}

/**
 * Finds what the model really changed, from 0 (keep the painting) to 255 (use the result). Models
 * redraw the whole image, which softens lines and shifts colors even where they add nothing, and
 * those pixels should stay exactly as painted.
 *
 * A pixel counts as unchanged if its color falls within the range of the original colors close by.
 * That forgives a line that moved slightly or got softer, since the line's color is still nearby,
 * while a new mark on bare paper has no such match. The same test run the other way finds paint the
 * model removed, since nothing like it remains nearby. Returns null if nothing changed, because a
 * mask would then leave no suggestion to show at all.
 */
export function changeMask(
  result: Uint8ClampedArray,
  source: Uint8ClampedArray,
  width: number,
  height: number,
): Uint8Array | null {
  const count = width * height;
  const excess = new Uint8Array(count);
  const channel = new Uint8Array(count);
  const compare = (
    from: Uint8ClampedArray,
    against: Uint8ClampedArray,
    offset: number,
    target: Uint8Array,
  ) => {
    for (let index = 0; index < count; index += 1) {
      channel[index] = against[index * 4 + offset] as number;
    }
    const lowest = spread(channel, width, height, CHANGE_TOLERANCE_RADIUS, false);
    const highest = spread(channel, width, height, CHANGE_TOLERANCE_RADIUS, true);
    for (let index = 0; index < count; index += 1) {
      const value = from[index * 4 + offset] as number;
      const beyond = Math.max(
        (lowest[index] as number) - value,
        value - (highest[index] as number),
      );
      if (beyond > (target[index] as number)) target[index] = beyond;
    }
  };
  for (let offset = 0; offset < 3; offset += 1) compare(result, source, offset, excess);
  const removed = missingColors(source, result, width, height);
  let flagged: Uint8Array = new Uint8Array(count);
  for (let index = 0; index < count; index += 1) {
    const isChanged =
      (excess[index] as number) > CHANGE_THRESHOLD ||
      (removed[index] as number) > REMOVAL_THRESHOLD;
    flagged[index] = isChanged ? 255 : 0;
  }
  // Specks of model noise vanish here, while anything with a real body survives.
  flagged = spread(spread(flagged, width, height, 1, false), width, height, 1, true);
  if (!flagged.includes(255)) return null;
  return soften(
    spread(flagged, width, height, CHANGE_GROWTH, true),
    width,
    height,
    CHANGE_SOFTNESS,
  );
}

/**
 * Marks which original pixels have no counterpart near them in the result, as 255. Brightness and
 * hue are judged apart: a line a model redrew softer keeps its hue and only has to be close in
 * brightness, while a red scrawl painted over must go even with dark lines close by, which are as
 * near to it in plain color distance as anything is.
 */
function missingColors(
  source: Uint8ClampedArray,
  result: Uint8ClampedArray,
  width: number,
  height: number,
): Uint8Array {
  const output = new Uint8Array(width * height);
  const radius = CHANGE_TOLERANCE_RADIUS;
  for (let y = 0; y < height; y += 1) {
    const top = Math.max(0, y - radius);
    const bottom = Math.min(height - 1, y + radius);
    for (let x = 0; x < width; x += 1) {
      const at = (y * width + x) * 4;
      const red = source[at] as number;
      const green = source[at + 1] as number;
      const blue = source[at + 2] as number;
      const redGreen = red - green;
      const greenBlue = green - blue;
      const left = Math.max(0, x - radius);
      const right = Math.min(width - 1, x + radius);
      let found = false;
      search: for (let row = top; row <= bottom; row += 1) {
        for (let column = left; column <= right; column += 1) {
          const other = (row * width + column) * 4;
          const otherRed = result[other] as number;
          const otherGreen = result[other + 1] as number;
          const otherBlue = result[other + 2] as number;
          const color = Math.max(
            Math.abs(otherRed - red),
            Math.abs(otherGreen - green),
            Math.abs(otherBlue - blue),
          );
          const hue = Math.max(
            Math.abs(otherRed - otherGreen - redGreen),
            Math.abs(otherGreen - otherBlue - greenBlue),
          );
          // Most pixels find a match at once, which is what makes a search this wide affordable.
          if (color <= REMOVAL_THRESHOLD && hue <= HUE_REMOVAL_THRESHOLD) {
            found = true;
            break search;
          }
        }
      }
      if (!found) output[y * width + x] = 255;
    }
  }
  return output;
}

/** The captured artwork under the edit area. */
export function editPixels(
  context: Uint8ClampedArray,
  mapping: CropMapping,
): Uint8ClampedArray<ArrayBuffer> {
  const { edit, context: area } = mapping;
  const output = new Uint8ClampedArray(edit.width * edit.height * 4);
  for (let y = 0; y < edit.height; y += 1) {
    const start = ((y + edit.y - area.y) * area.width + edit.x - area.x) * 4;
    output.set(context.subarray(start, start + edit.width * 4), y * edit.width * 4);
  }
  return output;
}

/**
 * Models tend to shift a whole image slightly, which shows as a faint tinted patch on bare paper.
 * Comparing the border of the edit area, where the painting should be unchanged, measures that shift
 * so it can be removed. A large difference means the model repainted the border on purpose, and the
 * image is left alone.
 */
export function removeTint(
  pixels: Uint8ClampedArray,
  source: Uint8ClampedArray,
  width: number,
  height: number,
): void {
  const band = Math.max(1, Math.min(TINT_BAND, Math.floor(Math.min(width, height) / 4)));
  const result = [0, 0, 0];
  const original = [0, 0, 0];
  let count = 0;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (x >= band && x < width - band && y >= band && y < height - band) continue;
      const at = (y * width + x) * 4;
      for (let channel = 0; channel < 3; channel += 1) {
        (result[channel] as number) += pixels[at + channel] as number;
        (original[channel] as number) += source[at + channel] as number;
      }
      count += 1;
    }
  }
  const scale = [1, 1, 1];
  for (let channel = 0; channel < 3; channel += 1) {
    const from = (result[channel] as number) / count;
    const to = (original[channel] as number) / count;
    if (Math.abs(from - to) > MAXIMUM_TINT || from < 1) return;
    scale[channel] = to / from;
  }
  for (let at = 0; at < pixels.length; at += 4) {
    pixels[at] = (pixels[at] as number) * (scale[0] as number);
    pixels[at + 1] = (pixels[at + 1] as number) * (scale[1] as number);
    pixels[at + 2] = (pixels[at + 2] as number) * (scale[2] as number);
  }
}

/**
 * Copies the edit area out of the square. Resizing blends paper into pixels beside the padding, and
 * a model may draw there too, so on a padded side the area reads from just inside the artwork.
 */
function cropWithoutPadding(
  square: Uint8ClampedArray,
  mapping: CropMapping,
): Uint8ClampedArray<ArrayBuffer> {
  const { edit, context, side, padLeft, padTop } = mapping;
  const bleed = 2 + Math.ceil(side / mapping.modelSize);
  const minimumX = padLeft > 0 ? padLeft + bleed : 0;
  const maximumX = padLeft > 0 ? padLeft + context.width - 1 - bleed : side - 1;
  const minimumY = padTop > 0 ? padTop + bleed : 0;
  const maximumY = padTop > 0 ? padTop + context.height - 1 - bleed : side - 1;
  const output = new Uint8ClampedArray(edit.width * edit.height * 4);
  for (let y = 0; y < edit.height; y += 1) {
    const sourceY = Math.min(maximumY, Math.max(minimumY, y + edit.y - context.y + padTop));
    for (let x = 0; x < edit.width; x += 1) {
      const sourceX = Math.min(maximumX, Math.max(minimumX, x + edit.x - context.x + padLeft));
      const from = (sourceY * side + sourceX) * 4;
      const to = (y * edit.width + x) * 4;
      output[to] = square[from] as number;
      output[to + 1] = square[from + 1] as number;
      output[to + 2] = square[from + 2] as number;
    }
  }
  return output;
}

/** Fades the result into the painting, except along canvas edges, where there is no seam to hide. */
export function featherMask(
  edit: Rect,
  documentWidth: number,
  documentHeight: number,
): Float32Array {
  const feather = Math.min(MAXIMUM_FEATHER, Math.floor(Math.min(edit.width, edit.height) / 4));
  const mask = new Float32Array(edit.width * edit.height);
  const openLeft = edit.x > 0;
  const openTop = edit.y > 0;
  const openRight = edit.x + edit.width < documentWidth;
  const openBottom = edit.y + edit.height < documentHeight;
  for (let y = 0; y < edit.height; y += 1) {
    const fromTop = openTop ? y + 0.5 : Number.POSITIVE_INFINITY;
    const fromBottom = openBottom ? edit.height - y - 0.5 : Number.POSITIVE_INFINITY;
    for (let x = 0; x < edit.width; x += 1) {
      const fromLeft = openLeft ? x + 0.5 : Number.POSITIVE_INFINITY;
      const fromRight = openRight ? edit.width - x - 0.5 : Number.POSITIVE_INFINITY;
      const distance = Math.min(fromTop, fromBottom, fromLeft, fromRight);
      const t = feather <= 0 ? 1 : Math.min(1, distance / feather);
      mask[y * edit.width + x] = t * t * (3 - 2 * t);
    }
  }
  return mask;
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

function firstDifference(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (a.length !== b.length) return Math.min(a.length, b.length);
  for (let index = 0; index < a.length; index += 1) if (a[index] !== b[index]) return index;
  return -1;
}

type Picture = Uint8ClampedArray<ArrayBuffer>;

function sheet(width: number, height: number, paper: Rgb): Picture {
  const pixels = new Uint8ClampedArray(width * height * 4);
  for (let at = 0; at < pixels.length; at += 4) {
    pixels[at] = paper[0];
    pixels[at + 1] = paper[1];
    pixels[at + 2] = paper[2];
    pixels[at + 3] = 255;
  }
  return pixels;
}

function disc(
  pixels: Picture,
  width: number,
  height: number,
  centerX: number,
  centerY: number,
  radius: number,
  color: Rgb,
): void {
  for (
    let y = Math.max(0, Math.floor(centerY - radius));
    y < Math.min(height, centerY + radius + 1);
    y += 1
  ) {
    for (
      let x = Math.max(0, Math.floor(centerX - radius));
      x < Math.min(width, centerX + radius + 1);
      x += 1
    ) {
      const cover = Math.max(0, Math.min(1, radius + 0.5 - Math.hypot(x - centerX, y - centerY)));
      if (cover === 0) continue;
      const at = (y * width + x) * 4;
      for (let channel = 0; channel < 3; channel += 1) {
        const before = pixels[at + channel] as number;
        pixels[at + channel] = before + ((color[channel] as number) - before) * cover;
      }
    }
  }
}

function line(
  pixels: Picture,
  width: number,
  height: number,
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
  thickness: number,
  color: Rgb,
): void {
  const steps = Math.ceil(Math.hypot(toX - fromX, toY - fromY));
  for (let step = 0; step <= steps; step += 1) {
    const t = steps === 0 ? 0 : step / steps;
    disc(
      pixels,
      width,
      height,
      fromX + (toX - fromX) * t,
      fromY + (toY - fromY) * t,
      thickness,
      color,
    );
  }
}

type Subject = "lines" | "painting" | "noise" | "blank";

/** A picture of one kind: thin outlines, filled shapes with outlines, plain noise, or bare paper. */
function picture(
  next: () => number,
  width: number,
  height: number,
  subject: Subject,
  paper: Rgb,
): Picture {
  const pixels = sheet(width, height, paper);
  if (subject === "noise") {
    for (let at = 0; at < pixels.length; at += 4) {
      pixels[at] = next() * 255;
      pixels[at + 1] = next() * 255;
      pixels[at + 2] = next() * 255;
    }
    return pixels;
  }
  if (subject === "blank") return pixels;
  const color = (): Rgb => [next() * 255, next() * 255, next() * 255];
  const span = Math.max(width, height);
  if (subject === "painting") {
    for (let shape = 0; shape < 5; shape += 1) {
      disc(
        pixels,
        width,
        height,
        next() * width,
        next() * height,
        span * (0.05 + next() * 0.2),
        color(),
      );
    }
    // White cloth on white paper, which only a model's own transparency can tell apart.
    disc(pixels, width, height, width * 0.5, height * 0.5, span * 0.12, paper);
  }
  for (let stroke = 0; stroke < 7; stroke += 1) {
    line(
      pixels,
      width,
      height,
      next() * width,
      next() * height,
      next() * width,
      next() * height,
      0.6 + next() * 1.6,
      subject === "lines" ? [20, 20, 30] : color(),
    );
  }
  return pixels;
}

/** What a model does to a picture it was only asked to continue: drift, a new mark, a removal. */
function redraw(
  next: () => number,
  source: Picture,
  width: number,
  height: number,
  paper: Rgb,
  change: "drift" | "mark" | "erase" | "all" | "none",
): Picture {
  const pixels = source.slice();
  if (change === "none") return pixels;
  for (let at = 0; at < pixels.length; at += 4) {
    for (let channel = 0; channel < 3; channel += 1) {
      pixels[at + channel] = (pixels[at + channel] as number) + (next() - 0.4) * 9;
    }
  }
  if (change === "mark" || change === "all") {
    line(
      pixels,
      width,
      height,
      width * 0.1,
      height * 0.4,
      width * 0.9,
      height * 0.55,
      3 + next() * 9,
      [20, 30, 40],
    );
    disc(pixels, width, height, width * 0.02, height * 0.98, 5, [200, 30, 30]);
  }
  if (change === "erase" || change === "all") {
    disc(pixels, width, height, width * 0.7, height * 0.3, Math.max(width, height) * 0.15, paper);
  }
  if (change === "all") {
    for (let at = 0; at < pixels.length; at += 4) pixels[at] = 255 - (pixels[at] as number);
  }
  return pixels;
}

const PAPERS: readonly Rgb[] = [
  [255, 255, 255],
  [240, 228, 205],
  [30, 34, 40],
];

const SIZES = [
  [1, 1],
  [1, 9],
  [9, 1],
  [4, 4],
  [7, 5],
  [64, 64],
  [100, 37],
  [37, 100],
  [256, 256],
  [301, 200],
] as const;

describe("resizing matches the engine it replaced", () => {
  it("resizes any image to any size", () => {
    const next = random(1);
    for (const [sourceWidth, sourceHeight] of SIZES) {
      const source = picture(next, sourceWidth, sourceHeight, "noise", [255, 255, 255]);
      // Alpha is carried through untouched when nothing is resized, so it should not all be 255.
      for (let at = 3; at < source.length; at += 4) source[at] = next() * 255;
      for (const [width, height] of SIZES) {
        const got = fast.resizeRgba(source, sourceWidth, sourceHeight, width, height);
        const wanted = resizeRgba(source, sourceWidth, sourceHeight, width, height);
        const at = firstDifference(got, wanted);
        if (at !== -1) {
          throw new Error(
            `${sourceWidth}×${sourceHeight} to ${width}×${height} differs at ${at}: ${got[at]} for ${wanted[at]}.`,
          );
        }
      }
    }
  });

  it("resizes at the sizes placing a result uses", () => {
    const next = random(2);
    for (const [from, to] of [
      [1024, 1038],
      [1038, 1024],
      [512, 1024],
      [1536, 1100],
      [700, 257],
    ] as const) {
      const height = 40;
      const source = picture(next, from, height, "noise", [255, 255, 255]);
      const got = fast.resizeRgba(source, from, height, to, 37);
      const wanted = resizeRgba(source, from, height, to, 37);
      expect(firstDifference(got, wanted)).toBe(-1);
    }
  });

  it("makes any part of a resized image exactly as the whole would hold it", () => {
    const next = random(3);
    for (const [sourceWidth, sourceHeight, width, height] of [
      [64, 64, 100, 37],
      [100, 37, 64, 64],
      [301, 200, 256, 256],
      [37, 100, 301, 200],
      [64, 64, 64, 64],
    ] as const) {
      const source = picture(next, sourceWidth, sourceHeight, "noise", [255, 255, 255]);
      const whole = resizeRgba(source, sourceWidth, sourceHeight, width, height);
      for (let round = 0; round < 12; round += 1) {
        const x = Math.floor(next() * width);
        const y = Math.floor(next() * height);
        const area = {
          x,
          y,
          width: 1 + Math.floor(next() * (width - x)),
          height: 1 + Math.floor(next() * (height - y)),
        };
        const part = fast.resizeRgbaArea(source, sourceWidth, sourceHeight, width, height, area, 7);
        for (let row = 0; row < area.height; row += 1) {
          for (let column = 0; column < area.width; column += 1) {
            const from = ((area.y + row) * width + area.x + column) * 4;
            const to = (row * area.width + column) * 4;
            expect([part[to], part[to + 1], part[to + 2], part[to + 3]]).toEqual([
              whole[from],
              whole[from + 1],
              whole[from + 2],
              7,
            ]);
          }
        }
      }
    }
  });

  it("finds the same ink in every color on every paper", () => {
    for (const paper of [...PAPERS, [0, 0, 0], [5, 250, 128], [6, 249, 251]] as Rgb[]) {
      const [reds, greens, blues] = paper.map((base) => fast.inkTable(base)) as [
        Float64Array,
        Float64Array,
        Float64Array,
      ];
      for (let red = 0; red < 256; red += 5) {
        for (let green = 0; green < 256; green += 3) {
          for (let blue = 0; blue < 256; blue += 7) {
            const wanted = inkAlpha(red, green, blue, paper);
            const looked = Math.max(
              reds[red] as number,
              greens[green] as number,
              blues[blue] as number,
            );
            if (fast.inkAlpha(red, green, blue, paper) !== wanted || looked !== wanted) {
              throw new Error(`${red}, ${green}, ${blue} on ${paper.join(", ")} holds other ink.`);
            }
          }
        }
      }
    }
    expect(fast.inkAlpha(10, 200, 250)).toBe(inkAlpha(10, 200, 250));
  });
});

describe("telling subject from paper matches the code it replaced", () => {
  it("builds the same matte for outlines, paintings, noise, and bare paper", () => {
    const next = random(4);
    for (const [width, height] of SIZES) {
      for (const subject of ["lines", "painting", "noise", "blank"] as const) {
        for (const paper of PAPERS) {
          const pixels = picture(next, width, height, subject, paper);
          const got = fastMatte.buildMatte(pixels, width, height, paper);
          const wanted = buildMatte(pixels, width, height, paper);
          expect(got.lineArt).toBe(wanted.lineArt);
          expect(firstDifference(got.inside, wanted.inside)).toBe(-1);
        }
      }
    }
  });

  it("builds the same matte at a working size", () => {
    const next = random(5);
    for (const scale of [0.4, 0.97, 1, 1.5]) {
      for (const subject of ["lines", "painting"] as const) {
        const pixels = picture(next, 301, 200, subject, [255, 255, 255]);
        const got = fastMatte.matteAtScale(pixels, 301, 200, scale);
        const wanted = matteAtScale(pixels, 301, 200, scale);
        expect([got.width, got.height, got.matte.lineArt]).toEqual([
          wanted.width,
          wanted.height,
          wanted.matte.lineArt,
        ]);
        expect(firstDifference(got.matte.inside, wanted.matte.inside)).toBe(-1);
      }
    }
  });
});

describe("placing a result matches the code it replaced", () => {
  it("builds the same image to send, padded or not, on any paper", () => {
    const next = random(6);
    for (const [documentWidth, documentHeight] of [
      [2048, 2048],
      [300, 200],
      [900, 400],
      [512, 512],
      [1024, 1500],
    ] as const) {
      for (const mapping of [
        fast.planCrop({ x: 40, y: 30, width: 120, height: 80 }, documentWidth, documentHeight),
        fast.planViewCrop(
          { x: 0, y: 0, width: documentWidth, height: documentHeight },
          documentWidth,
          documentHeight,
        ),
      ]) {
        const { width, height } = mapping.context;
        const context = picture(next, width, height, "noise", [255, 255, 255]);
        for (let at = 3; at < context.length; at += 4) context[at] = next() * 255;
        for (const paper of [undefined, ...PAPERS.slice(1)]) {
          const got = fast.buildModelImage(context, mapping, paper);
          const wanted = buildModelImage(context, mapping, paper);
          expect(firstDifference(got, wanted)).toBe(-1);
        }
      }
    }
  });

  it("takes the same tint out, and leaves a repainted border alone", () => {
    const next = random(7);
    for (const [width, height] of SIZES) {
      for (const shift of [0, 3, -6, 11, 40]) {
        const source = picture(next, width, height, "painting", [255, 255, 255]);
        const got = source.slice();
        for (let at = 0; at < got.length; at += 4) {
          got[at] = (got[at] as number) + shift + next() * 2;
          got[at + 1] = (got[at + 1] as number) - shift / 2;
          got[at + 2] = (got[at + 2] as number) + next() * 3;
        }
        const wanted = got.slice();
        fast.removeTint(got, source, width, height);
        removeTint(wanted, source, width, height);
        expect(firstDifference(got, wanted)).toBe(-1);
      }
    }
  });

  it("finds the same changes: none, drift, new marks, removals, and everything at once", () => {
    const next = random(8);
    for (const [width, height] of SIZES) {
      for (const subject of ["lines", "painting", "noise"] as const) {
        const source = picture(next, width, height, subject, [255, 255, 255]);
        for (const change of ["none", "drift", "mark", "erase", "all"] as const) {
          const result = redraw(next, source, width, height, [255, 255, 255], change);
          const got = fast.changeMask(result, source, width, height);
          const wanted = changeMask(result, source, width, height);
          expect(got === null).toBe(wanted === null);
          if (got !== null && wanted !== null) {
            const at = firstDifference(got, wanted);
            if (at !== -1) {
              throw new Error(`${width}×${height} ${subject} ${change} differs at ${at}.`);
            }
          }
        }
      }
    }
  });

  it("finds the same changes in images only a few pixels across", () => {
    // Small enough that every window hangs over an edge, where the old code had its own ways.
    const next = random(9);
    for (let round = 0; round < 4000; round += 1) {
      const width = 1 + Math.floor(next() * 9);
      const height = 1 + Math.floor(next() * 9);
      const source = new Uint8ClampedArray(width * height * 4);
      const result = new Uint8ClampedArray(width * height * 4);
      for (let at = 0; at < source.length; at += 1) {
        source[at] = next() < 0.5 ? 255 : next() * 255;
        result[at] = next() < 0.6 ? (source[at] as number) : next() * 255;
      }
      const got = fast.changeMask(result, source, width, height);
      const wanted = changeMask(result, source, width, height);
      expect(got === null).toBe(wanted === null);
      if (got !== null && wanted !== null && firstDifference(got, wanted) !== -1) {
        throw new Error(`A ${width}×${height} image differs in round ${round}.`);
      }
    }
  });

  it("finds a change in any corner, with nothing else in the picture", () => {
    for (const [x, y] of [
      [0, 0],
      [199, 0],
      [0, 119],
      [199, 119],
      [100, 60],
      [17, 3],
    ] as const) {
      const source = sheet(200, 120, [255, 255, 255]);
      const result = source.slice();
      disc(result, 200, 120, x, y, 4, [10, 10, 10]);
      const got = fast.changeMask(result, source, 200, 120);
      const wanted = changeMask(result, source, 200, 120);
      expect(got === null).toBe(wanted === null);
      if (got !== null && wanted !== null) expect(firstDifference(got, wanted)).toBe(-1);
    }
  });

  it("feathers the same way at every edge", () => {
    for (const [documentWidth, documentHeight] of [
      [2048, 2048],
      [300, 200],
    ] as const) {
      for (const edit of [
        { x: 0, y: 0, width: 300, height: 200 },
        { x: 10, y: 0, width: 200, height: 200 },
        { x: 0, y: 20, width: 120, height: 90 },
        { x: 50, y: 60, width: 7, height: 3 },
        { x: 50, y: 60, width: 1, height: 1 },
        { x: 100, y: 50, width: 200, height: 150 },
      ]) {
        expect(
          firstDifference(
            fast.featherMask(edit, documentWidth, documentHeight),
            featherMask(edit, documentWidth, documentHeight),
          ),
        ).toBe(-1);
      }
    }
  });

  const documents = [
    { name: "a close crop in a large painting", width: 2048, height: 2048, view: false },
    { name: "a crop in the corner", width: 1400, height: 1300, view: false, corner: true },
    { name: "a whole small painting, padded on both sides", width: 300, height: 200, view: true },
    { name: "a wide painting, padded top and bottom", width: 900, height: 400, view: true },
    { name: "a view larger than the model works in", width: 1300, height: 1250, view: true },
  ];

  for (const [index, document] of documents.entries()) {
    it(`places the same pixels for ${document.name}`, { timeout: 120_000 }, () => {
      const next = random(20 + index);
      const marks = document.corner
        ? { x: document.width - 60, y: document.height - 50, width: 40, height: 30 }
        : { x: 60, y: 40, width: 130, height: 90 };
      const mapping = document.view
        ? fast.planViewCrop(
            { x: 0, y: 0, width: document.width, height: document.height },
            document.width,
            document.height,
          )
        : fast.planCrop(marks, document.width, document.height);
      // The code being checked against is slow, so the larger documents try fewer combinations.
      const large = mapping.side > 700;
      for (const paper of large ? [PAPERS[index % 2] as Rgb] : PAPERS.slice(0, 2)) {
        for (const subject of large ? (["painting"] as const) : (["lines", "painting"] as const)) {
          const context = picture(
            next,
            mapping.context.width,
            mapping.context.height,
            subject,
            paper,
          );
          const source = fast.editPixels(context, mapping);
          expect(firstDifference(source, editPixels(context, mapping))).toBe(-1);
          const sent = buildModelImage(context, mapping, paper);
          for (const change of large ? (["mark"] as const) : (["drift", "mark", "all"] as const)) {
            // A model may answer at another size than it was asked at.
            const size = change === "all" ? 512 : mapping.modelSize;
            const result = redraw(
              next,
              change === "all"
                ? resizeRgba(sent, mapping.modelSize, mapping.modelSize, size, size)
                : sent,
              size,
              size,
              paper,
              change,
            );
            const alpha = new Uint8Array(size * size);
            for (let at = 0; at < alpha.length; at += 1) {
              alpha[at] = Math.abs((result[at * 4] as number) - paper[0]) > 20 ? 255 : next() * 40;
            }
            for (const [from, changesOnly, resultAlpha] of [
              [source, true, null],
              [source, false, null],
              [null, false, null],
              [source, true, alpha],
              [null, false, alpha],
            ] as const) {
              const run = (build: typeof buildProposalPixels) =>
                build(
                  result,
                  size,
                  size,
                  mapping,
                  document.width,
                  document.height,
                  from,
                  changesOnly,
                  resultAlpha,
                  paper,
                );
              const at = firstDifference(run(fast.buildProposalPixels), run(buildProposalPixels));
              if (at !== -1) {
                throw new Error(
                  `${subject} with ${change}, changes only ${changesOnly}, differs at ${at}.`,
                );
              }
            }
          }
        }
      }
    });
  }

  it("decides the same whether paint right beside a change was redrawn", () => {
    // A dark block is added to bare paper, and a thin frame of paint that the model left alone
    // sits one pixel outside the reach of that change. It was not redrawn, so the block must not be
    // taken for a repaint of everything under it.
    const mapping = fast.planCrop({ x: 900, y: 900, width: 40, height: 40 }, 2048, 2048);
    const side = mapping.side;
    expect(mapping.modelSize / side).toBe(2);
    const { edit, context } = mapping;
    const paper: Rgb = [255, 255, 255];
    const offsetX = edit.x - context.x;
    const offsetY = edit.y - context.y;
    const block = { x: 90, y: 100, width: 60, height: 40 };
    const draw = (frame: Rect | null, withBlock: boolean): Picture => {
      const pixels = sheet(side, side, paper);
      const put = (x: number, y: number, color: Rgb) => {
        pixels.set(color, ((offsetY + y) * side + offsetX + x) * 4);
      };
      if (withBlock) {
        for (let y = block.y; y < block.y + block.height; y += 1) {
          for (let x = block.x; x < block.x + block.width; x += 1) put(x, y, [20, 30, 40]);
        }
      }
      if (frame !== null) {
        for (let x = frame.x; x < frame.x + frame.width; x += 1) {
          put(x, frame.y, [120, 120, 120]);
          put(x, frame.y + frame.height - 1, [120, 120, 120]);
        }
        for (let y = frame.y; y < frame.y + frame.height; y += 1) {
          put(frame.x, y, [120, 120, 120]);
          put(frame.x + frame.width - 1, y, [120, 120, 120]);
        }
      }
      return pixels;
    };
    // Where the change reaches, as the old code saw it.
    const mask = changeMask(
      editPixels(draw(null, true), mapping),
      editPixels(draw(null, false), mapping),
      edit.width,
      edit.height,
    ) as Uint8Array;
    let left = edit.width;
    let right = -1;
    let top = edit.height;
    let bottom = -1;
    for (let y = 0; y < edit.height; y += 1) {
      for (let x = 0; x < edit.width; x += 1) {
        if ((mask[y * edit.width + x] as number) <= 127) continue;
        left = Math.min(left, x);
        right = Math.max(right, x);
        top = Math.min(top, y);
        bottom = Math.max(bottom, y);
      }
    }
    const frame = { x: left - 1, y: top - 1, width: right - left + 3, height: bottom - top + 3 };
    const before = draw(frame, false);
    const after = draw(frame, true);
    // The model answers at twice the size, every pixel doubled, which shrinks back exactly.
    const result = new Uint8ClampedArray(side * 2 * side * 2 * 4);
    for (let y = 0; y < side * 2; y += 1) {
      for (let x = 0; x < side * 2; x += 1) {
        const from = ((y >> 1) * side + (x >> 1)) * 4;
        result.set(after.subarray(from, from + 4), (y * side * 2 + x) * 4);
      }
    }
    const source = editPixels(before, mapping);
    const run = (build: typeof buildProposalPixels) =>
      build(result, side * 2, side * 2, mapping, 2048, 2048, source, true, null, paper);
    expect(firstDifference(run(fast.buildProposalPixels), run(buildProposalPixels))).toBe(-1);
  });

  it("refuses the same results", () => {
    const mapping = fast.planCrop({ x: 60, y: 40, width: 130, height: 90 }, 2048, 2048);
    const result = new Uint8ClampedArray(100 * 100 * 4);
    expect(() => fast.buildProposalPixels(result, 100, 100, mapping, 2048, 2048)).toThrow(
      fast.IncompatibleResultError,
    );
    const outside = { ...mapping, edit: { ...mapping.edit, x: mapping.context.x - 5 } };
    const square = new Uint8ClampedArray(1024 * 1024 * 4);
    expect(() => fast.buildProposalPixels(square, 1024, 1024, outside, 2048, 2048)).toThrow(
      fast.IncompatibleResultError,
    );
  });
});
