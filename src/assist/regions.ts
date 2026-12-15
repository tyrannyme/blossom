import { inkTable, resizeRgba, resizeRgbaArea } from "../engine/image";
import type { Rgb } from "../engine/brush";
import type { Rect } from "../engine/geometry";
import { intersectRect } from "../engine/geometry";
import { matteAtScale } from "./matte";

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
  const { side, modelSize, padLeft, padTop } = mapping;
  const { width, height } = mapping.context;
  if (
    width === side &&
    height === side &&
    padLeft === 0 &&
    padTop === 0 &&
    side !== modelSize &&
    context.length === side * side * 4
  ) {
    // The artwork fills the square, so it is the square. A resize reads only its colors.
    return resizeRgba(context, side, side, modelSize, modelSize);
  }
  const square = new Uint8ClampedArray(side * side * 4).fill(255);
  if (paper !== WHITE) {
    const pixel = new Uint8ClampedArray(4).fill(255);
    pixel.set(paper);
    new Int32Array(square.buffer).fill(new Int32Array(pixel.buffer)[0] as number);
  }
  for (let y = 0; y < height; y += 1) {
    const start = y * width * 4;
    square.set(context.subarray(start, start + width * 4), ((y + padTop) * side + padLeft) * 4);
  }
  return resizeRgba(square, side, side, modelSize, modelSize);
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

/*
 * Much of what follows is split into small functions that each handle one row and are called once
 * per row. A browser only compiles a function properly once it has been called many times, and
 * placing a result is a single call from outside, so one function looping over the whole image
 * would run half compiled.
 */

/**
 * Settles one row of a result into premultiplied pixels, in place. `fades` is the feather along
 * the row and `fade` the feather of the row itself, and the nearer edge decides.
 */
function settleRow(
  pixels: Uint8ClampedArray,
  first: number,
  count: number,
  fades: Float32Array,
  nearSide: Float32Array,
  fade: number,
  nearEnd: number,
  changes: Uint8Array | null,
  source: Uint8ClampedArray | null,
  selfContained: boolean,
  modelAlpha: Uint8Array | null,
  inside: Uint8Array,
  nearPaint: Uint8Array | null,
  paper: Rgb,
  inkRed: Float64Array,
  inkGreen: Float64Array,
  inkBlue: Float64Array,
): void {
  const paperRed = paper[0];
  const paperGreen = paper[1];
  const paperBlue = paper[2];
  for (let x = 0; x < count; x += 1) {
    const index = first + x;
    const at = index * 4;
    const red = pixels[at] as number;
    const green = pixels[at + 1] as number;
    const blue = pixels[at + 2] as number;
    const faded = (nearSide[x] as number) < nearEnd ? (fades[x] as number) : fade;
    const changed = changes === null ? 1 : (changes[index] as number) / 255;
    const onPaint =
      !selfContained &&
      source !== null &&
      (Math.abs((source[at] as number) - paperRed) > BARE_SOURCE_DISTANCE ||
        Math.abs((source[at + 1] as number) - paperGreen) > BARE_SOURCE_DISTANCE ||
        Math.abs((source[at + 2] as number) - paperBlue) > BARE_SOURCE_DISTANCE);

    // Over existing paint a result has to cover it, or removing something could never show.
    if (onPaint) {
      const alpha = faded * changed;
      pixels[at] = red * alpha;
      pixels[at + 1] = green * alpha;
      pixels[at + 2] = blue * alpha;
      pixels[at + 3] = 255 * alpha;
      continue;
    }
    // Elsewhere only the subject lands, and ink keeps its soft edges without a fringe of paper.
    // A model's own edge is better than any guess, and it knows white cloth from white paper.
    const ink =
      modelAlpha !== null
        ? (modelAlpha[index] as number) / 255
        : Math.max(inkRed[red] as number, inkGreen[green] as number, inkBlue[blue] as number);
    const body = modelAlpha === null ? (inside[index] as number) / 255 : 0;
    const modelSubject = modelAlpha === null ? 0 : ink;
    const bare = (1 - ink) * (1 - body);
    // A small edit keeps only its changes beside the artist's marks, so a soft redraw cannot blur
    // them. Away from any paint the subject stands, or a new white dress would be see-through.
    const clear = nearPaint === null ? 1 : 1 - (nearPaint[index] as number) / 255;
    const keep =
      faded * (selfContained ? 1 : Math.max(changed, body * clear, modelSubject * clear));
    pixels[at] = Math.max(0, red - bare * paperRed) * keep;
    pixels[at + 1] = Math.max(0, green - bare * paperGreen) * keep;
    pixels[at + 2] = Math.max(0, blue - bare * paperBlue) * keep;
    pixels[at + 3] = (ink + (1 - ink) * body) * 255 * keep;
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
  const { edit, context } = mapping;
  const area = intersectRect(edit, context);
  if (area === null || area.width !== edit.width || area.height !== edit.height) {
    throw new IncompatibleResultError("The edit area is outside the captured context.");
  }
  const pixels = cropResult(result, resultWidth, resultHeight, mapping);
  const scale = mapping.modelSize / mapping.side;
  let changes: Uint8Array | null = null;
  let redrawn = false;
  let nearPaint: Uint8Array | null = null;
  // The result at the size the model worked in, which both the changes and the matte are read at.
  let shrunk: Uint8ClampedArray | null = null;
  if (source !== null) {
    removeTint(pixels, source, edit.width, edit.height);
    if (changesOnly) {
      if (scale < 1) {
        shrunk = resizeRgba(
          pixels,
          edit.width,
          edit.height,
          Math.max(1, Math.round(edit.width * scale)),
          Math.max(1, Math.round(edit.height * scale)),
        );
      }
      ({
        mask: changes,
        redrawn,
        nearPaint,
      } = changesAtModelScale(pixels, source, edit, mapping, paper, shrunk));
    }
  }
  const scaled = matteAtScale(pixels, edit.width, edit.height, scale, paper, shrunk);
  // Line art has no inside at all, so there is nothing to enlarge.
  const inside = scaled.matte.lineArt
    ? new Uint8Array(edit.width * edit.height)
    : enlargeMask(scaled.matte.inside, scaled.width, scaled.height, edit.width, edit.height);
  const modelAlpha =
    resultAlpha === null || scaled.matte.lineArt
      ? null
      : alphaForEdit(resultAlpha, resultWidth, resultHeight, mapping);
  const selfContained = scaled.matte.lineArt || (changes !== null && redrawn);
  const feather = feathering(edit, documentWidth, documentHeight);
  const inkRed = inkTable(paper[0]);
  const inkGreen = inkTable(paper[1]);
  const inkBlue = inkTable(paper[2]);
  for (let y = 0; y < edit.height; y += 1) {
    settleRow(
      pixels,
      y * edit.width,
      edit.width,
      feather.across,
      feather.nearSide,
      feather.down[y] as number,
      feather.nearEnd[y] as number,
      changes,
      source,
      selfContained,
      modelAlpha,
      inside,
      nearPaint,
      paper,
      inkRed,
      inkGreen,
      inkBlue,
    );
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

/** Where existing paint is, as 255, and how much of it there is. */
function paintMask(
  source: Uint8ClampedArray,
  width: number,
  height: number,
  paper: Rgb,
): { readonly paint: Uint8Array; readonly painted: number } {
  const paint = new Uint8Array(width * height);
  let painted = 0;
  for (let index = 0; index < paint.length; index += 1) {
    if (!awayFromPaper(source, index * 4, paper)) continue;
    paint[index] = 255;
    painted += 1;
  }
  return { paint, painted };
}

/** The smallest rectangle holding every value that is not zero, or null if there are none. */
function boundsOf(values: Uint8Array, width: number, height: number): Rect | null {
  let top = 0;
  while (top < height && rowIsClear(values, top * width, width)) top += 1;
  if (top === height) return null;
  let bottom = height - 1;
  while (rowIsClear(values, bottom * width, width)) bottom -= 1;
  let left = width;
  let right = -1;
  for (let y = top; y <= bottom; y += 1) {
    const row = y * width;
    let x = 0;
    while (x < left && values[row + x] === 0) x += 1;
    left = x;
    x = width - 1;
    while (x > right && values[row + x] === 0) x -= 1;
    right = x;
  }
  return { x: left, y: top, width: right - left + 1, height: bottom - top + 1 };
}

function rowIsClear(values: Uint8Array, start: number, width: number): boolean {
  for (let at = start; at < start + width; at += 1) if (values[at] !== 0) return false;
  return true;
}

/** `area` grown by `margin` on every side, as far as the image goes. */
function grownWithin(area: Rect, margin: number, width: number, height: number): Rect {
  const x = Math.max(0, area.x - margin);
  const y = Math.max(0, area.y - margin);
  return {
    x,
    y,
    width: Math.min(width, area.x + area.width + margin) - x,
    height: Math.min(height, area.y + area.height + margin) - y,
  };
}

function cut(values: Uint8Array, width: number, area: Rect): Uint8Array {
  const output = new Uint8Array(area.width * area.height);
  for (let y = 0; y < area.height; y += 1) {
    const start = (area.y + y) * width + area.x;
    output.set(values.subarray(start, start + area.width), y * area.width);
  }
  return output;
}

/**
 * Whether a result redrew most of the paint under it, which makes it stand alone. It must not lean
 * on the sketch beneath, or hiding that sketch would leave holes wherever the two lines agreed. A
 * line with new paint on both sides counts as redrawn, and a stroke beside a new mark does not.
 */
function redrawsPaint(
  changes: Uint8Array,
  paint: Uint8Array,
  painted: number,
  width: number,
  height: number,
): boolean {
  if (painted === 0) return false;
  const changed = new Uint8Array(changes.length);
  for (let index = 0; index < changed.length; index += 1) {
    if ((changes[index] as number) > 127) changed[index] = 255;
  }
  const bounds = boundsOf(changed, width, height);
  if (bounds === null) return false;
  // Bridging grows the changes by its reach and shrinks them back, so nothing farther than that
  // from a change can end up covered. One pixel more keeps a rim of nothing round the piece, which
  // is what the rest of the image would have shown the shrinking.
  const area = grownWithin(bounds, LINE_BRIDGE + 1, width, height);
  const closed = spread(
    spread(cut(changed, width, area), area.width, area.height, LINE_BRIDGE, true),
    area.width,
    area.height,
    LINE_BRIDGE,
    false,
  );
  let covered = 0;
  for (let y = 0; y < area.height; y += 1) {
    const row = (area.y + y) * width + area.x;
    for (let x = 0; x < area.width; x += 1) {
      if (closed[y * area.width + x] !== 0 && paint[row + x] !== 0) covered += 1;
    }
  }
  return covered / painted >= REPAINT_SHARE;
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
  const cropped = cropResult(carrier, width, height, mapping);
  const output = new Uint8Array(mapping.edit.width * mapping.edit.height);
  for (let index = 0; index < output.length; index += 1) {
    output[index] = cropped[index * 4] as number;
  }
  return output;
}

/**
 * A model drifts by a few of its own pixels, so changes are judged at the size it worked in. On a
 * crop larger than that, comparing every document pixel would count ordinary drift as new paint.
 * `shrunk` is `pixels` at that size, when it is smaller.
 */
function changesAtModelScale(
  pixels: Uint8ClampedArray,
  source: Uint8ClampedArray,
  edit: Rect,
  mapping: CropMapping,
  paper: Rgb,
  shrunk: Uint8ClampedArray | null,
): {
  readonly mask: Uint8Array | null;
  readonly redrawn: boolean;
  readonly nearPaint: Uint8Array;
} {
  const scale = mapping.modelSize / mapping.side;
  if (scale >= 1) {
    const mask = changeMask(pixels, source, edit.width, edit.height);
    const { paint, painted } = paintMask(source, edit.width, edit.height, paper);
    return {
      mask,
      redrawn: mask !== null && redrawsPaint(mask, paint, painted, edit.width, edit.height),
      // Only near existing paint can a soft redraw smear the artist's marks.
      nearPaint: spread(paint, edit.width, edit.height, PAINT_NEIGHBORHOOD, true),
    };
  }
  const width = Math.max(1, Math.round(edit.width * scale));
  const height = Math.max(1, Math.round(edit.height * scale));
  const smallSource = resizeRgba(source, edit.width, edit.height, width, height);
  const small = changeMask(
    shrunk ?? resizeRgba(pixels, edit.width, edit.height, width, height),
    smallSource,
    width,
    height,
  );
  const { paint, painted } = paintMask(smallSource, width, height, paper);
  const nearPaint = enlargeMask(
    spread(paint, width, height, PAINT_NEIGHBORHOOD, true),
    width,
    height,
    edit.width,
    edit.height,
  );
  return small === null
    ? { mask: null, redrawn: false, nearPaint }
    : {
        mask: enlargeMask(small, width, height, edit.width, edit.height),
        redrawn: redrawsPaint(small, paint, painted, width, height),
        nearPaint,
      };
}

/** One row of a mask made larger, blending the four values nearest each new pixel. */
function enlargeRow(
  mask: Uint8Array,
  top: number,
  bottom: number,
  down: number,
  lefts: Int32Array,
  rights: Int32Array,
  acrosses: Float64Array,
  output: Uint8Array,
  to: number,
  count: number,
): void {
  for (let x = 0; x < count; x += 1) {
    const left = lefts[x] as number;
    const right = rights[x] as number;
    const across = acrosses[x] as number;
    const upper =
      (mask[top + left] as number) * (1 - across) + (mask[top + right] as number) * across;
    const lower =
      (mask[bottom + left] as number) * (1 - across) + (mask[bottom + right] as number) * across;
    output[to + x] = upper * (1 - down) + lower * down;
  }
}

function enlargeMask(
  mask: Uint8Array,
  width: number,
  height: number,
  targetWidth: number,
  targetHeight: number,
): Uint8Array {
  const output = new Uint8Array(targetWidth * targetHeight);
  // Every row blends the same columns by the same amounts, so those are worked out once.
  const lefts = new Int32Array(targetWidth);
  const rights = new Int32Array(targetWidth);
  const acrosses = new Float64Array(targetWidth);
  for (let x = 0; x < targetWidth; x += 1) {
    const fromX = Math.max(0, ((x + 0.5) * width) / targetWidth - 0.5);
    const left = Math.floor(fromX);
    lefts[x] = left;
    rights[x] = Math.min(width - 1, left + 1);
    acrosses[x] = fromX - left;
  }
  for (let y = 0; y < targetHeight; y += 1) {
    const fromY = Math.max(0, ((y + 0.5) * height) / targetHeight - 0.5);
    const top = Math.floor(fromY);
    const bottom = Math.min(height - 1, top + 1);
    enlargeRow(
      mask,
      top * width,
      bottom * width,
      fromY - top,
      lefts,
      rights,
      acrosses,
      output,
      y * targetWidth,
      targetWidth,
    );
  }
  return output;
}

/**
 * The highest of each run of `window` values along a line, written `step` apart from `to`. The
 * line is `line[0..count)` and already carries `window - 1` values of padding beyond what is wanted,
 * so every run is whole.
 *
 * The line is cut into blocks as long as the window. `ahead` holds the highest from each value to
 * the end of its block and `behind` the highest from the start of its block to each value. Any run
 * is the end of one block and the start of the next, so two lookups give its highest however long
 * the window is.
 */
function highestRuns(
  line: Uint8Array,
  count: number,
  window: number,
  ahead: Uint8Array,
  behind: Uint8Array,
  output: Uint8Array,
  to: number,
  step: number,
): void {
  for (let start = 0; start < count; start += window) {
    const end = Math.min(count, start + window);
    let highest = 0;
    for (let at = start; at < end; at += 1) {
      const value = line[at] as number;
      if (value > highest) highest = value;
      behind[at] = highest;
    }
    highest = 0;
    for (let at = end - 1; at >= start; at -= 1) {
      const value = line[at] as number;
      if (value > highest) highest = value;
      ahead[at] = highest;
    }
  }
  const runs = count - window + 1;
  for (let at = 0; at < runs; at += 1) {
    const a = ahead[at] as number;
    const b = behind[at + window - 1] as number;
    output[to + at * step] = a > b ? a : b;
  }
}

/**
 * Replaces each value with the lowest or highest within `radius`, on a square neighborhood, which
 * is a run along each row and then along each column. Past an edge there is simply nothing to
 * count. The lowest is found as the highest of everything turned upside down.
 */
function spread(
  values: Uint8Array,
  width: number,
  height: number,
  radius: number,
  high: boolean,
): Uint8Array {
  const output = new Uint8Array(values.length);
  if (radius <= 0 || values.length === 0) {
    output.set(values);
    return output;
  }
  const window = radius * 2 + 1;
  const longest = Math.max(width, height) + radius * 2;
  // The padding is zero, the one value that can never be the highest.
  const line = new Uint8Array(longest);
  const ahead = new Uint8Array(longest);
  const behind = new Uint8Array(longest);
  const flip = high ? 0 : 255;
  const across = new Uint8Array(values.length);
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    for (let x = 0; x < width; x += 1) line[radius + x] = (values[row + x] as number) ^ flip;
    highestRuns(line, width + radius * 2, window, ahead, behind, across, row, 1);
  }
  line.fill(0);
  for (let x = 0; x < width; x += 1) {
    for (let y = 0; y < height; y += 1) line[radius + y] = across[y * width + x] as number;
    highestRuns(line, height + radius * 2, window, ahead, behind, output, x, width);
  }
  if (!high) for (let index = 0; index < output.length; index += 1) output[index] ^= 255;
  return output;
}

/**
 * The box blur as it was first written. Its windows start out reading past the end of a row or of
 * the image when either is no longer than the radius, and what it makes of that is part of what a
 * result looks like, so on images that small it still does the work.
 */
function softenTiny(values: Uint8Array, width: number, height: number, radius: number): Uint8Array {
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

/** A box blur along both axes, which softens the edge of a mask. */
function soften(values: Uint8Array, width: number, height: number, radius: number): Uint8Array {
  if (width <= radius || height <= radius) return softenTiny(values, width, height, radius);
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
  // One running total per column, moved down a row at a time, so memory is read in order.
  const sums = new Int32Array(width);
  for (let y = -radius; y <= radius; y += 1) {
    const row = Math.max(0, y) * width;
    for (let x = 0; x < width; x += 1) sums[x] = (sums[x] as number) + (across[row + x] as number);
  }
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    const arriving = Math.min(height - 1, y + radius + 1) * width;
    const leaving = Math.max(0, y - radius) * width;
    for (let x = 0; x < width; x += 1) {
      const sum = sums[x] as number;
      output[row + x] = sum / size;
      sums[x] = sum + (across[arriving + x] as number) - (across[leaving + x] as number);
    }
  }
  return output;
}

/** Whether every value of one channel near (x, y) lies beyond `limit`, on the side asked for. */
function allBeyond(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  x: number,
  y: number,
  offset: number,
  limit: number,
  above: boolean,
): boolean {
  const radius = CHANGE_TOLERANCE_RADIUS;
  const top = Math.max(0, y - radius);
  const bottom = Math.min(height - 1, y + radius);
  const left = Math.max(0, x - radius);
  const right = Math.min(width - 1, x + radius);
  for (let row = top; row <= bottom; row += 1) {
    const end = (row * width + right) * 4 + offset;
    for (let at = (row * width + left) * 4 + offset; at <= end; at += 4) {
      const value = pixels[at] as number;
      if (above ? value <= limit : value >= limit) return false;
    }
  }
  return true;
}

/**
 * Whether a result's pixel falls outside the range of the original's colors close by, by more than
 * the threshold. The original's own pixel is one of those colors, so a channel within the threshold
 * of it is inside the range without looking any further, which settles nearly every pixel.
 */
function outsideNearby(
  result: Uint8ClampedArray,
  source: Uint8ClampedArray,
  width: number,
  height: number,
  x: number,
  y: number,
): boolean {
  const at = (y * width + x) * 4;
  for (let offset = 0; offset < 3; offset += 1) {
    const value = result[at + offset] as number;
    const original = source[at + offset] as number;
    if (value < original - CHANGE_THRESHOLD) {
      if (allBeyond(source, width, height, x, y, offset, value + CHANGE_THRESHOLD, true)) {
        return true;
      }
    } else if (value > original + CHANGE_THRESHOLD) {
      if (allBeyond(source, width, height, x, y, offset, value - CHANGE_THRESHOLD, false)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Whether an original pixel has no counterpart near it in the result. Brightness and hue are judged
 * apart: a line a model redrew softer keeps its hue and only has to be close in brightness, while a
 * red scrawl painted over must go even with dark lines close by, which are as near to it in plain
 * color distance as anything is.
 */
function missingNearby(
  source: Uint8ClampedArray,
  result: Uint8ClampedArray,
  width: number,
  height: number,
  x: number,
  y: number,
): boolean {
  const at = (y * width + x) * 4;
  const red = source[at] as number;
  const green = source[at + 1] as number;
  const blue = source[at + 2] as number;
  const redGreen = red - green;
  const greenBlue = green - blue;
  // The same place is the likeliest match by far, which is what makes a search this wide cheap.
  if (matches(result, at, red, green, blue, redGreen, greenBlue)) return false;
  const radius = CHANGE_TOLERANCE_RADIUS;
  const top = Math.max(0, y - radius);
  const bottom = Math.min(height - 1, y + radius);
  const left = Math.max(0, x - radius);
  const right = Math.min(width - 1, x + radius);
  for (let row = top; row <= bottom; row += 1) {
    const end = (row * width + right) * 4;
    for (let other = (row * width + left) * 4; other <= end; other += 4) {
      if (matches(result, other, red, green, blue, redGreen, greenBlue)) return false;
    }
  }
  return true;
}

function matches(
  result: Uint8ClampedArray,
  other: number,
  red: number,
  green: number,
  blue: number,
  redGreen: number,
  greenBlue: number,
): boolean {
  const otherRed = result[other] as number;
  const otherGreen = result[other + 1] as number;
  const otherBlue = result[other + 2] as number;
  return (
    Math.abs(otherRed - red) <= REMOVAL_THRESHOLD &&
    Math.abs(otherGreen - green) <= REMOVAL_THRESHOLD &&
    Math.abs(otherBlue - blue) <= REMOVAL_THRESHOLD &&
    Math.abs(otherRed - otherGreen - redGreen) <= HUE_REMOVAL_THRESHOLD &&
    Math.abs(otherGreen - otherBlue - greenBlue) <= HUE_REMOVAL_THRESHOLD
  );
}

/** Marks the pixels of one row that the model changed, as 255, and says whether any were. */
function flagRow(
  result: Uint8ClampedArray,
  source: Uint8ClampedArray,
  width: number,
  height: number,
  y: number,
  flagged: Uint8Array,
): boolean {
  let any = false;
  let at = y * width * 4;
  for (let x = 0; x < width; x += 1, at += 4) {
    // A pixel within the threshold of the original in every channel is both inside the range of
    // the colors nearby and a match for the original, so neither test has anything to find. A model
    // leaves most of an image like that, which settles most of it here.
    if (
      Math.abs((result[at] as number) - (source[at] as number)) <= CHANGE_THRESHOLD &&
      Math.abs((result[at + 1] as number) - (source[at + 1] as number)) <= CHANGE_THRESHOLD &&
      Math.abs((result[at + 2] as number) - (source[at + 2] as number)) <= CHANGE_THRESHOLD
    ) {
      continue;
    }
    if (
      outsideNearby(result, source, width, height, x, y) ||
      missingNearby(source, result, width, height, x, y)
    ) {
      flagged[y * width + x] = 255;
      any = true;
    }
  }
  return any;
}

/** How far a change is carried once found: grown, then softened. Cleaning specks carries nothing. */
const CHANGE_REACH = CHANGE_GROWTH + CHANGE_SOFTNESS;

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
  const flagged = new Uint8Array(width * height);
  let any = false;
  for (let y = 0; y < height; y += 1) {
    if (flagRow(result, source, width, height, y, flagged)) any = true;
  }
  const bounds = any ? boundsOf(flagged, width, height) : null;
  if (bounds === null) return null;
  // Cleaning, growing, and softening only ever reach so far from a change, so the rest of the image
  // is nothing before and nothing after. One pixel more keeps a rim of nothing round the piece
  // being worked on, which is what the rest of the image would have shown it.
  const area = grownWithin(bounds, CHANGE_REACH + 1, width, height);
  // Specks of model noise vanish here, while anything with a real body survives.
  const cleaned = spread(
    spread(cut(flagged, width, area), area.width, area.height, 1, false),
    area.width,
    area.height,
    1,
    true,
  );
  if (!cleaned.includes(255)) return null;
  const softened = soften(
    spread(cleaned, area.width, area.height, CHANGE_GROWTH, true),
    area.width,
    area.height,
    CHANGE_SOFTNESS,
  );
  const output = new Uint8Array(width * height);
  for (let y = 0; y < area.height; y += 1) {
    output.set(
      softened.subarray(y * area.width, (y + 1) * area.width),
      (area.y + y) * width + area.x,
    );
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
  const add = (from: number, to: number) => {
    for (let at = from * 4; at < to * 4; at += 4) {
      for (let channel = 0; channel < 3; channel += 1) {
        (result[channel] as number) += pixels[at + channel] as number;
        (original[channel] as number) += source[at + channel] as number;
      }
    }
    count += to - from;
  };
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    // Only the border is measured: whole rows at the top and bottom, and both ends of the rest.
    if (y < band || y >= height - band || width - band <= band) add(row, row + width);
    else {
      add(row, row + band);
      add(row + width - band, row + width);
    }
  }
  const tables: Uint8ClampedArray[] = [];
  for (let channel = 0; channel < 3; channel += 1) {
    const from = (result[channel] as number) / count;
    const to = (original[channel] as number) / count;
    if (Math.abs(from - to) > MAXIMUM_TINT || from < 1) return;
    // A channel can only hold so many values, so each is scaled once and looked up after.
    const scale = to / from;
    const table = new Uint8ClampedArray(256);
    for (let value = 0; value < 256; value += 1) table[value] = value * scale;
    tables.push(table);
  }
  const [reds, greens, blues] = tables as [Uint8ClampedArray, Uint8ClampedArray, Uint8ClampedArray];
  for (let at = 0; at < pixels.length; at += 4) {
    pixels[at] = reds[pixels[at] as number] as number;
    pixels[at + 1] = greens[pixels[at + 1] as number] as number;
    pixels[at + 2] = blues[pixels[at + 2] as number] as number;
  }
}

/**
 * Resizes a model's image back to the square it was captured as and copies the edit area out of it,
 * colors only. Resizing blends paper into pixels beside the padding, and a model may draw there
 * too, so on a padded side the area reads from just inside the artwork. Only the part of the square
 * that the edit area reads is ever resized.
 */
function cropResult(
  result: Uint8ClampedArray,
  resultWidth: number,
  resultHeight: number,
  mapping: CropMapping,
): Uint8ClampedArray<ArrayBuffer> {
  const { edit, context, side, padLeft, padTop } = mapping;
  const bleed = 2 + Math.ceil(side / mapping.modelSize);
  const minimumX = padLeft > 0 ? padLeft + bleed : 0;
  const maximumX = padLeft > 0 ? padLeft + context.width - 1 - bleed : side - 1;
  const minimumY = padTop > 0 ? padTop + bleed : 0;
  const maximumY = padTop > 0 ? padTop + context.height - 1 - bleed : side - 1;
  const columns = new Int32Array(edit.width);
  const rows = new Int32Array(edit.height);
  for (let x = 0; x < edit.width; x += 1) {
    columns[x] = Math.min(maximumX, Math.max(minimumX, x + edit.x - context.x + padLeft));
  }
  for (let y = 0; y < edit.height; y += 1) {
    rows[y] = Math.min(maximumY, Math.max(minimumY, y + edit.y - context.y + padTop));
  }
  // Columns and rows only ever step forward, so the first and last of each bound what is read.
  const left = Math.min(columns[0] as number, columns[edit.width - 1] as number);
  const right = Math.max(columns[0] as number, columns[edit.width - 1] as number);
  const top = Math.min(rows[0] as number, rows[edit.height - 1] as number);
  const bottom = Math.max(rows[0] as number, rows[edit.height - 1] as number);
  const output = new Uint8ClampedArray(edit.width * edit.height * 4);
  if (left < 0 || top < 0 || right >= side || bottom >= side) {
    // A mapping that reads off the square is no mapping of ours. It gets the whole square, where
    // whatever lies outside reads as nothing.
    const square = resizeRgba(result, resultWidth, resultHeight, side, side);
    for (let y = 0; y < edit.height; y += 1) {
      for (let x = 0; x < edit.width; x += 1) {
        const from = ((rows[y] as number) * side + (columns[x] as number)) * 4;
        const to = (y * edit.width + x) * 4;
        output[to] = square[from] as number;
        output[to + 1] = square[from + 1] as number;
        output[to + 2] = square[from + 2] as number;
      }
    }
    return output;
  }
  const area = { x: left, y: top, width: right - left + 1, height: bottom - top + 1 };
  const part = resizeRgbaArea(result, resultWidth, resultHeight, side, side, area, 0);
  // With no padding in the way the part is the edit area, pixel for pixel.
  if (area.width === edit.width && area.height === edit.height) return part;
  for (let y = 0; y < edit.height; y += 1) {
    const row = ((rows[y] as number) - top) * area.width;
    for (let x = 0; x < edit.width; x += 1) {
      const from = (row + (columns[x] as number) - left) * 4;
      const to = (y * edit.width + x) * 4;
      output[to] = part[from] as number;
      output[to + 1] = part[from + 1] as number;
      output[to + 2] = part[from + 2] as number;
    }
  }
  return output;
}

/**
 * How a result fades into the painting toward each edge of the edit area, except along canvas
 * edges, where there is no seam to hide. A pixel fades by whichever edge is nearest, so the fade is
 * kept as one list along the area and one down it, each with how near its edge is.
 */
function feathering(
  edit: Rect,
  documentWidth: number,
  documentHeight: number,
): {
  readonly across: Float32Array;
  readonly nearSide: Float32Array;
  readonly down: Float32Array;
  readonly nearEnd: Float32Array;
} {
  const feather = Math.min(MAXIMUM_FEATHER, Math.floor(Math.min(edit.width, edit.height) / 4));
  const openLeft = edit.x > 0;
  const openTop = edit.y > 0;
  const openRight = edit.x + edit.width < documentWidth;
  const openBottom = edit.y + edit.height < documentHeight;
  const fadeAt = (distance: number) => {
    const t = feather <= 0 ? 1 : Math.min(1, distance / feather);
    return t * t * (3 - 2 * t);
  };
  const across = new Float32Array(edit.width);
  const nearSide = new Float32Array(edit.width);
  for (let x = 0; x < edit.width; x += 1) {
    const fromLeft = openLeft ? x + 0.5 : Number.POSITIVE_INFINITY;
    const fromRight = openRight ? edit.width - x - 0.5 : Number.POSITIVE_INFINITY;
    nearSide[x] = Math.min(fromLeft, fromRight);
    across[x] = fadeAt(Math.min(fromLeft, fromRight));
  }
  const down = new Float32Array(edit.height);
  const nearEnd = new Float32Array(edit.height);
  for (let y = 0; y < edit.height; y += 1) {
    const fromTop = openTop ? y + 0.5 : Number.POSITIVE_INFINITY;
    const fromBottom = openBottom ? edit.height - y - 0.5 : Number.POSITIVE_INFINITY;
    nearEnd[y] = Math.min(fromTop, fromBottom);
    down[y] = fadeAt(Math.min(fromTop, fromBottom));
  }
  return { across, nearSide, down, nearEnd };
}

/** Fades the result into the painting, except along canvas edges, where there is no seam to hide. */
export function featherMask(
  edit: Rect,
  documentWidth: number,
  documentHeight: number,
): Float32Array {
  const { across, nearSide, down, nearEnd } = feathering(edit, documentWidth, documentHeight);
  const mask = new Float32Array(edit.width * edit.height);
  for (let y = 0; y < edit.height; y += 1) {
    const fade = down[y] as number;
    const near = nearEnd[y] as number;
    const row = y * edit.width;
    for (let x = 0; x < edit.width; x += 1) {
      mask[row + x] = (nearSide[x] as number) < near ? (across[x] as number) : fade;
    }
  }
  return mask;
}
