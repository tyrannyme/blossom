import { describe, expect, it } from "vitest";

import * as fill from "./fill";
import { intersectRect, unionRect, type Rect } from "./geometry";
import { inkAlpha } from "./image";
import {
  blankMaskTile,
  isMaskTileBlank,
  maskFromSelection,
  maskValue,
  type LayerMask,
} from "./mask";
import { Painting, type FillOptions } from "./painting";
import * as fast from "./selection";
import type { Selection, SelectionMode } from "./selection";
import { whiteToClear } from "./tile-ops";
import {
  createTile,
  forEachTile,
  isTileEmpty,
  TILE_SIZE,
  tileKey,
  tilesFromImage,
  type Tile,
  type TileMap,
} from "./tiles";

/*
 * Selections, the bucket, and the edits made under a selection are written for speed, and all of
 * them end up in undo history and in every timelapse, so they have to give exactly the bytes they
 * always have. Below is that code as it was before it was made fast: plain, slow, one pixel at a
 * time. Every test here runs both over random and awkward inputs and expects no difference at all.
 */

// The code as it was.

interface FillMask {
  readonly bounds: Rect;
  readonly mask: Uint8Array;
}

/**
 * Finds the region connected to a point, scanline by scanline. Pixels count as the same region when
 * every channel is within `tolerance` of the starting pixel. Returns a binary mask of the document.
 */
function floodRegion(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  startX: number,
  startY: number,
  tolerance: number,
): Uint8Array | null {
  if (startX < 0 || startY < 0 || startX >= width || startY >= height) return null;
  const seed = (startY * width + startX) * 4;
  const red = pixels[seed] as number;
  const green = pixels[seed + 1] as number;
  const blue = pixels[seed + 2] as number;
  const alpha = pixels[seed + 3] as number;
  const region = new Uint8Array(width * height);
  const matches = (x: number, y: number) => {
    const index = y * width + x;
    if (region[index] !== 0) return false;
    const at = index * 4;
    return (
      Math.abs((pixels[at] as number) - red) <= tolerance &&
      Math.abs((pixels[at + 1] as number) - green) <= tolerance &&
      Math.abs((pixels[at + 2] as number) - blue) <= tolerance &&
      Math.abs((pixels[at + 3] as number) - alpha) <= tolerance
    );
  };
  const stack: number[] = [startX, startY];
  while (stack.length > 0) {
    const y = stack.pop() as number;
    const x = stack.pop() as number;
    if (!matches(x, y)) continue;
    let left = x;
    while (left > 0 && matches(left - 1, y)) left -= 1;
    let right = x;
    while (right < width - 1 && matches(right + 1, y)) right += 1;
    region.fill(255, y * width + left, y * width + right + 1);
    for (const next of [y - 1, y + 1]) {
      if (next < 0 || next >= height) continue;
      let open = false;
      for (let column = left; column <= right; column += 1) {
        const free = matches(column, next);
        if (free && !open) stack.push(column, next);
        open = free;
      }
    }
  }
  return region;
}

/**
 * Grows a region so its color tucks under the soft edge of a line, then softens its own edge by one
 * pixel. Without the growth a light halo is left between the fill and the line.
 */
function finishFill(
  region: Uint8Array,
  width: number,
  height: number,
  expand: number,
): FillMask | null {
  let left = width;
  let top = height;
  let right = -1;
  let bottom = -1;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (region[y * width + x] === 0) continue;
      if (x < left) left = x;
      if (x > right) right = x;
      if (y < top) top = y;
      if (y > bottom) bottom = y;
    }
  }
  if (right < 0) return null;
  const reach = expand + 1;
  const x0 = Math.max(0, left - reach);
  const y0 = Math.max(0, top - reach);
  const boxWidth = Math.min(width - 1, right + reach) - x0 + 1;
  const boxHeight = Math.min(height - 1, bottom + reach) - y0 + 1;
  let grown = new Uint8Array(boxWidth * boxHeight);
  for (let y = 0; y < boxHeight; y += 1) {
    for (let x = 0; x < boxWidth; x += 1) {
      grown[y * boxWidth + x] = region[(y + y0) * width + x + x0] as number;
    }
  }
  for (let pass = 0; pass < expand; pass += 1) {
    const next = grown.slice();
    for (let y = 0; y < boxHeight; y += 1) {
      for (let x = 0; x < boxWidth; x += 1) {
        const at = y * boxWidth + x;
        if (grown[at] !== 0) continue;
        if (
          (x > 0 && grown[at - 1] !== 0) ||
          (x < boxWidth - 1 && grown[at + 1] !== 0) ||
          (y > 0 && grown[at - boxWidth] !== 0) ||
          (y < boxHeight - 1 && grown[at + boxWidth] !== 0)
        ) {
          next[at] = 255;
        }
      }
    }
    grown = next;
  }
  const mask = new Uint8Array(grown.length);
  for (let y = 0; y < boxHeight; y += 1) {
    for (let x = 0; x < boxWidth; x += 1) {
      let sum = 0;
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          const nx = Math.max(0, Math.min(boxWidth - 1, x + dx));
          const ny = Math.max(0, Math.min(boxHeight - 1, y + dy));
          sum += grown[ny * boxWidth + nx] as number;
        }
      }
      mask[y * boxWidth + x] = sum / 9;
    }
  }
  return { bounds: { x: x0, y: y0, width: boxWidth, height: boxHeight }, mask };
}

/** Scanlines per pixel when rasterizing. Horizontal coverage is exact, so this is enough. */
const SUBSCANS = 4;
/** Outlines follow the pixels that are more than half selected. */
const OUTLINE_THRESHOLD = 128;
/** How far past the tolerance a neighboring pixel can still be partly selected, in color levels. */
const WAND_EDGE_LEVELS = 128;
/** Stands in for "nothing to measure from" while finding distances. */
const FAR = 1e20;
/** How far from an edge softness is measured, in pixels. A feather never reaches this far. */
const PROFILE_REACH = 1024;
const PROFILE_BINS = PROFILE_REACH * 2;
/** A soft edge fades over about twice this many pixels per pixel of feather radius. */
const FEATHER_SIGMA_PER_RADIUS = 0.5;

/** Fills a closed polygon, given as flat x, y pairs. A lasso that crosses itself stays filled. */
function selectionFromPolygon(
  points: readonly number[],
  documentWidth: number,
  documentHeight: number,
): Selection | null {
  const count = Math.floor(points.length / 2);
  if (count < 3) return null;
  let minimumX = Infinity;
  let minimumY = Infinity;
  let maximumX = -Infinity;
  let maximumY = -Infinity;
  for (let index = 0; index < count; index += 1) {
    const x = points[index * 2] as number;
    const y = points[index * 2 + 1] as number;
    minimumX = Math.min(minimumX, x);
    maximumX = Math.max(maximumX, x);
    minimumY = Math.min(minimumY, y);
    maximumY = Math.max(maximumY, y);
  }
  const left = Math.floor(minimumX);
  const top = Math.floor(minimumY);
  const bounds = intersectRect(
    { x: left, y: top, width: Math.ceil(maximumX) - left, height: Math.ceil(maximumY) - top },
    { x: 0, y: 0, width: documentWidth, height: documentHeight },
  );
  if (bounds === null) return null;

  const mask = new Uint8Array(bounds.width * bounds.height);
  const row = new Float32Array(bounds.width);
  const crossings: { x: number; direction: number }[] = [];
  for (let y = 0; y < bounds.height; y += 1) {
    row.fill(0);
    for (let sub = 0; sub < SUBSCANS; sub += 1) {
      const scan = bounds.y + y + (sub + 0.5) / SUBSCANS;
      crossings.length = 0;
      for (let index = 0; index < count; index += 1) {
        const next = (index + 1) % count;
        const y0 = points[index * 2 + 1] as number;
        const y1 = points[next * 2 + 1] as number;
        if (y0 <= scan === y1 <= scan) continue;
        const x0 = points[index * 2] as number;
        const x1 = points[next * 2] as number;
        crossings.push({
          x: x0 + ((scan - y0) / (y1 - y0)) * (x1 - x0),
          direction: y1 > y0 ? 1 : -1,
        });
      }
      crossings.sort((a, b) => a.x - b.x);
      let winding = 0;
      for (let index = 0; index + 1 < crossings.length; index += 1) {
        const crossing = crossings[index] as (typeof crossings)[number];
        winding += crossing.direction;
        if (winding !== 0) {
          addSpan(row, crossing.x - bounds.x, (crossings[index + 1]?.x as number) - bounds.x);
        }
      }
    }
    const offset = y * bounds.width;
    for (let x = 0; x < bounds.width; x += 1) {
      mask[offset + x] = Math.round(((row[x] as number) / SUBSCANS) * 255);
    }
  }
  return trim({ bounds, mask });
}

function addSpan(row: Float32Array, from: number, to: number): void {
  const start = Math.max(0, from);
  const end = Math.min(row.length, to);
  if (end <= start) return;
  const first = Math.floor(start);
  const last = Math.min(row.length - 1, Math.ceil(end) - 1);
  for (let x = first; x <= last; x += 1) {
    (row[x] as number) += Math.min(end, x + 1) - Math.max(start, x);
  }
}

function selectAll(documentWidth: number, documentHeight: number): Selection {
  return {
    bounds: { x: 0, y: 0, width: documentWidth, height: documentHeight },
    mask: new Uint8Array(documentWidth * documentHeight).fill(255),
  };
}

function coverageAt(selection: Selection, x: number, y: number): number {
  const { bounds, mask } = selection;
  const column = x - bounds.x;
  const row = y - bounds.y;
  if (column < 0 || row < 0 || column >= bounds.width || row >= bounds.height) return 0;
  return mask[row * bounds.width + column] as number;
}

/** Everything that was not selected. Selecting nothing and inverting selects everything. */
function invertSelection(
  selection: Selection | null,
  documentWidth: number,
  documentHeight: number,
): Selection | null {
  const output = selectAll(documentWidth, documentHeight);
  if (selection === null) return output;
  const { bounds, mask } = selection;
  for (let y = 0; y < bounds.height; y += 1) {
    for (let x = 0; x < bounds.width; x += 1) {
      output.mask[(bounds.y + y) * documentWidth + bounds.x + x] =
        255 - (mask[y * bounds.width + x] as number);
    }
  }
  return trim(output);
}

function combineSelections(
  current: Selection | null,
  next: Selection | null,
  mode: SelectionMode,
): Selection | null {
  if (mode === "new") return next;
  if (next === null || current === null) return mode === "add" ? (next ?? current) : current;
  const bounds = mode === "add" ? (unionRect(current.bounds, next.bounds) as Rect) : current.bounds;
  const mask = new Uint8Array(bounds.width * bounds.height);
  for (let y = 0; y < bounds.height; y += 1) {
    for (let x = 0; x < bounds.width; x += 1) {
      const a = coverageAt(current, bounds.x + x, bounds.y + y);
      const b = coverageAt(next, bounds.x + x, bounds.y + y);
      mask[y * bounds.width + x] =
        mode === "add"
          ? Math.round(255 - ((255 - a) * (255 - b)) / 255)
          : Math.round((a * (255 - b)) / 255);
    }
  }
  return trim({ bounds, mask });
}

/** Scales premultiplied pixels covering `rect` by the selection, so nothing lands outside it. */
function clipToSelection(pixels: Uint8ClampedArray, rect: Rect, selection: Selection): void {
  for (let y = 0; y < rect.height; y += 1) {
    for (let x = 0; x < rect.width; x += 1) {
      const coverage = coverageAt(selection, rect.x + x, rect.y + y);
      if (coverage === 255) continue;
      const at = (y * rect.width + x) * 4;
      const scale = coverage / 255;
      pixels[at] = (pixels[at] as number) * scale;
      pixels[at + 1] = (pixels[at + 1] as number) * scale;
      pixels[at + 2] = (pixels[at + 2] as number) * scale;
      pixels[at + 3] = (pixels[at + 3] as number) * scale;
    }
  }
}

/** Shrinks to the selected pixels, or null if there are none. */
function trim(selection: Selection): Selection | null {
  const { bounds, mask } = selection;
  let left = bounds.width;
  let right = -1;
  let top = bounds.height;
  let bottom = -1;
  for (let y = 0; y < bounds.height; y += 1) {
    const offset = y * bounds.width;
    for (let x = 0; x < bounds.width; x += 1) {
      if (mask[offset + x] === 0) continue;
      if (x < left) left = x;
      if (x > right) right = x;
      if (y < top) top = y;
      if (y > bottom) bottom = y;
    }
  }
  if (right < 0) return null;
  const width = right - left + 1;
  const height = bottom - top + 1;
  if (width === bounds.width && height === bounds.height) return selection;
  const output = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1) {
    const from = (top + y) * bounds.width + left;
    output.set(mask.subarray(from, from + width), y * width);
  }
  return { bounds: { x: bounds.x + left, y: bounds.y + top, width, height }, mask: output };
}

/**
 * The outline as an SVG path in document coordinates. It walks the pixel edges with the selection on
 * its right, so it can never disagree with the mask that edits actually use.
 */
function selectionOutline(selection: Selection): string {
  const { bounds, mask } = selection;
  const { width, height } = bounds;
  const stride = width + 1;
  const threshold = outlineThreshold(mask);
  const edges = new Map<number, number[]>();
  const addEdge = (fromX: number, fromY: number, toX: number, toY: number) => {
    const from = fromY * stride + fromX;
    const list = edges.get(from);
    if (list === undefined) edges.set(from, [toY * stride + toX]);
    else list.push(toY * stride + toX);
  };
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    for (let x = 0; x < width; x += 1) {
      const at = row + x;
      if ((mask[at] as number) < threshold) continue;
      if (y === 0 || (mask[at - width] as number) < threshold) addEdge(x, y, x + 1, y);
      if (x === width - 1 || (mask[at + 1] as number) < threshold) {
        addEdge(x + 1, y, x + 1, y + 1);
      }
      if (y === height - 1 || (mask[at + width] as number) < threshold) {
        addEdge(x + 1, y + 1, x, y + 1);
      }
      if (x === 0 || (mask[at - 1] as number) < threshold) addEdge(x, y + 1, x, y);
    }
  }
  const parts: string[] = [];
  for (const start of edges.keys()) {
    while ((edges.get(start)?.length ?? 0) > 0) {
      const vertices: number[] = [start];
      let at = start;
      for (;;) {
        const list = edges.get(at);
        const next = list?.pop();
        if (next === undefined) break;
        at = next;
        if (next === start) break;
        vertices.push(next);
      }
      parts.push(polylinePath(vertices, stride, bounds));
    }
  }
  return parts.join(" ");
}

/**
 * Where the outline runs. A selection so soft that nothing is half selected still has to show on
 * screen, so it follows half of whatever the strongest coverage is instead.
 */
function outlineThreshold(mask: Uint8Array): number {
  let strongest = 0;
  for (let index = 0; index < mask.length; index += 1) {
    const value = mask[index] as number;
    if (value >= OUTLINE_THRESHOLD) return OUTLINE_THRESHOLD;
    if (value > strongest) strongest = value;
  }
  return Math.max(1, Math.ceil(strongest / 2));
}

function polylinePath(vertices: readonly number[], stride: number, bounds: Rect): string {
  const point = (vertex: number) => ({ x: vertex % stride, y: Math.floor(vertex / stride) });
  const commands: string[] = [];
  for (let index = 0; index < vertices.length; index += 1) {
    const previous = point(vertices[(index + vertices.length - 1) % vertices.length] as number);
    const current = point(vertices[index] as number);
    const next = point(vertices[(index + 1) % vertices.length] as number);
    // Straight runs need only their corners.
    if ((previous.x === current.x) === (current.x === next.x)) continue;
    commands.push(
      `${commands.length === 0 ? "M" : "L"}${bounds.x + current.x} ${bounds.y + current.y}`,
    );
  }
  return `${commands.join(" ")} Z`;
}

/** Every pixel within `tolerance` of a color, connected to it or not, as a binary document mask. */
function colorRegion(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  seed: readonly [number, number, number, number],
  tolerance: number,
): Uint8Array {
  const region = new Uint8Array(width * height);
  for (let index = 0; index < region.length; index += 1) {
    const at = index * 4;
    if (channelDifference(pixels, at, seed) <= tolerance) region[index] = 255;
  }
  return region;
}

/**
 * Selects the color under a point. Pixels just past the tolerance beside the region are partly
 * selected by how close they are, so painted-over antialiasing does not leave a jagged fringe.
 */
function selectionFromColor(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  x: number,
  y: number,
  tolerance: number,
  contiguous: boolean,
): Selection | null {
  const column = Math.floor(x);
  const row = Math.floor(y);
  if (column < 0 || row < 0 || column >= width || row >= height) return null;
  const at = (row * width + column) * 4;
  const seed = [
    pixels[at] as number,
    pixels[at + 1] as number,
    pixels[at + 2] as number,
    pixels[at + 3] as number,
  ] as const;
  const region = contiguous
    ? (floodRegion(pixels, width, height, column, row, tolerance) as Uint8Array)
    : colorRegion(pixels, width, height, seed, tolerance);
  const mask = softenRim(region, pixels, width, height, seed, tolerance);
  return trim({ bounds: { x: 0, y: 0, width, height }, mask });
}

function channelDifference(
  pixels: Uint8ClampedArray,
  at: number,
  seed: readonly [number, number, number, number],
): number {
  return Math.max(
    Math.abs((pixels[at] as number) - seed[0]),
    Math.abs((pixels[at + 1] as number) - seed[1]),
    Math.abs((pixels[at + 2] as number) - seed[2]),
    Math.abs((pixels[at + 3] as number) - seed[3]),
  );
}

function softenRim(
  region: Uint8Array,
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  seed: readonly [number, number, number, number],
  tolerance: number,
): Uint8Array {
  // An exact match asked for exactly that, with nothing partly selected around it.
  if (tolerance === 0) return region;
  const mask = new Uint8Array(region);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = y * width + x;
      if (region[index] !== 0) continue;
      let beside = false;
      for (let dy = -1; dy <= 1 && !beside; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          const nx = x + dx;
          const ny = y + dy;
          if (nx >= 0 && ny >= 0 && nx < width && ny < height && region[ny * width + nx] !== 0) {
            beside = true;
            break;
          }
        }
      }
      if (!beside) continue;
      const over = channelDifference(pixels, index * 4, seed) - tolerance;
      mask[index] = Math.round(255 * Math.max(0, 1 - over / WAND_EDGE_LEVELS));
    }
  }
  return mask;
}

/** The paint on a layer as a selection, taken from its alpha, so its soft edges stay soft. */
function selectionFromAlpha(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
): Selection | null {
  const mask = new Uint8Array(width * height);
  for (let index = 0; index < mask.length; index += 1) {
    mask[index] = pixels[index * 4 + 3] as number;
  }
  return trim({ bounds: { x: 0, y: 0, width, height }, mask });
}

/** Grows the rectangle around a selection without leaving the painting. */
function padded(bounds: Rect, pad: number, width: number, height: number): Rect {
  const x = Math.max(0, bounds.x - pad);
  const y = Math.max(0, bounds.y - pad);
  return {
    x,
    y,
    width: Math.min(width, bounds.x + bounds.width + pad) - x,
    height: Math.min(height, bounds.y + bounds.height + pad) - y,
  };
}

function writeInto(selection: Selection, rect: Rect): Uint8Array {
  const output = new Uint8Array(rect.width * rect.height);
  const { bounds, mask } = selection;
  for (let y = 0; y < bounds.height; y += 1) {
    const from = y * bounds.width;
    output.set(
      mask.subarray(from, from + bounds.width),
      (bounds.y - rect.y + y) * rect.width + bounds.x - rect.x,
    );
  }
  return output;
}

/** Softens the edge with a blur. Where the selection meets the painting's edge it stays solid. */
function featherSelection(
  selection: Selection,
  radius: number,
  documentWidth: number,
  documentHeight: number,
): Selection | null {
  if (radius <= 0) return selection;
  const sigma = radius * FEATHER_SIGMA_PER_RADIUS;
  const rect = padded(selection.bounds, Math.ceil(radius * 2.6) + 2, documentWidth, documentHeight);
  const source = writeInto(selection, rect);
  const data = new Float32Array(source);
  const line = new Float32Array(Math.max(rect.width, rect.height));
  for (const boxWidth of boxWidths(sigma)) {
    blurLines(data, rect.height, rect.width, rect.width, 1, boxWidth, line);
    blurLines(data, rect.width, rect.height, 1, rect.width, boxWidth, line);
  }
  const mask = new Uint8Array(rect.width * rect.height);
  for (let index = 0; index < mask.length; index += 1) {
    mask[index] = Math.round(data[index] as number);
  }
  return trim({ bounds: rect, mask });
}

/** Three box blurs in a row come very close to a Gaussian, at any radius, in linear time. */
function boxWidths(sigma: number): readonly number[] {
  const passes = 3;
  const ideal = Math.sqrt((12 * sigma * sigma) / passes + 1);
  const floor = Math.floor(ideal);
  const lower = floor % 2 === 0 ? floor - 1 : floor;
  const upper = lower + 2;
  const narrow = Math.round(
    (12 * sigma * sigma - passes * lower * lower - 4 * passes * lower - 3 * passes) /
      (-4 * lower - 4),
  );
  const widths = [0, 1, 2].map((pass) => (pass < narrow ? lower : upper));
  // Every radius has to do something, even one too small for a three-pixel box to be exact.
  return widths.every((width) => width === 1) ? [3, 1, 1] : widths;
}

function blurLines(
  data: Float32Array,
  lineCount: number,
  lineLength: number,
  lineStep: number,
  pixelStep: number,
  boxWidth: number,
  scratch: Float32Array,
): void {
  const reach = boxWidth >> 1;
  if (reach === 0) return;
  for (let lineIndex = 0; lineIndex < lineCount; lineIndex += 1) {
    const start = lineIndex * lineStep;
    for (let index = 0; index < lineLength; index += 1) {
      scratch[index] = data[start + index * pixelStep] as number;
    }
    let sum = (reach + 1) * (scratch[0] as number);
    for (let index = 1; index <= reach; index += 1) {
      sum += scratch[Math.min(index, lineLength - 1)] as number;
    }
    for (let index = 0; index < lineLength; index += 1) {
      data[start + index * pixelStep] = sum / boxWidth;
      sum +=
        (scratch[Math.min(index + reach + 1, lineLength - 1)] as number) -
        (scratch[Math.max(index - reach, 0)] as number);
    }
  }
}

/**
 * Grows the selection outward by `amount` pixels, or shrinks it inward when negative, keeping the
 * edge as soft as it already was. Reaching the edge of the painting is not an edge of the selection,
 * so shrinking never leaves an unselected strip along it.
 */
function growSelection(
  selection: Selection,
  amount: number,
  documentWidth: number,
  documentHeight: number,
): Selection | null {
  if (amount === 0) return selection;
  const rect = padded(selection.bounds, Math.abs(amount) + 1, documentWidth, documentHeight);
  const mask = writeInto(selection, rect);
  const count = mask.length;
  const threshold = outlineThreshold(selection.mask);
  const toInside = new Float32Array(count);
  const toOutside = new Float32Array(count);
  let insideCount = 0;
  for (let index = 0; index < count; index += 1) {
    if ((mask[index] as number) >= threshold) {
      toOutside[index] = FAR;
      insideCount += 1;
    } else {
      toInside[index] = FAR;
    }
  }
  // Nothing is outside the selection, so there is no edge anywhere to move.
  if (insideCount === count) return selection;
  squaredDistances(toInside, rect.width, rect.height);
  squaredDistances(toOutside, rect.width, rect.height);

  // Signed distance from the edge, positive inside, in the same units on both sides of it.
  const limit = rect.width + rect.height + Math.abs(amount) + 2;
  const signed = new Float32Array(count);
  for (let index = 0; index < count; index += 1) {
    const isInside = (mask[index] as number) >= threshold;
    const distance = Math.sqrt((isInside ? toOutside : toInside)[index] as number);
    const signedDistance = isInside ? distance - 0.5 : 0.5 - distance;
    signed[index] = Math.max(-limit, Math.min(limit, signedDistance));
  }

  // How soft the edge is, as the typical coverage at each distance from it. A median, since a
  // few anti-aliased corner pixels must not blur the many pixels of a crisp straight edge.
  const histogram = new Uint32Array(PROFILE_BINS * 256);
  for (let index = 0; index < count; index += 1) {
    const bin = profileBin(signed[index] as number);
    (histogram[bin * 256 + (mask[index] as number)] as number) += 1;
  }
  const profile = new Float32Array(PROFILE_BINS);
  let carried = 0;
  for (let bin = 0; bin < PROFILE_BINS; bin += 1) {
    let total = 0;
    for (let level = 0; level < 256; level += 1) total += histogram[bin * 256 + level] as number;
    if (total > 0) {
      let seen = 0;
      let level = 0;
      for (; level < 255; level += 1) {
        seen += histogram[bin * 256 + level] as number;
        if (seen * 2 >= total) break;
      }
      carried = Math.max(carried, level);
    }
    profile[bin] = carried;
  }

  const output = new Uint8Array(count);
  for (let index = 0; index < count; index += 1) {
    const moved = (signed[index] as number) + amount - 0.5;
    const whole = Math.floor(moved);
    const fraction = moved - whole;
    const bin = Math.max(0, Math.min(PROFILE_BINS - 2, profileBin(whole)));
    output[index] = Math.round(
      (profile[bin] as number) * (1 - fraction) + (profile[bin + 1] as number) * fraction,
    );
  }
  return trim({ bounds: rect, mask: output });
}

function profileBin(signedDistance: number): number {
  const bin = Math.floor(signedDistance) + PROFILE_REACH;
  return Math.max(0, Math.min(PROFILE_BINS - 1, bin));
}

/** Exact Euclidean distances, squared and in place, from every zero in `field`. */
function squaredDistances(field: Float32Array, width: number, height: number): void {
  const longest = Math.max(width, height);
  const line = new Float64Array(longest);
  const output = new Float64Array(longest);
  const hull = new Int32Array(longest);
  const bounds = new Float64Array(longest + 1);
  for (let x = 0; x < width; x += 1) {
    for (let y = 0; y < height; y += 1) line[y] = field[y * width + x] as number;
    distanceLine(line, output, height, hull, bounds);
    for (let y = 0; y < height; y += 1) field[y * width + x] = output[y] as number;
  }
  for (let y = 0; y < height; y += 1) {
    const start = y * width;
    for (let x = 0; x < width; x += 1) line[x] = field[start + x] as number;
    distanceLine(line, output, width, hull, bounds);
    for (let x = 0; x < width; x += 1) field[start + x] = output[x] as number;
  }
}

/** One row of the lower envelope of parabolas that measures distance in linear time. */
function distanceLine(
  values: Float64Array,
  output: Float64Array,
  length: number,
  hull: Int32Array,
  bounds: Float64Array,
): void {
  let top = 0;
  hull[0] = 0;
  bounds[0] = -Infinity;
  bounds[1] = Infinity;
  for (let q = 1; q < length; q += 1) {
    let meet: number;
    for (;;) {
      const v = hull[top] as number;
      meet = ((values[q] as number) + q * q - (values[v] as number) - v * v) / (2 * (q - v));
      if (meet > (bounds[top] as number)) break;
      top -= 1;
    }
    top += 1;
    hull[top] = q;
    bounds[top] = meet;
    bounds[top + 1] = Infinity;
  }
  top = 0;
  for (let q = 0; q < length; q += 1) {
    while ((bounds[top + 1] as number) < q) top += 1;
    const v = hull[top] as number;
    output[q] = (q - v) * (q - v) + (values[v] as number);
  }
}

// The tests.

/** The same numbers every run, so a failure can be found again. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

const whole = (next: () => number, from: number, to: number) =>
  from + Math.floor(next() * (to - from + 1));

function expectSameSelection(actual: Selection | null, expected: Selection | null, what: string) {
  if (expected === null || actual === null) {
    expect(actual, what).toBe(expected);
    return;
  }
  expect(actual.bounds, what).toEqual(expected.bounds);
  expect(Buffer.compare(Buffer.from(actual.mask), Buffer.from(expected.mask)), what).toBe(0);
}

/** A mask of noise: hard, soft, or mostly one or the other, with empty and full patches. */
function randomSelection(next: () => number, maximumSide: number, documentSide: number): Selection {
  const width = whole(next, 1, maximumSide);
  const height = whole(next, 1, maximumSide);
  const mask = new Uint8Array(width * height);
  const kind = whole(next, 0, 4);
  const density = next();
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let value = 0;
      if (kind === 0) value = next() < density ? 255 : 0;
      else if (kind === 1) value = whole(next, 0, 255);
      else if (kind === 2) value = next() < density ? whole(next, 0, 127) : 0;
      else if (kind === 3) {
        // A disc with a soft rim, which is what most selections look like.
        const distance = Math.hypot(x - width / 2, y - height / 2) - Math.min(width, height) / 3;
        value = Math.max(0, Math.min(255, Math.round(128 - distance * (20 + density * 200))));
      } else value = (x >> 2) % 2 === (y >> 2) % 2 ? 255 : whole(next, 0, 1) * 255;
      mask[y * width + x] = value;
    }
  }
  return {
    bounds: {
      x: whole(next, 0, Math.max(0, documentSide - width)),
      y: whole(next, 0, Math.max(0, documentSide - height)),
      width,
      height,
    },
    mask,
  };
}

function randomPolygon(next: () => number, side: number): number[] {
  const points: number[] = [];
  const count = whole(next, 3, next() < 0.2 ? 120 : 9);
  const grid = [1, 2, 4, 8, 0][whole(next, 0, 4)] as number;
  for (let index = 0; index < count * 2; index += 1) {
    const value = -side * 0.2 + next() * side * 1.4;
    // Whole and fractional corners, including ones that sit exactly on a scanline.
    points.push(grid === 0 ? value : Math.round(value * grid) / grid);
  }
  return points;
}

/** An image of a few flat colors, speckled and shaded, so floods have walls, leaks, and soft edges. */
function randomImage(next: () => number, width: number, height: number): Uint8ClampedArray {
  const pixels = new Uint8ClampedArray(width * height * 4);
  const palette = Array.from({ length: whole(next, 2, 5) }, () => [
    whole(next, 0, 255),
    whole(next, 0, 255),
    whole(next, 0, 255),
    next() < 0.3 ? 0 : next() < 0.5 ? 255 : whole(next, 1, 255),
  ]);
  const cell = whole(next, 2, 40);
  const noise = next() < 0.5 ? 0 : whole(next, 1, 40);
  const speckle = next() * 0.2;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const pick = (Math.floor(x / cell) * 7 + Math.floor(y / cell) * 13) % palette.length;
      const color = (
        next() < speckle ? palette[whole(next, 0, palette.length - 1)] : palette[pick]
      ) as number[];
      const at = (y * width + x) * 4;
      const alpha = color[3] as number;
      if (alpha === 0) continue;
      const shade = noise === 0 ? 0 : whole(next, -noise, noise);
      for (let channel = 0; channel < 3; channel += 1) {
        // Premultiplied, like every tile: no channel is ever above its alpha.
        const value = Math.max(0, Math.min(255, (color[channel] as number) + shade));
        pixels[at + channel] = Math.min(alpha, value);
      }
      pixels[at + 3] = alpha;
    }
  }
  return pixels;
}

describe("selectionFromPolygon", () => {
  it("fills random polygons exactly as the plain rasterizer does", () => {
    const next = random(1);
    for (let round = 0; round < 400; round += 1) {
      const side = [5, 24, 90, 300][round % 4] as number;
      const points = randomPolygon(next, side);
      expectSameSelection(
        fast.selectionFromPolygon(points, side, side + 7),
        selectionFromPolygon(points, side, side + 7),
        `polygon ${round}`,
      );
    }
  });

  it("agrees on shapes that cross themselves, run along scanlines, or leave the painting", () => {
    const shapes: number[][] = [
      [100, 100, 200, 200, 200, 100, 100, 200],
      [10, 10, 50, 10, 50, 10, 50, 50, 10, 50, 10, 10],
      [0, 0, 64, 0, 64, 64, 0, 64],
      [-40, -40, 400, -40, 400, 400, -40, 400],
      [10.125, 10.125, 40.375, 10.125, 40.375, 30.625, 10.125, 30.625],
      [10, 10.125, 40, 10.125, 25, 10.125],
      [5, 5, 5, 60, 5.0001, 60, 5.0001, 5],
      [3.5, 3.5, 3.6, 3.5, 3.6, 3.6, 3.5, 3.6],
      [20, 20, 60, 20, 60, 60, 20, 60, 20, 20, 60, 20, 60, 60, 20, 60],
      [20, 20, 60, 20, 60, 60, 20, 60, 30, 30, 30, 50, 50, 50, 50, 30],
      [1e12, 5, 30, 5, 30, 40],
      [10, 10, 1e40, 10, 40, 40],
    ];
    const star: number[] = [];
    for (let step = 0; step < 11; step += 1) {
      const angle = (step * 4 * Math.PI * 2) / 11;
      star.push(60 + Math.cos(angle) * 55.3, 60 + Math.sin(angle) * 55.3);
    }
    shapes.push(star);
    for (const [index, points] of shapes.entries()) {
      expectSameSelection(
        fast.selectionFromPolygon(points, 128, 128),
        selectionFromPolygon(points, 128, 128),
        `shape ${index}`,
      );
    }
  });
});

describe("selection arithmetic", () => {
  it("trims, inverts, and combines random masks exactly as before", () => {
    const next = random(2);
    for (let round = 0; round < 300; round += 1) {
      const a = randomSelection(next, 40, 64);
      const b = randomSelection(next, 40, 64);
      expectSameSelection(fast.trim(a), trim(a), `trim ${round}`);
      expectSameSelection(
        fast.invertSelection(a, 64, 64),
        invertSelection(a, 64, 64),
        `invert ${round}`,
      );
      for (const mode of ["add", "subtract"] as SelectionMode[]) {
        expectSameSelection(
          fast.combineSelections(a, b, mode),
          combineSelections(a, b, mode),
          `${mode} ${round}`,
        );
      }
    }
  });

  it("trims nothing, everything, and a single pixel", () => {
    const bounds = { x: 3, y: 4, width: 9, height: 6 };
    const empty = { bounds, mask: new Uint8Array(54) };
    const full = { bounds, mask: new Uint8Array(54).fill(255) };
    expect(fast.trim(empty)).toBeNull();
    expect(fast.trim(full)).toBe(full);
    for (let at = 0; at < 54; at += 1) {
      const one = { bounds, mask: new Uint8Array(54) };
      one.mask[at] = 1;
      expectSameSelection(fast.trim(one), trim(one), `pixel ${at}`);
    }
    expectSameSelection(fast.invertSelection(null, 7, 5), invertSelection(null, 7, 5), "all");
    expectSameSelection(fast.invertSelection(full, 20, 20), invertSelection(full, 20, 20), "hole");
    expect(fast.invertSelection(selectAll(6, 6), 6, 6)).toBeNull();
  });

  it("clips pixels to a selection exactly as before", () => {
    const next = random(3);
    for (let round = 0; round < 200; round += 1) {
      const selection = randomSelection(next, 30, 48);
      const rect = {
        x: whole(next, -10, 40),
        y: whole(next, -10, 40),
        width: whole(next, 0, 30),
        height: whole(next, 0, 30),
      };
      const pixels = new Uint8ClampedArray(rect.width * rect.height * 4);
      for (let at = 0; at < pixels.length; at += 1) pixels[at] = whole(next, 0, 255);
      const expected = pixels.slice();
      fast.clipToSelection(pixels, rect, selection);
      clipToSelection(expected, rect, selection);
      expect(Buffer.compare(Buffer.from(pixels), Buffer.from(expected)), `clip ${round}`).toBe(0);
    }
  });
});

describe("selectionOutline", () => {
  it("draws the same path around random masks, corner for corner", () => {
    const next = random(4);
    for (let round = 0; round < 400; round += 1) {
      const selection = randomSelection(next, round % 5 === 0 ? 90 : 24, 128);
      expect(fast.selectionOutline(selection), `outline ${round}`).toBe(
        selectionOutline(selection),
      );
    }
  });

  it("agrees on solid blocks, single pixels, checkerboards, and rings", () => {
    const bounds = (width: number, height: number) => ({ x: 5, y: 9, width, height });
    const cases: Selection[] = [
      { bounds: bounds(1, 1), mask: Uint8Array.of(255) },
      { bounds: bounds(1, 1), mask: Uint8Array.of(3) },
      { bounds: bounds(1, 1), mask: Uint8Array.of(0) },
      { bounds: bounds(17, 1), mask: new Uint8Array(17).fill(255) },
      { bounds: bounds(1, 17), mask: new Uint8Array(17).fill(200) },
      { bounds: bounds(64, 64), mask: new Uint8Array(4096).fill(255) },
      { bounds: bounds(64, 64), mask: new Uint8Array(4096).fill(40) },
    ];
    for (const side of [2, 3, 8, 9, 31]) {
      const checks = new Uint8Array(side * side);
      const ring = new Uint8Array(side * side).fill(255);
      for (let y = 0; y < side; y += 1) {
        for (let x = 0; x < side; x += 1) {
          if ((x + y) % 2 === 0) checks[y * side + x] = 255;
          if (x > 0 && y > 0 && x < side - 1 && y < side - 1) ring[y * side + x] = 0;
        }
      }
      cases.push({ bounds: bounds(side, side), mask: checks });
      cases.push({ bounds: bounds(side, side), mask: ring });
    }
    for (const [index, selection] of cases.entries()) {
      expect(fast.selectionOutline(selection), `case ${index}`).toBe(selectionOutline(selection));
    }
  });
});

describe("magic wand", () => {
  const tolerances = [0, 1, 10.5, 16, 32, 128, 255, -1, Number.NaN];

  it("selects the same pixels from a flat image as the plain wand", () => {
    const next = random(5);
    for (let round = 0; round < 160; round += 1) {
      const width = whole(next, 1, 70);
      const height = whole(next, 1, 70);
      const pixels = randomImage(next, width, height);
      const x = next() * (width + 4) - 2;
      const y = next() * (height + 4) - 2;
      const tolerance = tolerances[round % tolerances.length] as number;
      for (const contiguous of [true, false]) {
        expectSameSelection(
          fast.selectionFromColor(pixels, width, height, x, y, tolerance, contiguous),
          selectionFromColor(pixels, width, height, x, y, tolerance, contiguous),
          `wand ${round} ${contiguous}`,
        );
      }
    }
  });

  it("selects the same pixels straight from tiles, across tile edges", () => {
    const next = random(6);
    for (let round = 0; round < 24; round += 1) {
      const width = whole(next, 250, 560);
      const height = whole(next, 250, 300);
      const pixels = randomImage(next, width, height);
      const tiles = tilesFromImage(pixels, { x: 0, y: 0, width, height });
      // Leave some tiles out altogether, the way a layer has no tile where nothing was painted.
      if (round % 3 === 0) {
        const [gone] = tiles.keys();
        if (gone !== undefined) {
          tiles.delete(gone);
          for (let y = 0; y < Math.min(256, height); y += 1) {
            pixels.fill(0, y * width * 4, (y * width + Math.min(256, width)) * 4);
          }
        }
      }
      const source = fill.tileSource(tiles, null, width, height);
      const tolerance = tolerances[round % 7] as number;
      for (let pick = 0; pick < 4; pick += 1) {
        const x = whole(next, 0, width - 1);
        const y = whole(next, 0, height - 1);
        for (const contiguous of [true, false]) {
          expectSameSelection(
            fast.selectionFromSource(source, x, y, tolerance, contiguous),
            selectionFromColor(pixels, width, height, x, y, tolerance, contiguous),
            `tiles ${round} ${pick} ${contiguous}`,
          );
        }
      }
      expectSameSelection(
        fast.selectionFromPaint(tiles, width, height),
        selectionFromAlpha(pixels, width, height),
        `paint ${round}`,
      );
    }
  });

  it("refuses a point off the painting", () => {
    const pixels = new Uint8ClampedArray(16 * 16 * 4);
    for (const [x, y] of [
      [-1, 3],
      [3, -0.5],
      [16, 3],
      [3, 16],
      [Number.NaN, 3],
    ] as const) {
      expect(fast.selectionFromColor(pixels, 16, 16, x, y, 10, true)).toBeNull();
    }
  });
});

describe("flood and pour", () => {
  it("floods the same region and finishes the same shape as before", () => {
    const next = random(7);
    for (let round = 0; round < 200; round += 1) {
      const width = whole(next, 1, round % 10 === 0 ? 300 : 60);
      const height = whole(next, 1, round % 10 === 0 ? 280 : 60);
      const pixels = randomImage(next, width, height);
      const x = whole(next, 0, width - 1);
      const y = whole(next, 0, height - 1);
      const tolerance = [0, 0.5, 8, 24, 100, 255, -3][round % 7] as number;
      const expected = floodRegion(pixels, width, height, x, y, tolerance) as Uint8Array;
      const actual = fill.floodRegion(pixels, width, height, x, y, tolerance) as Uint8Array;
      expect(Buffer.compare(Buffer.from(actual), Buffer.from(expected)), `flood ${round}`).toBe(0);
      for (const expand of [0, 1, 2, 5]) {
        const before = finishFill(expected, width, height, expand);
        const after = fill.finishFill(actual, width, height, expand);
        expectSameSelection(after, before, `finish ${round} ${expand}`);
      }
    }
  });

  it("finishes regions that are scattered, touch every edge, or are one pixel", () => {
    const next = random(8);
    for (let round = 0; round < 200; round += 1) {
      const width = whole(next, 1, 40);
      const height = whole(next, 1, 40);
      const region = new Uint8Array(width * height);
      const density = [0.02, 0.3, 0.7, 1][round % 4] as number;
      for (let at = 0; at < region.length; at += 1) region[at] = next() < density ? 255 : 0;
      if (round % 9 === 0) region.fill(0).fill(255, 0, 1);
      // A region that is not plainly in or out takes the plain path, and still has to agree.
      if (round % 11 === 0) region[whole(next, 0, region.length - 1)] = 7;
      for (const expand of [0, 1, 3, 8, -1, 1.5]) {
        let before: FillMask | null | string;
        let after: FillMask | null | string;
        try {
          before = finishFill(region, width, height, expand);
        } catch {
          before = "throws";
        }
        try {
          after = fill.finishFill(region, width, height, expand);
        } catch {
          after = "throws";
        }
        if (typeof before === "string" || typeof after === "string") {
          expect(after, `scattered ${round} ${expand}`).toBe(before);
        } else expectSameSelection(after, before, `scattered ${round} ${expand}`);
      }
    }
  });
});

describe("feather and grow", () => {
  it("softens an edge to the same bytes as before", () => {
    const next = random(9);
    for (let round = 0; round < 120; round += 1) {
      const selection = randomSelection(next, round % 6 === 0 ? 120 : 40, 160);
      const radius = [0.5, 1, 2, 3, 7, 12, 24, 40][round % 8] as number;
      expectSameSelection(
        fast.featherSelection(selection, radius, 160, 160),
        featherSelection(selection, radius, 160, 160),
        `feather ${round} by ${radius}`,
      );
    }
  });

  it("grows and shrinks an edge to the same bytes as before", () => {
    const next = random(10);
    for (let round = 0; round < 160; round += 1) {
      const selection = randomSelection(next, round % 6 === 0 ? 120 : 40, 160);
      const amount = [1, -1, 2, -3, 6, -8, 16, -20, 40, 3][round % 10] as number;
      expectSameSelection(
        fast.growSelection(selection, amount, 160, 160),
        growSelection(selection, amount, 160, 160),
        `grow ${round} by ${amount}`,
      );
    }
  });

  it("agrees on big flat shapes, ones that touch the painting's edge, and ones never fully selected", () => {
    const side = 420;
    const shape = (level: (x: number, y: number) => number): Selection => {
      const mask = new Uint8Array(side * side);
      for (let y = 0; y < side; y += 1) {
        for (let x = 0; x < side; x += 1) mask[y * side + x] = level(x, y);
      }
      return trim({ bounds: { x: 0, y: 0, width: side, height: side }, mask }) as Selection;
    };
    const shapes = [
      // A block against two edges of the painting, with a hole in it.
      shape((x, y) => (x < 300 && y < 260 && !(x > 100 && x < 140 && y > 90 && y < 200) ? 255 : 0)),
      // A disc that is only ever mostly selected, so the quick way has to give up on it.
      shape((x, y) => (Math.hypot(x - 210, y - 210) < 180 ? 200 : 0)),
      // A wide ramp from nothing to everything.
      shape((x) => Math.max(0, Math.min(255, (x - 60) * 2))),
      // Fully selected only deep inside, well past anything near the edge.
      shape((x, y) => {
        const from = Math.hypot(x - 210, y - 210);
        return from < 130 ? 255 : from < 170 ? 200 : 0;
      }),
      // Two shapes close enough for a grown edge to join them.
      shape((x, y) => (Math.abs(x - 150) < 60 || Math.abs(x - 285) < 60 ? (y > 40 ? 255 : 0) : 0)),
    ];
    for (const [index, selection] of shapes.entries()) {
      for (const amount of [1, 9, -9, 30, -30]) {
        expectSameSelection(
          fast.growSelection(selection, amount, side, side),
          growSelection(selection, amount, side, side),
          `shape ${index} grown by ${amount}`,
        );
      }
      for (const radius of [1.5, 10, 33]) {
        expectSameSelection(
          fast.featherSelection(selection, radius, side, side),
          featherSelection(selection, radius, side, side),
          `shape ${index} softened by ${radius}`,
        );
      }
    }
  });

  it("notices faint selection far outside the edge, at every distance from it", () => {
    // A thin faint ring around a disc changes what is typical at its distance from the edge. It
    // sits beyond, on, and inside the band measured closely, depending on how far out it is.
    const side = 150;
    for (let gap = 2; gap < 34; gap += 1) {
      const mask = new Uint8Array(side * side);
      for (let y = 0; y < side; y += 1) {
        for (let x = 0; x < side; x += 1) {
          const from = Math.hypot(x - 75, y - 75);
          if (from < 36) mask[y * side + x] = 255;
          else if (from >= 36 + gap && from < 37.2 + gap) mask[y * side + x] = 90;
        }
      }
      const selection = trim({ bounds: { x: 0, y: 0, width: side, height: side }, mask });
      for (const amount of [2, -2, 6]) {
        expectSameSelection(
          fast.growSelection(selection as Selection, amount, side, side),
          growSelection(selection as Selection, amount, side, side),
          `ring ${gap} out, grown by ${amount}`,
        );
      }
    }
  });

  it("notices a faint line far from a straight edge, where whole squares were skipped", () => {
    const side = 150;
    for (let gap = 2; gap < 70; gap += 3) {
      const mask = new Uint8Array(side * side);
      for (let y = 0; y < side; y += 1) {
        mask.fill(255, y * side, y * side + 60);
        mask[y * side + 60 + gap] = 90;
      }
      const selection = { bounds: { x: 0, y: 0, width: side, height: side }, mask };
      for (const amount of [2, -3]) {
        expectSameSelection(
          fast.growSelection(selection, amount, side, side),
          growSelection(selection, amount, side, side),
          `line ${gap} out, grown by ${amount}`,
        );
      }
    }
  });

  it("notices faint selection exactly where the closely measured band ends", () => {
    // Faint pixels at the last distance measured closely from a disc. Untouched pixels a hair
    // further out share their place in the tally of coverage by distance, and outnumber them, so
    // counting only the ones measured would call that distance faint when it is not.
    const side = 110;
    const inside = (x: number, y: number) => Math.hypot(x - 55, y - 55) < 22;
    for (const [amount, band] of [
      [-2, 6],
      [-3, 7],
      [-2, 20],
      [2, 6],
      [5, 9],
    ] as const) {
      const mask = new Uint8Array(side * side);
      for (let y = 0; y < side; y += 1) {
        for (let x = 0; x < side; x += 1) {
          if (inside(x, y)) {
            mask[y * side + x] = 255;
            continue;
          }
          let nearest = Infinity;
          for (let v = 30; v < 80; v += 1) {
            for (let u = 30; u < 80; u += 1) {
              if (inside(u, v)) nearest = Math.min(nearest, (x - u) ** 2 + (y - v) ** 2);
            }
          }
          if (nearest > band * band - 3 && nearest <= band * band) mask[y * side + x] = 90;
        }
      }
      const selection = trim({ bounds: { x: 0, y: 0, width: side, height: side }, mask });
      expectSameSelection(
        fast.growSelection(selection as Selection, amount, side, side),
        growSelection(selection as Selection, amount, side, side),
        `faint at ${band}, grown by ${amount}`,
      );
    }
  });

  it("grows, shrinks, and softens lassos, including ones already softened", () => {
    const next = random(11);
    for (let round = 0; round < 40; round += 1) {
      const lasso = selectionFromPolygon(randomPolygon(next, 220), 256, 256);
      if (lasso === null) continue;
      const softened = featherSelection(lasso, [2, 6, 15][round % 3] as number, 256, 256);
      for (const selection of [lasso, softened]) {
        if (selection === null) continue;
        for (const amount of [1, 4, 16, -2, -9]) {
          expectSameSelection(
            fast.growSelection(selection, amount, 256, 256),
            growSelection(selection, amount, 256, 256),
            `lasso ${round} grown by ${amount}`,
          );
        }
        expectSameSelection(
          fast.featherSelection(selection, 9, 256, 256),
          featherSelection(selection, 9, 256, 256),
          `lasso ${round} softened`,
        );
      }
    }
  });
});

// Edits to a painting, as they were.

function copyTiles(tiles: TileMap, rect: Rect, output: Uint8ClampedArray): void {
  forEachTile(rect, (column, row, left, top, right, bottom) => {
    const tile = tiles.get(tileKey(column, row));
    if (tile === undefined) return;
    for (let y = top; y < bottom; y += 1) {
      const from = ((y - row * TILE_SIZE) * TILE_SIZE + (left - column * TILE_SIZE)) * 4;
      const to = ((y - rect.y) * rect.width + (left - rect.x)) * 4;
      output.set(tile.subarray(from, from + (right - left) * 4), to);
    }
  });
}

interface OldSurface {
  readonly tiles: TileMap;
  readonly mask: boolean;
  readonly blank: Tile | null;
  readonly fill: 0 | 255;
}

/** The bucket as it was. `everything` is the picture of every layer, when that is what it reads. */
function oldFill(
  surface: OldSurface,
  lockAlpha: boolean,
  selection: Selection | null,
  width: number,
  height: number,
  x: number,
  y: number,
  options: FillOptions,
  everything: Uint8ClampedArray | null,
): { tiles: TileMap; bounds: Rect | null } {
  const tiles: TileMap = new Map(surface.tiles);
  const nothing = { tiles, bounds: null };
  const column = Math.floor(x);
  const row = Math.floor(y);
  if (column < 0 || row < 0 || column >= width || row >= height) return nothing;
  if (selection !== null && coverageAt(selection, column, row) === 0) return nothing;
  const whole = { x: 0, y: 0, width, height };
  let pixels = everything;
  if (pixels === null) {
    pixels = new Uint8ClampedArray(width * height * 4);
    if (surface.blank !== null) {
      for (let at = 0; at < pixels.length; at += 4) {
        pixels.fill(surface.fill, at, at + 3);
        pixels[at + 3] = 255;
      }
    }
    copyTiles(surface.tiles, whole, pixels);
  }
  const region = floodRegion(pixels, width, height, column, row, options.tolerance);
  if (region === null) return nothing;
  const finished = finishFill(region, width, height, options.expand);
  if (finished === null) return nothing;
  const { bounds, mask } = finished;
  const paint = surface.mask ? maskValue(options.color) : 0;
  const [red, green, blue] = surface.mask ? [paint, paint, paint] : options.color;
  const raster = new Uint8ClampedArray(bounds.width * bounds.height * 4);
  for (let index = 0; index < mask.length; index += 1) {
    const coverage = ((mask[index] as number) / 255) * options.opacity;
    const at = index * 4;
    raster[at] = red * coverage;
    raster[at + 1] = green * coverage;
    raster[at + 2] = blue * coverage;
    raster[at + 3] = 255 * coverage;
  }
  if (selection !== null) clipToSelection(raster, bounds, selection);
  let changed = false;
  forEachTile(bounds, (tileColumn, tileRow, left, top, right, bottom) => {
    const key = tileKey(tileColumn, tileRow);
    const before = surface.tiles.get(key) ?? null;
    if (before === null && lockAlpha) return;
    const next = (before ?? surface.blank ?? createTile()).slice() as Tile;
    const originX = tileColumn * TILE_SIZE;
    const originY = tileRow * TILE_SIZE;
    let touched = false;
    for (let py = top; py < bottom; py += 1) {
      for (let px = left; px < right; px += 1) {
        const from = ((py - bounds.y) * bounds.width + px - bounds.x) * 4;
        const sourceAlpha = (raster[from + 3] as number) / 255;
        if (sourceAlpha === 0) continue;
        const to = ((py - originY) * TILE_SIZE + px - originX) * 4;
        const paintAlpha = next[to + 3] as number;
        if (lockAlpha) {
          if (paintAlpha === 0) continue;
          touched = true;
          for (let channel = 0; channel < 3; channel += 1) {
            next[to + channel] =
              ((raster[from + channel] as number) * paintAlpha) / 255 +
              (next[to + channel] as number) * (1 - sourceAlpha);
          }
          continue;
        }
        touched = true;
        for (let channel = 0; channel < 4; channel += 1) {
          next[to + channel] =
            (raster[from + channel] as number) + (next[to + channel] as number) * (1 - sourceAlpha);
        }
      }
    }
    if (!touched) return;
    tiles.set(key, next);
    changed = true;
  });
  return { tiles, bounds: changed ? bounds : null };
}

function oldWhiteToTransparent(tiles: TileMap): TileMap {
  const output: TileMap = new Map();
  for (const [key, tile] of tiles) {
    const next = createTile();
    for (let at = 0; at < next.length; at += 4) {
      const paper = 255 - (tile[at + 3] as number);
      const red = (tile[at] as number) + paper;
      const green = (tile[at + 1] as number) + paper;
      const blue = (tile[at + 2] as number) + paper;
      const ink = inkAlpha(red, green, blue);
      next[at] = Math.max(0, red - (1 - ink) * 255);
      next[at + 1] = Math.max(0, green - (1 - ink) * 255);
      next[at + 2] = Math.max(0, blue - (1 - ink) * 255);
      next[at + 3] = ink * 255;
    }
    if (!isTileEmpty(next)) output.set(key, next);
  }
  return output;
}

/** Erasing a selection from paint, as it was. Null when nothing changed. */
function oldErase(tiles: TileMap, selection: Selection): TileMap | null {
  const output: TileMap = new Map(tiles);
  let changed = false;
  forEachTile(selection.bounds, (column, row, left, top, right, bottom) => {
    const key = tileKey(column, row);
    const tile = tiles.get(key);
    if (tile === undefined) return;
    const originX = column * TILE_SIZE;
    const originY = row * TILE_SIZE;
    let copy: Tile | null = null;
    for (let y = top; y < bottom; y += 1) {
      for (let x = left; x < right; x += 1) {
        const coverage = coverageAt(selection, x, y);
        if (coverage === 0) continue;
        const at = ((y - originY) * TILE_SIZE + (x - originX)) * 4;
        if (tile[at + 3] === 0) continue;
        copy ??= tile.slice() as Tile;
        const keep = (255 - coverage) / 255;
        for (let channel = 0; channel < 4; channel += 1) {
          copy[at + channel] = (tile[at + channel] as number) * keep;
        }
      }
    }
    if (copy === null) return;
    if (isTileEmpty(copy)) output.delete(key);
    else output.set(key, copy);
    changed = true;
  });
  return changed ? output : null;
}

/** Erasing a selection from a mask, as it was. Null when nothing changed. */
function oldHide(mask: LayerMask, selection: Selection): TileMap | null {
  const output: TileMap = new Map(mask.tiles);
  let changed = false;
  forEachTile(selection.bounds, (column, row, left, top, right, bottom) => {
    const key = tileKey(column, row);
    const before = mask.tiles.get(key) ?? null;
    if (before === null && mask.fill === 0) return;
    const next = (before ?? blankMaskTile(mask.fill)).slice() as Tile;
    const originX = column * TILE_SIZE;
    const originY = row * TILE_SIZE;
    let touched = false;
    for (let y = top; y < bottom; y += 1) {
      for (let x = left; x < right; x += 1) {
        const coverage = coverageAt(selection, x, y);
        if (coverage === 0) continue;
        const at = ((y - originY) * TILE_SIZE + (x - originX)) * 4;
        const value = ((next[at] as number) * (255 - coverage)) / 255;
        next[at] = value;
        next[at + 1] = value;
        next[at + 2] = value;
        touched = true;
      }
    }
    if (!touched) return;
    if (isMaskTileBlank(next, mask.fill)) output.delete(key);
    else output.set(key, next);
    changed = true;
  });
  return changed ? output : null;
}

/** Copying what is selected, as it was. */
function oldCopy(
  tiles: TileMap,
  mask: LayerMask | null,
  selection: Selection | null,
  document: Rect,
): { bounds: Rect; pixels: Uint8ClampedArray } | null {
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  forEachTile(selection?.bounds ?? document, (column, row, x0, y0, x1, y1) => {
    const tile = tiles.get(tileKey(column, row));
    if (tile === undefined) return;
    for (let y = y0; y < y1; y += 1) {
      for (let x = x0; x < x1; x += 1) {
        const at = ((y - row * TILE_SIZE) * TILE_SIZE + (x - column * TILE_SIZE)) * 4;
        if (tile[at + 3] === 0) continue;
        if (selection !== null && coverageAt(selection, x, y) === 0) continue;
        if (x < left) left = x;
        if (x > right) right = x;
        if (y < top) top = y;
        if (y > bottom) bottom = y;
      }
    }
  });
  if (right < left) return null;
  const bounds = { x: left, y: top, width: right - left + 1, height: bottom - top + 1 };
  const pixels = new Uint8ClampedArray(bounds.width * bounds.height * 4);
  copyTiles(tiles, bounds, pixels);
  if (mask?.enabled === true) {
    forEachTile(bounds, (column, row, x0, y0, x1, y1) => {
      const tile = mask.tiles.get(tileKey(column, row)) ?? blankMaskTile(mask.fill);
      for (let y = y0; y < y1; y += 1) {
        for (let x = x0; x < x1; x += 1) {
          const at = ((y - row * TILE_SIZE) * TILE_SIZE + (x - column * TILE_SIZE)) * 4;
          const value = (tile[at] as number) / 255;
          const to = ((y - bounds.y) * bounds.width + (x - bounds.x)) * 4;
          pixels[to] = (pixels[to] as number) * value;
          pixels[to + 1] = (pixels[to + 1] as number) * value;
          pixels[to + 2] = (pixels[to + 2] as number) * value;
          pixels[to + 3] = (pixels[to + 3] as number) * value;
        }
      }
    });
  }
  if (selection !== null) clipToSelection(pixels, bounds, selection);
  return { bounds, pixels };
}

function oldMaskFromSelection(selection: Selection): TileMap {
  const tiles: TileMap = new Map();
  forEachTile(selection.bounds, (column, row, left, top, right, bottom) => {
    let tile: Tile | null = null;
    for (let y = top; y < bottom; y += 1) {
      for (let x = left; x < right; x += 1) {
        const value = coverageAt(selection, x, y);
        if (value === 0) continue;
        tile ??= blankMaskTile(0).slice() as Tile;
        const at = ((y - row * TILE_SIZE) * TILE_SIZE + (x - column * TILE_SIZE)) * 4;
        tile[at] = value;
        tile[at + 1] = value;
        tile[at + 2] = value;
      }
    }
    if (tile !== null) tiles.set(tileKey(column, row), tile);
  });
  return tiles;
}

function expectSameTiles(actual: TileMap, expected: TileMap, what: string) {
  expect([...actual.keys()].sort(), what).toEqual([...expected.keys()].sort());
  for (const [key, tile] of expected) {
    const other = actual.get(key) as Tile;
    expect(Buffer.compare(Buffer.from(other), Buffer.from(tile)), `${what}, tile ${key}`).toBe(0);
  }
}

/** A painting with one layer of random paint on top, which is the active one. */
function randomPainting(next: () => number, width: number, height: number): Painting {
  const painting = new Painting(width, height);
  const art = tilesFromImage(randomImage(next, width, height), { x: 0, y: 0, width, height });
  painting.pasteLayer("art", art);
  return painting;
}

/** A lasso, a soft lasso, or a block that swallows whole tiles. */
function randomPick(next: () => number, width: number, height: number): Selection | null {
  const kind = whole(next, 0, 3);
  if (kind === 0) {
    const polygon = [-20, -20, width * (0.6 + next()), -20, width * (0.6 + next()), height + 9];
    return fast.selectionFromPolygon([...polygon, -20, height * 0.9], width, height);
  }
  const lasso = fast.selectionFromPolygon(
    randomPolygon(next, Math.min(width, height)),
    width,
    height,
  );
  if (lasso === null || kind === 1) return lasso;
  return kind === 2 ? featherSelection(lasso, whole(next, 1, 9), width, height) : lasso;
}

const activeLayer = (painting: Painting) =>
  painting.layers.find(({ id }) => id === painting.activeLayerId) as Painting["layers"][number];

describe("bucket fill", () => {
  it("pours exactly the pixels the plain bucket did", () => {
    const next = random(12);
    for (let round = 0; round < 90; round += 1) {
      const width = whole(next, 1, round % 3 === 0 ? 560 : 120);
      const height = whole(next, 1, round % 3 === 0 ? 300 : 120);
      const painting = randomPainting(next, width, height);
      const layer = activeLayer(painting);
      const lockAlpha = round % 5 === 1;
      if (lockAlpha) painting.setLayerField(layer.id, "alphaLocked", true);
      const selection = round % 4 === 2 ? randomPick(next, width, height) : null;
      // Sometimes pour onto a mask, which is grey with no transparency, and blank where unpainted.
      const onMask = round % 6 === 3;
      if (onMask) {
        painting.setSelection(randomPick(next, width, height));
        painting.addMask(layer.id);
        painting.selectLayer(layer.id, true);
      }
      painting.setSelection(selection);
      const options: FillOptions = {
        color: [whole(next, 0, 255), whole(next, 0, 255), whole(next, 0, 255)],
        opacity: [1, 1, 0.5, 0.37, 0.004, 0][round % 6] as number,
        // Stepped slowly, so every tolerance meets every opacity, lock, and selection above.
        tolerance: [0, 8, 24, 60, 255, 12.5][Math.floor(round / 6) % 6] as number,
        expand: [0, 1, 2, 3, 8, 1][whole(next, 0, 5)] as number,
        allLayers: round % 7 === 4,
      };
      let everything: Uint8ClampedArray | null = null;
      if (options.allLayers) {
        everything = new Uint8ClampedArray(width * height * 4);
        painting.composite(painting.bounds, everything, false);
      }
      const mask = layer.mask;
      const surface: OldSurface =
        onMask && mask !== null
          ? { tiles: mask.tiles, mask: true, blank: blankMaskTile(mask.fill), fill: mask.fill }
          : { tiles: layer.tiles, mask: false, blank: null, fill: 0 };
      for (let pour = 0; pour < 3; pour += 1) {
        const x = next() * width;
        const y = next() * height;
        const expected = oldFill(
          surface,
          lockAlpha && !surface.mask,
          selection,
          width,
          height,
          x,
          y,
          options,
          everything,
        );
        const bounds = painting.fill(x, y, options);
        expect(bounds, `fill ${round}.${pour}`).toEqual(expected.bounds);
        expectSameTiles(surface.tiles, expected.tiles, `fill ${round}.${pour}`);
        // Each pour is judged from the same start.
        if (bounds !== null) painting.undo();
      }
    }
  });

  it("pours over whole tiles of paint, opaque, see-through, and under alpha lock", () => {
    const next = random(18);
    for (const [opacity, lockAlpha] of [
      [1, false],
      [0.6, false],
      [1, true],
    ] as const) {
      const painting = randomPainting(next, 600, 560);
      const layer = activeLayer(painting);
      if (lockAlpha) painting.setLayerField(layer.id, "alphaLocked", true);
      const options: FillOptions = {
        color: [200, 30, 120],
        opacity,
        tolerance: 255,
        expand: 2,
        allLayers: false,
      };
      const surface: OldSurface = { tiles: layer.tiles, mask: false, blank: null, fill: 0 };
      const expected = oldFill(surface, lockAlpha, null, 600, 560, 300, 280, options, null);
      expect(painting.fill(300, 280, options)).toEqual(expected.bounds);
      expectSameTiles(layer.tiles, expected.tiles, `opacity ${opacity}, lock ${lockAlpha}`);
    }
  });

  it("fills an empty layer, a painting of one pixel, and a point off the sheet", () => {
    const options: FillOptions = {
      color: [20, 140, 90],
      opacity: 1,
      tolerance: 24,
      expand: 1,
      allLayers: false,
    };
    for (const [width, height] of [
      [1, 1],
      [3, 300],
      [700, 2],
      [513, 257],
    ] as const) {
      const painting = new Painting(width, height);
      const layer = activeLayer(painting);
      const surface: OldSurface = { tiles: layer.tiles, mask: false, blank: null, fill: 0 };
      const expected = oldFill(surface, false, null, width, height, 0, 0, options, null);
      expect(painting.fill(0, 0, options)).toEqual(expected.bounds);
      expectSameTiles(layer.tiles, expected.tiles, `empty ${width} by ${height}`);
      expect(painting.fill(-1, 0, options)).toBeNull();
      expect(painting.fill(width, 0, options)).toBeNull();
    }
  });
});

describe("edits under a selection", () => {
  it("erases, copies, and masks exactly what the plain loops did", () => {
    const next = random(13);
    for (let round = 0; round < 60; round += 1) {
      const width = whole(next, 1, round % 2 === 0 ? 560 : 100);
      const height = whole(next, 1, round % 2 === 0 ? 300 : 100);
      const painting = randomPainting(next, width, height);
      const layer = activeLayer(painting);
      const selection = randomPick(next, width, height);
      const what = `round ${round}`;

      if (selection !== null) {
        expectSameTiles(
          maskFromSelection(selection).tiles,
          oldMaskFromSelection(selection),
          `${what} mask`,
        );
      }
      if (round % 3 === 0) {
        painting.setSelection(randomPick(next, width, height));
        painting.addMask(layer.id);
        painting.selectLayer(layer.id, false);
      }
      painting.setSelection(selection);
      const copied = painting.copySelected();
      const expectedCopy = oldCopy(layer.tiles, layer.mask, selection, painting.bounds);
      expect(copied?.bounds ?? null, `${what} copy`).toEqual(expectedCopy?.bounds ?? null);
      if (copied !== null && expectedCopy !== null) {
        expect(
          Buffer.compare(Buffer.from(copied.pixels), Buffer.from(expectedCopy.pixels)),
          `${what} copy`,
        ).toBe(0);
      }
      if (selection === null) continue;

      const erased = oldErase(layer.tiles, selection);
      const bounds = painting.clearSelected();
      expect(bounds === null, `${what} erase`).toBe(erased === null);
      if (erased !== null) expectSameTiles(layer.tiles, erased, `${what} erase`);
      if (bounds !== null) painting.undo();

      if (layer.mask !== null) {
        painting.selectLayer(layer.id, true);
        const hidden = oldHide(layer.mask, selection);
        const hid = painting.clearSelected();
        expect(hid === null, `${what} hide`).toBe(hidden === null);
        if (hidden !== null) expectSameTiles(layer.mask.tiles, hidden, `${what} hide`);
      }
    }
  });

  it("erases a tile whole only when the selection covers all of it fully", () => {
    const next = random(14);
    const full = selectAll(600, 600);
    const half = { bounds: full.bounds, mask: new Uint8Array(360000).fill(128) };
    const nearly = { bounds: full.bounds, mask: full.mask.slice() };
    nearly.mask[300 * 600 + 300] = 254;
    const ramp = { bounds: full.bounds, mask: new Uint8Array(360000) };
    for (let at = 0; at < 360000; at += 1) ramp.mask[at] = 1 + ((at * 7) % 255);
    for (const [index, selection] of [full, half, nearly, ramp].entries()) {
      const painting = randomPainting(next, 600, 600);
      const layer = activeLayer(painting);
      const erased = oldErase(layer.tiles, selection) as TileMap;
      painting.setSelection(selection);
      painting.clearSelected();
      expectSameTiles(layer.tiles, erased, `selection ${index}`);
      if (index === 0) expect(layer.tiles.size).toBe(0);
    }
  });
});

describe("white to transparent", () => {
  it("lifts paper out of random paint exactly as the plain loop did", () => {
    const next = random(15);
    for (let round = 0; round < 12; round += 1) {
      const painting = randomPainting(next, 300, 280);
      const layer = activeLayer(painting);
      const expected = oldWhiteToTransparent(layer.tiles);
      painting.whiteToTransparent(layer.id);
      expectSameTiles(layer.tiles, expected, `white ${round}`);
    }
  });

  it("agrees for every alpha and darkest channel, premultiplied or not", () => {
    // One tile holds 65,536 pixels, so a few tiles cover every pairing that matters.
    const next = random(16);
    for (let round = 0; round < 6; round += 1) {
      const tile = createTile();
      for (let index = 0; index < TILE_SIZE * TILE_SIZE; index += 1) {
        const alpha = index % 256;
        const low = Math.floor(index / 256);
        const at = index * 4;
        tile[at] = round === 0 ? low : whole(next, 0, 255);
        tile[at + 1] = round < 2 ? low : whole(next, 0, 255);
        tile[at + 2] = low;
        tile[at + 3] = round === 5 ? whole(next, 0, 1) * 255 : alpha;
      }
      const tiles: TileMap = new Map([[tileKey(0, 0), tile]]);
      const expected = oldWhiteToTransparent(tiles).get(tileKey(0, 0)) ?? null;
      const actual = whiteToClear(tile);
      expect(actual === null, `tile ${round}`).toBe(expected === null);
      if (actual !== null && expected !== null) {
        expect(Buffer.compare(Buffer.from(actual), Buffer.from(expected)), `tile ${round}`).toBe(0);
      }
    }
  });
});

describe("picking from a layer", () => {
  it("selects by color and by paint exactly as reading a copy of the layer did", () => {
    const next = random(17);
    for (let round = 0; round < 16; round += 1) {
      const width = whole(next, 200, 560);
      const height = whole(next, 200, 300);
      const painting = randomPainting(next, width, height);
      const layer = activeLayer(painting);
      const pixels = new Uint8ClampedArray(width * height * 4);
      copyTiles(layer.tiles, painting.bounds, pixels);
      const x = next() * width;
      const y = next() * height;
      const tolerance = [0, 20, 64, 255][round % 4] as number;
      for (const contiguous of [true, false]) {
        expectSameSelection(
          painting.colorSelection(x, y, tolerance, contiguous, false),
          selectionFromColor(pixels, width, height, x, y, tolerance, contiguous),
          `pick ${round} ${contiguous}`,
        );
      }
      expectSameSelection(
        painting.paintSelection(layer.id),
        selectionFromAlpha(pixels, width, height),
        `paint ${round}`,
      );
      const everything = new Uint8ClampedArray(width * height * 4);
      painting.composite(painting.bounds, everything, false);
      expectSameSelection(
        painting.colorSelection(x, y, tolerance, true, true),
        selectionFromColor(everything, width, height, x, y, tolerance, true),
        `pick all ${round}`,
      );
    }
  });
});
