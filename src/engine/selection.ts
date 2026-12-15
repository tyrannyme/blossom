import {
  flatSource,
  floodSource,
  matchSource,
  readPixel,
  type PixelSource,
  type Region,
} from "./fill";
import { intersectRect, unionRect, type Rect } from "./geometry";
import { TILE_SIZE, type TileMap } from "./tiles";

/**
 * Which pixels edits may touch, as coverage from 0 to 255 over `bounds`. Soft edges are what keep a
 * selected area from looking cut out. It is immutable, so undo history can hold references to it.
 */
export interface Selection {
  readonly bounds: Rect;
  readonly mask: Uint8Array;
}

export type SelectionMode = "new" | "add" | "subtract";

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

/** Past this a coordinate is not on any painting, and the arithmetic below stops being exact. */
const SANE_COORDINATE = 2 ** 30;
/** What a pixel covered by this many of its scanlines comes to, with no partly covered ones. */
const WHOLE_SCANS = Uint8Array.from({ length: SUBSCANS + 1 }, (_, scans) =>
  Math.round((scans / SUBSCANS) * 255),
);

/** Fills a closed polygon, given as flat x, y pairs. A lasso that crosses itself stays filled. */
export function selectionFromPolygon(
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
  const sane =
    minimumX > -SANE_COORDINATE &&
    maximumX < SANE_COORDINATE &&
    minimumY > -SANE_COORDINATE &&
    maximumY < SANE_COORDINATE;
  const mask = sane ? rasterize(points, count, bounds) : rasterizeSlowly(points, count, bounds);
  return trim({ bounds, mask });
}

/**
 * Coverage of a polygon over `bounds`, from four scanlines through every pixel. Only the edges a
 * scanline can cross are looked at, and they stay in order from one scanline to the next. A pixel
 * that every span either misses or covers whole is filled in runs, by counting. A pixel some span
 * ends in gets every span added in turn, in the same order and precision as `rasterizeSlowly`, so
 * both give the same bytes.
 */
function rasterize(points: readonly number[], count: number, bounds: Rect): Uint8Array {
  const { width, height } = bounds;
  const mask = new Uint8Array(width * height);
  // Edges that go anywhere vertically, by where they start.
  const order: number[] = [];
  const edgeTop = new Float64Array(count);
  for (let index = 0; index < count; index += 1) {
    const y0 = points[index * 2 + 1] as number;
    const y1 = points[((index + 1) % count) * 2 + 1] as number;
    if (y0 === y1) continue;
    edgeTop[index] = Math.min(y0, y1);
    order.push(index);
  }
  order.sort((a, b) => (edgeTop[a] as number) - (edgeTop[b] as number));
  let nextEdge = 0;
  // The edges the current scanline might cross, left to right as of the last one.
  let live = new Int32Array(64);
  let crossing = new Float64Array(64);
  let liveCount = 0;

  // One row's spans: where each starts and ends, and the first and last pixel it touches.
  let spanStart = new Float64Array(64);
  let spanEnd = new Float64Array(64);
  let spanFirst = new Int32Array(64);
  let spanLast = new Int32Array(64);
  let partial = new Int32Array(128);
  let events = new Int32Array(128);
  const row = new Float32Array(width);

  for (let y = 0; y < height; y += 1) {
    let spans = 0;
    for (let sub = 0; sub < SUBSCANS; sub += 1) {
      const scan = bounds.y + y + (sub + 0.5) / SUBSCANS;
      while (nextEdge < order.length && (edgeTop[order[nextEdge] as number] as number) <= scan) {
        if (liveCount === live.length) {
          live = grownInts(live);
          crossing = grownFloats(crossing);
        }
        live[liveCount] = order[nextEdge] as number;
        liveCount += 1;
        nextEdge += 1;
      }
      let kept = 0;
      for (let index = 0; index < liveCount; index += 1) {
        const edge = live[index] as number;
        const next = (edge + 1) % count;
        const y0 = points[edge * 2 + 1] as number;
        const y1 = points[next * 2 + 1] as number;
        // An edge the scanline has passed is never crossed again.
        if (y0 <= scan && y1 <= scan) continue;
        const x0 = points[edge * 2] as number;
        const x1 = points[next * 2] as number;
        const x = x0 + ((scan - y0) / (y1 - y0)) * (x1 - x0);
        // Slide it left into place. The list was in order a moment ago, so this is rarely far.
        let slot = kept;
        while (slot > 0 && (crossing[slot - 1] as number) > x) {
          live[slot] = live[slot - 1] as number;
          crossing[slot] = crossing[slot - 1] as number;
          slot -= 1;
        }
        live[slot] = edge;
        crossing[slot] = x;
        kept += 1;
      }
      liveCount = kept;
      let winding = 0;
      for (let index = 0; index + 1 < liveCount; index += 1) {
        const edge = live[index] as number;
        const y0 = points[edge * 2 + 1] as number;
        const y1 = points[((edge + 1) % count) * 2 + 1] as number;
        winding += y1 > y0 ? 1 : -1;
        if (winding === 0) continue;
        const start = Math.max(0, (crossing[index] as number) - bounds.x);
        const end = Math.min(width, (crossing[index + 1] as number) - bounds.x);
        if (end <= start) continue;
        if (spans === spanStart.length) {
          spanStart = grownFloats(spanStart);
          spanEnd = grownFloats(spanEnd);
          spanFirst = grownInts(spanFirst);
          spanLast = grownInts(spanLast);
          partial = grownInts(partial);
          events = grownInts(events);
        }
        spanStart[spans] = start;
        spanEnd[spans] = end;
        spanFirst[spans] = Math.floor(start);
        spanLast[spans] = Math.min(width - 1, Math.ceil(end) - 1);
        spans += 1;
      }
    }
    if (spans === 0) continue;

    // Pixels a span starts or ends in are the only ones that can be partly covered.
    let partials = 0;
    let eventCount = 0;
    for (let span = 0; span < spans; span += 1) {
      const first = spanFirst[span] as number;
      const last = spanLast[span] as number;
      partial[partials] = first;
      partial[partials + 1] = last;
      partials += 2;
      if (last - first >= 2) {
        // Twice the column, plus one where a covered run starts, so that sorting puts them in order.
        events[eventCount] = (first + 1) * 2 + 1;
        events[eventCount + 1] = last * 2;
        eventCount += 2;
      }
    }
    const offset = y * width;
    if (eventCount > 0) {
      const sorted = events.subarray(0, eventCount).sort();
      let covering = 0;
      let from = 0;
      for (let index = 0; index < eventCount; index += 1) {
        const event = sorted[index] as number;
        const to = event >> 1;
        if (covering > 0 && to > from) {
          mask.fill(WHOLE_SCANS[covering] as number, offset + from, offset + to);
        }
        from = to;
        covering += (event & 1) === 1 ? 1 : -1;
      }
    }
    const edges = partial.subarray(0, partials).sort();
    let edgeCount = 0;
    for (let index = 0; index < partials; index += 1) {
      const x = edges[index] as number;
      if (edgeCount > 0 && edges[edgeCount - 1] === x) continue;
      edges[edgeCount] = x;
      edgeCount += 1;
      row[x] = 0;
    }
    for (let span = 0; span < spans; span += 1) {
      const start = spanStart[span] as number;
      const end = spanEnd[span] as number;
      const first = spanFirst[span] as number;
      const last = spanLast[span] as number;
      // The first of those pixels this span reaches, by halving, since a scribble has many.
      let index = 0;
      let beyond = edgeCount;
      while (index < beyond) {
        const middle = (index + beyond) >> 1;
        if ((edges[middle] as number) < first) index = middle + 1;
        else beyond = middle;
      }
      for (; index < edgeCount; index += 1) {
        const x = edges[index] as number;
        if (x > last) break;
        (row[x] as number) += Math.min(end, x + 1) - Math.max(start, x);
      }
    }
    for (let index = 0; index < edgeCount; index += 1) {
      const x = edges[index] as number;
      mask[offset + x] = Math.round(((row[x] as number) / SUBSCANS) * 255);
    }
  }
  return mask;
}

function grownInts(values: Int32Array): Int32Array<ArrayBuffer> {
  const grown = new Int32Array(values.length * 2);
  grown.set(values);
  return grown;
}

function grownFloats(values: Float64Array): Float64Array<ArrayBuffer> {
  const grown = new Float64Array(values.length * 2);
  grown.set(values);
  return grown;
}

/** Every edge against every scanline, for coordinates too wild for the quick way to stay exact. */
function rasterizeSlowly(points: readonly number[], count: number, bounds: Rect): Uint8Array {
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
  return mask;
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

export function selectAll(documentWidth: number, documentHeight: number): Selection {
  return {
    bounds: { x: 0, y: 0, width: documentWidth, height: documentHeight },
    mask: new Uint8Array(documentWidth * documentHeight).fill(255),
  };
}

export function coverageAt(selection: Selection, x: number, y: number): number {
  const { bounds, mask } = selection;
  const column = x - bounds.x;
  const row = y - bounds.y;
  if (column < 0 || row < 0 || column >= bounds.width || row >= bounds.height) return 0;
  return mask[row * bounds.width + column] as number;
}

/** Everything that was not selected. Selecting nothing and inverting selects everything. */
export function invertSelection(
  selection: Selection | null,
  documentWidth: number,
  documentHeight: number,
): Selection | null {
  const output = selectAll(documentWidth, documentHeight);
  if (selection === null) return output;
  const { bounds, mask } = selection;
  const inside =
    bounds.x >= 0 &&
    bounds.y >= 0 &&
    bounds.x + bounds.width <= documentWidth &&
    bounds.y + bounds.height <= documentHeight;
  if (!inside) {
    for (let y = 0; y < bounds.height; y += 1) {
      for (let x = 0; x < bounds.width; x += 1) {
        output.mask[(bounds.y + y) * documentWidth + bounds.x + x] =
          255 - (mask[y * bounds.width + x] as number);
      }
    }
    return trim(output);
  }
  // Four pixels at a time: taking a byte from 255 is flipping its bits.
  const from = new DataView(mask.buffer, mask.byteOffset, mask.byteLength);
  const to = new DataView(output.mask.buffer);
  const whole = bounds.width & ~3;
  for (let y = 0; y < bounds.height; y += 1) {
    const source = y * bounds.width;
    const target = (bounds.y + y) * documentWidth + bounds.x;
    for (let x = 0; x < whole; x += 4) to.setUint32(target + x, ~from.getUint32(source + x));
    for (let x = whole; x < bounds.width; x += 1) {
      output.mask[target + x] = 255 - (mask[source + x] as number);
    }
  }
  return trim(output);
}

export function combineSelections(
  current: Selection | null,
  next: Selection | null,
  mode: SelectionMode,
): Selection | null {
  if (mode === "new") return next;
  if (next === null || current === null) return mode === "add" ? (next ?? current) : current;
  const adding = mode === "add";
  const bounds = adding ? (unionRect(current.bounds, next.bounds) as Rect) : current.bounds;
  // Start from what is selected now. Only where the other selection has something does anything
  // need working out, and where just one of them has something the answer is that one.
  const mask = adding ? writeInto(current, bounds) : current.mask.slice();
  const shared = intersectRect(bounds, next.bounds);
  if (shared !== null) {
    for (let y = shared.y; y < shared.y + shared.height; y += 1) {
      let to = (y - bounds.y) * bounds.width + shared.x - bounds.x;
      let from = (y - next.bounds.y) * next.bounds.width + shared.x - next.bounds.x;
      for (const end = to + shared.width; to < end; to += 1, from += 1) {
        const b = next.mask[from] as number;
        if (b === 0) continue;
        const a = mask[to] as number;
        if (adding) mask[to] = a === 0 ? b : Math.round(255 - ((255 - a) * (255 - b)) / 255);
        else if (a !== 0) mask[to] = Math.round((a * (255 - b)) / 255);
      }
    }
  }
  return trim({ bounds, mask });
}

/** Scales premultiplied pixels covering `rect` by the selection, so nothing lands outside it. */
export function clipToSelection(pixels: Uint8ClampedArray, rect: Rect, selection: Selection): void {
  const { bounds, mask } = selection;
  // The columns of `rect` the selection reaches. Everything else in a row is simply cleared.
  const first = Math.max(0, Math.min(rect.width, bounds.x - rect.x));
  const end = Math.max(first, Math.min(rect.width, bounds.x + bounds.width - rect.x));
  for (let y = 0; y < rect.height; y += 1) {
    const start = y * rect.width * 4;
    const row = rect.y + y - bounds.y;
    if (row < 0 || row >= bounds.height || end === first) {
      pixels.fill(0, start, start + rect.width * 4);
      continue;
    }
    pixels.fill(0, start, start + first * 4);
    pixels.fill(0, start + end * 4, start + rect.width * 4);
    let from = row * bounds.width + rect.x + first - bounds.x;
    let at = start + first * 4;
    for (const stop = start + end * 4; at < stop; at += 4, from += 1) {
      const coverage = mask[from] as number;
      if (coverage === 255) continue;
      const scale = coverage / 255;
      pixels[at] = (pixels[at] as number) * scale;
      pixels[at + 1] = (pixels[at + 1] as number) * scale;
      pixels[at + 2] = (pixels[at + 2] as number) * scale;
      pixels[at + 3] = (pixels[at + 3] as number) * scale;
    }
  }
}

/** Shrinks to the selected pixels, or null if there are none. */
export function trim(selection: Selection): Selection | null {
  const { bounds, mask } = selection;
  const count = bounds.width * bounds.height;
  if (!(count > 0)) return null;
  // The first and last selected pixels give the top and bottom rows, and each row then only has
  // to be searched as far in as the best edge found so far.
  let first = 0;
  while (first < count && mask[first] === 0) first += 1;
  if (first === count) return null;
  let last = count - 1;
  while (mask[last] === 0) last -= 1;
  const top = Math.floor(first / bounds.width);
  const bottom = Math.floor(last / bounds.width);
  let left = bounds.width;
  let right = -1;
  for (let y = top; y <= bottom; y += 1) {
    const offset = y * bounds.width;
    for (let x = 0; x < left; x += 1) {
      if (mask[offset + x] !== 0) left = x;
    }
    for (let x = bounds.width - 1; x > right; x -= 1) {
      if (mask[offset + x] !== 0) right = x;
    }
  }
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

const RIGHT = 1;
const DOWN = 2;
const LEFT = 4;
const UP = 8;
/** The top bit of each of four bytes, which is set in exactly the bytes of 128 and over. */
const HIGH_BITS = 0x80808080 | 0;

/**
 * The outline as an SVG path in document coordinates. It walks the pixel edges with the selection on
 * its right, so it can never disagree with the mask that edits actually use.
 *
 * Every corner of the pixel grid remembers which ways an edge leaves it. Rows are read four pixels
 * at a time, and only the words where the selection starts or stops are looked at closely, so a
 * large selection costs little more than its edge.
 */
export function selectionOutline(selection: Selection): string {
  const { bounds, mask } = selection;
  const { width, height } = bounds;
  if (!(width > 0 && height > 0)) return "";
  const threshold = outlineThreshold(mask);
  // Inside is the top bit of a byte. That is already so when the outline runs at half coverage.
  let inside = mask;
  if (threshold !== OUTLINE_THRESHOLD) {
    inside = new Uint8Array(width * height);
    for (let index = 0; index < inside.length; index += 1) {
      if ((mask[index] as number) >= threshold) inside[index] = 255;
    }
  }
  const view = new DataView(inside.buffer, inside.byteOffset, inside.byteLength);
  const stride = width + 1;
  const leaving = new Uint8Array(stride * (height + 1));
  // Where each edge starts, in the order the edges are met. Loops are traced in this order.
  let starts = new Int32Array(1024);
  let startCount = 0;
  const addEdge = (vertex: number, direction: number) => {
    (leaving[vertex] as number) |= direction;
    if (startCount === starts.length) starts = grownInts(starts);
    starts[startCount] = vertex;
    startCount += 1;
  };
  const whole = width & ~3;
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    const hasAbove = y > 0;
    const hasBelow = y < height - 1;
    for (let x = 0; x < width;) {
      let end = x + 1;
      if (x < whole) {
        end = x + 4;
        const here = view.getUint32(row + x) & HIGH_BITS;
        if (here === 0) {
          x = end;
          continue;
        }
        // Four pixels with the selection all around them have no edge.
        if (
          here === HIGH_BITS &&
          hasAbove &&
          hasBelow &&
          (view.getUint32(row - width + x) & HIGH_BITS) === HIGH_BITS &&
          (view.getUint32(row + width + x) & HIGH_BITS) === HIGH_BITS &&
          x > 0 &&
          (inside[row + x - 1] as number) > 127 &&
          end < width &&
          (inside[row + end] as number) > 127
        ) {
          x = end;
          continue;
        }
      }
      for (; x < end; x += 1) {
        const at = row + x;
        if ((inside[at] as number) < 128) continue;
        const vertex = y * stride + x;
        if (!hasAbove || (inside[at - width] as number) < 128) addEdge(vertex, RIGHT);
        if (x === width - 1 || (inside[at + 1] as number) < 128) addEdge(vertex + 1, DOWN);
        if (!hasBelow || (inside[at + width] as number) < 128) {
          addEdge(vertex + stride + 1, LEFT);
        }
        if (x === 0 || (inside[at - 1] as number) < 128) addEdge(vertex + stride, UP);
      }
    }
  }

  const parts: string[] = [];
  for (let index = 0; index < startCount; index += 1) {
    const start = starts[index] as number;
    while (leaving[start] !== 0) {
      const startX = start % stride;
      const startY = Math.floor(start / stride);
      let x = startX;
      let y = startY;
      let at = start;
      // Whether each step runs up or down, to see where the path turns. Straight runs need only
      // their corners.
      let firstVertical = false;
      let vertical = false;
      let steps = 0;
      const corners: string[] = [];
      for (;;) {
        const ways = leaving[at] as number;
        if (ways === 0) break;
        // Where two edges leave one corner, the one found later is followed first.
        const way =
          (ways & RIGHT) !== 0
            ? RIGHT
            : (ways & DOWN) !== 0
              ? DOWN
              : (ways & LEFT) !== 0
                ? LEFT
                : UP;
        leaving[at] = ways & ~way;
        const turns = way === DOWN || way === UP;
        if (steps === 0) firstVertical = turns;
        else if (turns !== vertical) corners.push(`${bounds.x + x} ${bounds.y + y}`);
        vertical = turns;
        steps += 1;
        if (way === RIGHT) {
          x += 1;
          at += 1;
        } else if (way === DOWN) {
          y += 1;
          at += stride;
        } else if (way === LEFT) {
          x -= 1;
          at -= 1;
        } else {
          y -= 1;
          at -= stride;
        }
        if (at === start) break;
      }
      // The corner the loop started from comes first, if it is one.
      const lead =
        steps > 0 && vertical !== firstVertical
          ? [`${bounds.x + startX} ${bounds.y + startY}`]
          : [];
      const all = lead.concat(corners);
      parts.push(all.length === 0 ? " Z" : `M${all.join(" L")} Z`);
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

/** A curved marquee uses the same coverage rasterizer and logged polygon as a lasso. */
export function ellipsePolygon(x0: number, y0: number, x1: number, y1: number): number[] {
  if (![x0, y0, x1, y1].every(Number.isFinite)) return [];
  const rx = Math.abs(x1 - x0) / 2;
  const ry = Math.abs(y1 - y0) / 2;
  if (rx === 0 || ry === 0) return [];
  const cx = (x0 + x1) / 2;
  const cy = (y0 + y1) / 2;
  // Limit deviation from the true curve to a fraction of a document pixel.
  const steps = Math.max(32, Math.ceil(Math.PI * Math.sqrt(Math.max(rx, ry) * 8)));
  const points: number[] = [];
  for (let i = 0; i < steps; i += 1) {
    const angle = (i / steps) * Math.PI * 2;
    points.push(cx + rx * Math.cos(angle), cy + ry * Math.sin(angle));
  }
  return points;
}

/** Vertical edges of an outline, as x, top, bottom triples in document pixels. */
export type OutlineEdges = Float64Array;

/** Reads an outline back into the edges that decide what is inside it. */
export function parseOutline(path: string): OutlineEdges {
  const edges: number[] = [];
  for (const loop of path.split("Z")) {
    const values = (loop.match(/-?[\d.]+/g) ?? []).map(Number);
    for (let index = 0; index + 1 < values.length; index += 2) {
      const next = (index + 2) % values.length;
      const x0 = values[index] as number;
      const y0 = values[index + 1] as number;
      const x1 = values[next] as number;
      const y1 = values[next + 1] as number;
      if (x0 === x1) edges.push(x0, Math.min(y0, y1), Math.max(y0, y1));
    }
  }
  return Float64Array.from(edges);
}

/** Whether a document point falls inside the outline on screen, holes counting as outside. */
export function outlineContains(edges: OutlineEdges, x: number, y: number): boolean {
  let inside = false;
  for (let index = 0; index < edges.length; index += 3) {
    if (
      (edges[index] as number) > x &&
      (edges[index + 1] as number) <= y &&
      y < (edges[index + 2] as number)
    ) {
      inside = !inside;
    }
  }
  return inside;
}

/** Every pixel within `tolerance` of a color, connected to it or not, as a binary document mask. */
export function colorRegion(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  seed: readonly [number, number, number, number],
  tolerance: number,
): Uint8Array {
  const region = new Uint8Array(width * height);
  for (let index = 0; index < region.length; index += 1) {
    const at = index * 4;
    const difference = Math.max(
      Math.abs((pixels[at] as number) - seed[0]),
      Math.abs((pixels[at + 1] as number) - seed[1]),
      Math.abs((pixels[at + 2] as number) - seed[2]),
      Math.abs((pixels[at + 3] as number) - seed[3]),
    );
    if (difference <= tolerance) region[index] = 255;
  }
  return region;
}

/**
 * Selects the color under a point. Pixels just past the tolerance beside the region are partly
 * selected by how close they are, so painted-over antialiasing does not leave a jagged fringe.
 */
export function selectionFromColor(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  x: number,
  y: number,
  tolerance: number,
  contiguous: boolean,
): Selection | null {
  return selectionFromSource(flatSource(pixels, width, height), x, y, tolerance, contiguous);
}

/** The same, reading a flat image or a layer's own tiles. */
export function selectionFromSource(
  source: PixelSource,
  x: number,
  y: number,
  tolerance: number,
  contiguous: boolean,
): Selection | null {
  const column = Math.floor(x);
  const row = Math.floor(y);
  // Written this way round so that a point that is not a number is refused too.
  if (!(column >= 0 && row >= 0 && column < source.width && row < source.height)) return null;
  // Nothing is within a tolerance below zero, not even the pixel itself.
  if (!(tolerance >= 0)) return null;
  const seed = new Uint8ClampedArray(4);
  readPixel(source, column, row, seed);
  const region = contiguous
    ? floodSource(source, column, row, tolerance)
    : matchSource(source, seed, tolerance);
  if (region === null) return null;
  return trim(softenRim(region, source, seed, tolerance));
}

/**
 * A region as a selection, with the pixels right beside it partly selected by how close their
 * color is. Only words of the region with something in or next to them can hold such a pixel, so
 * the open middle and the empty surroundings are skipped four pixels at a time.
 */
function softenRim(
  region: Region,
  source: PixelSource,
  seed: Uint8ClampedArray,
  tolerance: number,
): Selection {
  const { map, stride } = region;
  // An exact match asked for exactly that, with nothing partly selected around it.
  const rim = tolerance === 0 ? 0 : 1;
  const x0 = Math.max(0, region.left - rim);
  const y0 = Math.max(0, region.top - rim);
  const x1 = Math.min(source.width - 1, region.right + rim);
  const y1 = Math.min(source.height - 1, region.bottom + rim);
  const width = x1 - x0 + 1;
  const mask = new Uint8Array(width * (y1 - y0 + 1));
  for (let y = region.top; y <= region.bottom; y += 1) {
    mask.set(
      map.subarray(y * stride + region.left, y * stride + region.right + 1),
      (y - y0) * width + region.left - x0,
    );
  }
  const bounds = { x: x0, y: y0, width, height: y1 - y0 + 1 };
  if (rim === 0) return { bounds, mask };

  const words = new Uint32Array(map.buffer);
  const rowWords = stride >> 2;
  const firstWord = x0 >> 2;
  const lastWord = x1 >> 2;
  const pixel = new Uint8ClampedArray(4);
  for (let y = y0; y <= y1; y += 1) {
    const current = y * rowWords;
    const hasAbove = y > 0;
    const hasBelow = y < source.height - 1;
    // Whether a word, or the one above or below it, has any of the region in it.
    const near = (word: number) =>
      (words[current + word] as number) |
      (hasAbove ? (words[current - rowWords + word] as number) : 0) |
      (hasBelow ? (words[current + rowWords + word] as number) : 0);
    let before = 0;
    let here = near(firstWord);
    for (let word = firstWord; word <= lastWord; word += 1) {
      if (words[current + word] === 0xffffffff) {
        // Deep in the region there is nothing to do but find where this run of it stops.
        while (word < lastWord && words[current + word + 1] === 0xffffffff) word += 1;
        before = -1;
        here = word < lastWord ? near(word + 1) : 0;
        continue;
      }
      const after = word < lastWord ? near(word + 1) : 0;
      if ((before | here | after) !== 0) {
        const last = Math.min(x1, word * 4 + 3);
        for (let x = Math.max(x0, word * 4); x <= last; x += 1) {
          const at = y * stride + x;
          if (map[at] !== 0) continue;
          let beside = (x > 0 && map[at - 1] !== 0) || map[at + 1] !== 0;
          if (!beside && hasAbove) {
            const up = at - stride;
            beside = (x > 0 && map[up - 1] !== 0) || map[up] !== 0 || map[up + 1] !== 0;
          }
          if (!beside && hasBelow) {
            const down = at + stride;
            beside = (x > 0 && map[down - 1] !== 0) || map[down] !== 0 || map[down + 1] !== 0;
          }
          if (!beside) continue;
          readPixel(source, x, y, pixel);
          const over =
            Math.max(
              Math.abs((pixel[0] as number) - (seed[0] as number)),
              Math.abs((pixel[1] as number) - (seed[1] as number)),
              Math.abs((pixel[2] as number) - (seed[2] as number)),
              Math.abs((pixel[3] as number) - (seed[3] as number)),
            ) - tolerance;
          mask[(y - y0) * width + x - x0] = Math.round(
            255 * Math.max(0, 1 - over / WAND_EDGE_LEVELS),
          );
        }
      }
      before = here;
      here = after;
    }
  }
  return { bounds, mask };
}

/** The paint on a layer as a selection, taken from its alpha, so its soft edges stay soft. */
export function selectionFromAlpha(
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

/** The same, read straight from a layer's tiles, so only the painted part is ever looked at. */
export function selectionFromPaint(
  tiles: TileMap,
  width: number,
  height: number,
): Selection | null {
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const key of tiles.keys()) {
    const column = key % 65536;
    const row = Math.floor(key / 65536);
    if (column * TILE_SIZE >= width || row * TILE_SIZE >= height) continue;
    left = Math.min(left, column * TILE_SIZE);
    top = Math.min(top, row * TILE_SIZE);
    right = Math.max(right, Math.min(width, (column + 1) * TILE_SIZE));
    bottom = Math.max(bottom, Math.min(height, (row + 1) * TILE_SIZE));
  }
  if (right < left) return null;
  const boxWidth = right - left;
  const mask = new Uint8Array(boxWidth * (bottom - top));
  for (const [key, tile] of tiles) {
    const originX = (key % 65536) * TILE_SIZE;
    const originY = Math.floor(key / 65536) * TILE_SIZE;
    if (originX >= width || originY >= height) continue;
    const columns = Math.min(width, originX + TILE_SIZE) - originX;
    const rows = Math.min(height, originY + TILE_SIZE) - originY;
    for (let y = 0; y < rows; y += 1) {
      let from = y * TILE_SIZE * 4 + 3;
      let to = (originY + y - top) * boxWidth + originX - left;
      for (const end = to + columns; to < end; to += 1, from += 4) mask[to] = tile[from] as number;
    }
  }
  return trim({ bounds: { x: left, y: top, width: boxWidth, height: bottom - top }, mask });
}

/** Moves the marquee by whole pixels, losing anything pushed off the painting. */
export function translateSelection(
  selection: Selection,
  dx: number,
  dy: number,
  documentWidth: number,
  documentHeight: number,
): Selection | null {
  if (dx === 0 && dy === 0) return selection;
  const { bounds, mask } = selection;
  const moved = {
    x: bounds.x + dx,
    y: bounds.y + dy,
    width: bounds.width,
    height: bounds.height,
  };
  const kept = intersectRect(moved, { x: 0, y: 0, width: documentWidth, height: documentHeight });
  if (kept === null) return null;
  const output = new Uint8Array(kept.width * kept.height);
  for (let y = 0; y < kept.height; y += 1) {
    const from = (kept.y - moved.y + y) * bounds.width + kept.x - moved.x;
    output.set(mask.subarray(from, from + kept.width), y * kept.width);
  }
  return trim({ bounds: kept, mask: output });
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

/** The side of the squares a blur keeps notes on. Sixteen keeps the notes small and the squares useful. */
const BLOCK = 16;
const BLOCK_SHIFT = 4;
/** What a square holds: nothing anywhere, 255 everywhere, or a mixture. */
const EMPTY = 0;
const FULL = 1;
const MIXED = 2;
/** 255 as the bits of a 32-bit float. */
const FULL_BITS = 0x437f0000;

/** Softens the edge with a blur. Where the selection meets the painting's edge it stays solid. */
export function featherSelection(
  selection: Selection,
  radius: number,
  documentWidth: number,
  documentHeight: number,
): Selection | null {
  if (radius <= 0) return selection;
  const sigma = radius * FEATHER_SIGMA_PER_RADIUS;
  const rect = padded(selection.bounds, Math.ceil(radius * 2.6) + 2, documentWidth, documentHeight);
  const source = writeInto(selection, rect);
  const { width, height } = rect;
  const blocksWide = (width + BLOCK - 1) >> BLOCK_SHIFT;
  const blocksHigh = (height + BLOCK - 1) >> BLOCK_SHIFT;

  // Most of a selection is flat: fully selected inside, nothing outside. A box blur leaves a flat
  // stretch exactly as it was, so the blur keeps a note per square of what it holds and only does
  // arithmetic near the edge. Wherever it does, it is the same sums in the same order as ever.
  const data = new Float32Array(width * height);
  const flags = new Uint8Array(blocksWide * blocksHigh);
  const bytes = new DataView(source.buffer);
  for (let blockY = 0; blockY < blocksHigh; blockY += 1) {
    const top = blockY * BLOCK;
    const bottom = Math.min(height, top + BLOCK);
    const flagRow = blockY * blocksWide;
    for (let blockX = 0; blockX < blocksWide; blockX += 1) {
      const left = blockX * BLOCK;
      const right = Math.min(width, left + BLOCK);
      const first = source[top * width + left] as number;
      let flag = first === 0 ? EMPTY : first === 255 ? FULL : MIXED;
      if (flag !== MIXED && right - left === BLOCK) {
        // A whole square is sixteen bytes a row, read as four numbers that must all be the same.
        const same = first === 0 ? 0 : -1;
        for (let y = top; y < bottom && flag !== MIXED; y += 1) {
          const at = y * width + left;
          if (
            bytes.getInt32(at) !== same ||
            bytes.getInt32(at + 4) !== same ||
            bytes.getInt32(at + 8) !== same ||
            bytes.getInt32(at + 12) !== same
          ) {
            flag = MIXED;
          }
        }
      } else {
        for (let y = top; y < bottom && flag !== MIXED; y += 1) {
          const end = y * width + right;
          for (let at = y * width + left; at < end; at += 1) {
            if (source[at] !== first) {
              flag = MIXED;
              break;
            }
          }
        }
      }
      flags[flagRow + blockX] = flag;
    }
    // Fill in the numbers a band at a time, so a run of full squares is written in one go per row.
    for (let blockX = 0; blockX < blocksWide;) {
      const flag = flags[flagRow + blockX];
      let end = blockX + 1;
      while (end < blocksWide && flags[flagRow + end] === flag) end += 1;
      const left = blockX * BLOCK;
      const right = Math.min(width, end * BLOCK);
      blockX = end;
      if (flag === EMPTY) continue;
      for (let y = top; y < bottom; y += 1) {
        const stop = y * width + right;
        if (flag === FULL) {
          data.fill(255, y * width + left, stop);
          continue;
        }
        for (let at = y * width + left; at < stop; at += 1) data[at] = source[at] as number;
      }
    }
  }

  const spare = new Float32Array(width * height);
  const spareFlags = new Uint8Array(flags.length);
  for (const boxWidth of boxWidths(sigma)) {
    if (boxWidth >> 1 === 0) continue;
    blurRows(data, spare, flags, spareFlags, width, height, boxWidth);
    blurColumns(spare, data, spareFlags, flags, width, height, boxWidth);
  }

  const mask = source.fill(0);
  for (let blockY = 0; blockY < blocksHigh; blockY += 1) {
    const top = blockY * BLOCK;
    const bottom = Math.min(height, top + BLOCK);
    const flagRow = blockY * blocksWide;
    for (let blockX = 0; blockX < blocksWide;) {
      const flag = flags[flagRow + blockX];
      let end = blockX + 1;
      while (end < blocksWide && flags[flagRow + end] === flag) end += 1;
      const left = blockX * BLOCK;
      const right = Math.min(width, end * BLOCK);
      blockX = end;
      if (flag === EMPTY) continue;
      for (let y = top; y < bottom; y += 1) {
        const stop = y * width + right;
        if (flag === FULL) {
          mask.fill(255, y * width + left, stop);
          continue;
        }
        for (let at = y * width + left; at < stop; at += 1) {
          mask[at] = Math.round(data[at] as number);
        }
      }
    }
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

/**
 * A box blur along every row, from `source` into `target`. Each row keeps a running sum of the
 * pixels under the box, repeating the row's ends past them.
 *
 * While the pixel entering the box and the one leaving it are the same number, the sum does not
 * move and neither does the answer. That holds all along a run of squares known to be flat, so the
 * first answer there is repeated to the end of it and the sum picked up again unchanged.
 */
function blurRows(
  source: Float32Array,
  target: Float32Array,
  sourceFlags: Uint8Array,
  targetFlags: Uint8Array,
  width: number,
  height: number,
  boxWidth: number,
): void {
  const reach = boxWidth >> 1;
  const blocksWide = (width + BLOCK - 1) >> BLOCK_SHIFT;
  const blocksHigh = (height + BLOCK - 1) >> BLOCK_SHIFT;
  // Flat runs worth skipping in the current band of rows: the columns whose answers repeat, what
  // the run holds, and whether every row so far repeated exactly that.
  const runFrom: number[] = [];
  const runTo: number[] = [];
  const runFlag: number[] = [];
  const runExact: boolean[] = [];
  const last = width - 1;
  for (let blockY = 0; blockY < blocksHigh; blockY += 1) {
    const flagRow = blockY * blocksWide;
    runFrom.length = 0;
    runTo.length = 0;
    runFlag.length = 0;
    runExact.length = 0;
    for (let blockX = 0; blockX < blocksWide;) {
      const flag = sourceFlags[flagRow + blockX] as number;
      let end = blockX + 1;
      if (flag !== MIXED) {
        while (end < blocksWide && sourceFlags[flagRow + end] === flag) end += 1;
        const left = blockX * BLOCK;
        const right = Math.min(width, end * BLOCK);
        // The box has to sit wholly inside the run, unless the run reaches the end of the row,
        // where the box only sees the last pixel repeated.
        const from = left === 0 ? 0 : left + reach;
        const to = right === width ? last : right - reach - 2;
        if (to > from) {
          runFrom.push(from);
          runTo.push(to);
          runFlag.push(flag);
          runExact.push(true);
        }
      }
      blockX = end;
    }
    targetFlags.fill(MIXED, flagRow, flagRow + blocksWide);
    const bottom = Math.min(height, (blockY + 1) * BLOCK);
    for (let y = blockY * BLOCK; y < bottom; y += 1) {
      const row = y * width;
      let sum = (reach + 1) * (source[row] as number);
      for (let index = 1; index <= reach; index += 1) {
        sum += source[row + Math.min(index, last)] as number;
      }
      let index = 0;
      for (let run = 0; run <= runFrom.length; run += 1) {
        const stop = run < runFrom.length ? (runFrom[run] as number) : width;
        for (; index < stop; index += 1) {
          target[row + index] = sum / boxWidth;
          sum +=
            (source[row + Math.min(index + reach + 1, last)] as number) -
            (source[row + Math.max(index - reach, 0)] as number);
        }
        if (run === runFrom.length) break;
        const to = runTo[run] as number;
        target[row + index] = sum / boxWidth;
        const repeated = target[row + index] as number;
        target.fill(repeated, row + index + 1, row + to + 1);
        if (repeated !== (runFlag[run] === FULL ? 255 : 0)) runExact[run] = false;
        index = to + 1;
      }
    }
    for (let run = 0; run < runFrom.length; run += 1) {
      if (runExact[run] !== true) continue;
      const from = runFrom[run] as number;
      const to = runTo[run] as number;
      // Only squares wholly inside the repeated stretch are known to be flat.
      const firstBlock = (from + BLOCK - 1) >> BLOCK_SHIFT;
      for (let blockX = firstBlock; blockX < blocksWide; blockX += 1) {
        if (Math.min(width, (blockX + 1) * BLOCK) - 1 > to) break;
        targetFlags[flagRow + blockX] = runFlag[run] as number;
      }
    }
  }
}

/**
 * A box blur down every column, from `source` into `target`, done a row at a time so memory is
 * read in order. Every column keeps its own running sum, and gets the same additions in the same
 * order as if it were blurred alone.
 *
 * A column's sum only moves when the pixel entering its box differs from the one leaving. Where
 * both rows are in squares known to be flat and alike, nothing moves, so the row above is copied
 * down instead of being worked out again.
 */
function blurColumns(
  source: Float32Array,
  target: Float32Array,
  sourceFlags: Uint8Array,
  targetFlags: Uint8Array,
  width: number,
  height: number,
  boxWidth: number,
): void {
  const reach = boxWidth >> 1;
  const blocksWide = (width + BLOCK - 1) >> BLOCK_SHIFT;
  const last = height - 1;
  const sums = new Float64Array(width);
  for (let x = 0; x < width; x += 1) sums[x] = (reach + 1) * (source[x] as number);
  for (let index = 1; index <= reach; index += 1) {
    const row = Math.min(index, last) * width;
    for (let x = 0; x < width; x += 1) (sums[x] as number) += source[row + x] as number;
  }
  const targetBits = new Uint32Array(target.buffer);
  // The stretches of columns whose sums move at the current row. Everything between them stays.
  const movingFrom: number[] = [];
  const movingTo: number[] = [];
  let enteringBand = -1;
  let leavingBand = -1;
  // Squares in the current band of rows that some row changed, so cannot be a copy of its first.
  const changed = new Uint8Array(blocksWide);
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    // This row's answers: worked out where the sums just moved, copied from above where not.
    let still = 0;
    for (let run = 0; run <= movingFrom.length; run += 1) {
      const from = run < movingFrom.length ? (movingFrom[run] as number) : width;
      if (y === 0) break;
      if (from > still) target.copyWithin(row + still, row - width + still, row - width + from);
      if (run === movingFrom.length) break;
      const to = movingTo[run] as number;
      for (let x = from; x < to; x += 1) target[row + x] = (sums[x] as number) / boxWidth;
      still = to;
    }
    if (y === 0) {
      for (let x = 0; x < width; x += 1) target[x] = (sums[x] as number) / boxWidth;
    }

    if ((y & (BLOCK - 1)) === BLOCK - 1 || y === last) {
      // The band is done. A square no row changed is as flat as its first row.
      const band = y >> BLOCK_SHIFT;
      const first = band * BLOCK * width;
      for (let blockX = 0; blockX < blocksWide; blockX += 1) {
        let flag = MIXED;
        if (changed[blockX] === 0) {
          const from = first + blockX * BLOCK;
          const to = first + Math.min(width, (blockX + 1) * BLOCK);
          const bits = targetBits[from] as number;
          flag = bits === 0 ? EMPTY : bits === FULL_BITS ? FULL : MIXED;
          for (let at = from + 1; at < to && flag !== MIXED; at += 1) {
            if (targetBits[at] !== bits) flag = MIXED;
          }
        }
        targetFlags[band * blocksWide + blockX] = flag;
      }
      changed.fill(0);
    }

    const entering = Math.min(y + reach + 1, last);
    const leaving = Math.max(y - reach, 0);
    if (entering >> BLOCK_SHIFT !== enteringBand || leaving >> BLOCK_SHIFT !== leavingBand) {
      enteringBand = entering >> BLOCK_SHIFT;
      leavingBand = leaving >> BLOCK_SHIFT;
      movingFrom.length = 0;
      movingTo.length = 0;
      const enteringFlags = enteringBand * blocksWide;
      const leavingFlags = leavingBand * blocksWide;
      for (let blockX = 0; blockX < blocksWide; blockX += 1) {
        const flag = sourceFlags[enteringFlags + blockX];
        if (flag !== MIXED && flag === sourceFlags[leavingFlags + blockX]) continue;
        const from = blockX * BLOCK;
        const to = Math.min(width, from + BLOCK);
        if (movingTo.length > 0 && movingTo[movingTo.length - 1] === from) {
          movingTo[movingTo.length - 1] = to;
        } else {
          movingFrom.push(from);
          movingTo.push(to);
        }
      }
    }
    const enteringRow = entering * width;
    const leavingRow = leaving * width;
    // A change now shows in the next row, which only matters to this band if it is still in it.
    const sameBand = ((y + 1) & (BLOCK - 1)) !== 0;
    for (let run = 0; run < movingFrom.length; run += 1) {
      const from = movingFrom[run] as number;
      const to = movingTo[run] as number;
      for (let x = from; x < to; x += 1) {
        (sums[x] as number) +=
          (source[enteringRow + x] as number) - (source[leavingRow + x] as number);
      }
      if (sameBand) changed.fill(1, from >> BLOCK_SHIFT, (to + BLOCK - 1) >> BLOCK_SHIFT);
    }
  }
}

/**
 * Grows the selection outward by `amount` pixels, or shrinks it inward when negative, keeping the
 * edge as soft as it already was. Reaching the edge of the painting is not an edge of the selection,
 * so shrinking never leaves an unselected strip along it.
 */
export function growSelection(
  selection: Selection,
  amount: number,
  documentWidth: number,
  documentHeight: number,
): Selection | null {
  if (amount === 0) return selection;
  const rect = padded(selection.bounds, Math.abs(amount) + 1, documentWidth, documentHeight);
  const mask = writeInto(selection, rect);
  const threshold = outlineThreshold(selection.mask);
  if (Number.isInteger(amount) && rect.width > 0 && rect.height > 0) {
    const grown = growNearEdge(selection, mask, rect, threshold, amount);
    if (grown !== undefined) return grown;
  }
  return growEverywhere(selection, mask, rect, threshold, amount);
}

/** How far from the edge the quick way will measure before leaving it to the thorough one. */
const FARTHEST_BAND = 512;
/** A row number further away than any painting is tall. */
const NOWHERE = 1 << 29;
/** What a square of the mask holds: only unselected pixels, only selected ones, or both. */
const ALL_OUT = 0;
const ALL_IN = 1;
const BOTH = 2;

/**
 * Growing a selection needs every pixel's distance from the edge, but only pixels near the edge
 * end up partly selected. Far outside the answer is nothing, and far inside it is everything. So
 * this measures exact distances only within `reach` pixels of the edge, and then checks that what
 * it skipped really could not have mattered:
 *
 * - no pixel left unmeasured outside is even slightly selected, so the typical coverage out there
 *   is nothing at any distance,
 * - the typical coverage has reached full within the measured band inside, so further in it can
 *   only stay full,
 * - and after moving the edge by `amount`, pixels beyond the band still land where the answer is
 *   flat.
 *
 * When every check holds the result is the same, byte for byte, as measuring everything. When one
 * fails it tries a wider band, and gives up on a very wide one, returning undefined.
 */
function growNearEdge(
  selection: Selection,
  mask: Uint8Array,
  rect: Rect,
  threshold: number,
  amount: number,
): Selection | null | undefined {
  const { width, height } = rect;
  const count = width * height;
  const blocksWide = (width + BLOCK - 1) >> BLOCK_SHIFT;
  const blocksHigh = (height + BLOCK - 1) >> BLOCK_SHIFT;
  // Which side of the edge every pixel is on, and what every square holds.
  const side = new Uint8Array(count);
  const kinds = new Uint8Array(blocksWide * blocksHigh);
  // Squares with a pixel that is outside the edge but still slightly selected.
  const faint = new Uint8Array(kinds.length);
  const bytes = new DataView(mask.buffer);
  let anyOutside = false;
  for (let blockY = 0; blockY < blocksHigh; blockY += 1) {
    const top = blockY * BLOCK;
    const bottom = Math.min(height, top + BLOCK);
    for (let blockX = 0; blockX < blocksWide; blockX += 1) {
      const left = blockX * BLOCK;
      const right = Math.min(width, left + BLOCK);
      const block = blockY * blocksWide + blockX;
      const first = mask[top * width + left] as number;
      if ((first === 0 || first === 255) && right - left === BLOCK) {
        // Most squares are plainly empty or plainly full, which sixteen bytes a row show at once.
        const same = first === 0 ? 0 : -1;
        let flat = true;
        for (let y = top; y < bottom && flat; y += 1) {
          const at = y * width + left;
          flat =
            bytes.getInt32(at) === same &&
            bytes.getInt32(at + 4) === same &&
            bytes.getInt32(at + 8) === same &&
            bytes.getInt32(at + 12) === same;
        }
        if (flat) {
          if (first === 0) anyOutside = true;
          else kinds[block] = ALL_IN;
          continue;
        }
      }
      let inside = 0;
      for (let y = top; y < bottom; y += 1) {
        const end = y * width + right;
        for (let at = y * width + left; at < end; at += 1) {
          const value = mask[at] as number;
          if (value >= threshold) {
            side[at] = 1;
            inside += 1;
          } else if (value !== 0) faint[block] = 1;
        }
      }
      const pixels = (bottom - top) * (right - left);
      kinds[block] = inside === 0 ? ALL_OUT : inside === pixels ? ALL_IN : BOTH;
      if (inside !== pixels) anyOutside = true;
    }
    // Full squares come in long runs, and each run is one stretch of every row in the band.
    const band = blockY * blocksWide;
    for (let blockX = 0; blockX < blocksWide; blockX += 1) {
      if (kinds[band + blockX] !== ALL_IN) continue;
      const left = blockX * BLOCK;
      while (blockX + 1 < blocksWide && kinds[band + blockX + 1] === ALL_IN) blockX += 1;
      const right = Math.min(width, (blockX + 1) * BLOCK);
      for (let y = top; y < bottom; y += 1) side.fill(1, y * width + left, y * width + right);
    }
  }
  // Nothing is outside the selection, so there is no edge anywhere to move.
  if (!anyOutside) return selection;

  const limit = width + height + Math.abs(amount) + 2;
  const hasInside = kinds.map((kind) => (kind === ALL_OUT ? 0 : 1));
  const hasOutside = kinds.map((kind) => (kind === ALL_IN ? 0 : 1));
  const signed = new Float32Array(count);
  const histogram = new Uint32Array(PROFILE_BINS * 256);
  const profile = new Float32Array(PROFILE_BINS);
  const work: Measuring = {
    mask,
    side,
    kinds,
    width,
    height,
    limit,
    signed,
    histogram,
    below: new Uint16Array(count),
    nearest: new Int32Array(width),
    liveAt: new Int32Array(width),
    liveValue: new Float64Array(width),
    hull: new Int32Array(width),
    edges: new Float64Array(width + 1),
  };

  for (let reach = Math.abs(amount) + 4; reach <= FARTHEST_BAND && reach <= limit;) {
    const spread = Math.ceil(reach / BLOCK);
    // Squares with pixels close enough to the edge to need measuring, outside it and inside it.
    const nearInside = spreadBlocks(hasInside, blocksWide, blocksHigh, spread);
    const nearOutside = spreadBlocks(hasOutside, blocksWide, blocksHigh, spread);
    const measureOutside = nearInside.map((near, block) => near & (hasOutside[block] as number));
    const measureInside = nearOutside.map((near, block) => near & (hasInside[block] as number));
    let trusted = true;
    let farOutside = false;
    let farInside = false;
    for (let block = 0; block < kinds.length && trusted; block += 1) {
      if (hasOutside[block] === 1 && measureOutside[block] === 0) {
        farOutside = true;
        if (faint[block] === 1) trusted = false;
      }
      if (hasInside[block] === 1 && measureInside[block] === 0) farInside = true;
    }
    histogram.fill(0);

    for (const target of [0, 1]) {
      if (!trusted) break;
      const found = measureSide(work, target, target === 0 ? measureOutside : measureInside, reach);
      if ((found & UNTRUSTED) !== 0) trusted = false;
      if ((found & FAR_SEEN) !== 0 && target === 0) farOutside = true;
      if ((found & FAR_SEEN) !== 0 && target === 1) farInside = true;
    }
    if (trusted) {
      buildProfile(histogram, profile);
      // Past the band inside, the typical coverage must already be all it will ever be, and a
      // pixel moved by `amount` from there must land where it is.
      if (farInside) {
        const lands = Math.max(0, Math.min(PROFILE_BINS - 2, PROFILE_REACH - 1 + reach + amount));
        trusted =
          profile[PROFILE_REACH + reach - 2] === 255 &&
          profile[lands] === profile[PROFILE_BINS - 1];
      }
      // Past the band outside, a pixel moved by `amount` must still land where there is nothing.
      if (trusted && farOutside) {
        const lands = Math.max(0, Math.min(PROFILE_BINS - 2, PROFILE_REACH + amount - reach));
        trusted = profile[lands + 1] === 0;
      }
    }
    if (!trusted) {
      reach = reach * 2 + 8;
      continue;
    }

    const full = profile[PROFILE_BINS - 1] as number;
    const output = new Uint8Array(count);
    for (let blockY = 0; blockY < blocksHigh; blockY += 1) {
      const top = blockY * BLOCK;
      const bottom = Math.min(height, top + BLOCK);
      const band = blockY * blocksWide;
      for (let blockX = 0; blockX < blocksWide; blockX += 1) {
        const kind = kinds[band + blockX];
        // Too far outside to be selected at all.
        if (kind === ALL_OUT && measureOutside[band + blockX] === 0) continue;
        const left = blockX * BLOCK;
        if (kind === ALL_IN && measureInside[band + blockX] === 0) {
          // Too far inside to be anything but selected, usually for many squares in a row.
          while (
            blockX + 1 < blocksWide &&
            kinds[band + blockX + 1] === ALL_IN &&
            measureInside[band + blockX + 1] === 0
          ) {
            blockX += 1;
          }
          const right = Math.min(width, (blockX + 1) * BLOCK);
          for (let y = top; y < bottom; y += 1)
            output.fill(full, y * width + left, y * width + right);
          continue;
        }
        const right = Math.min(width, left + BLOCK);
        for (let y = top; y < bottom; y += 1) {
          const end = y * width + right;
          for (let at = y * width + left; at < end; at += 1) {
            const distance = signed[at] as number;
            if (distance === -Infinity) continue;
            if (distance === Infinity) {
              output[at] = full;
              continue;
            }
            const moved = distance + amount - 0.5;
            const whole = Math.floor(moved);
            const fraction = moved - whole;
            const bin = Math.max(0, Math.min(PROFILE_BINS - 2, profileBin(whole)));
            output[at] = Math.round(
              (profile[bin] as number) * (1 - fraction) + (profile[bin + 1] as number) * fraction,
            );
          }
        }
      }
    }
    return trim({ bounds: rect, mask: output });
  }
  return undefined;
}

/** Everything measuring one side of an edge reads and writes. */
interface Measuring {
  readonly mask: Uint8Array;
  readonly side: Uint8Array;
  readonly kinds: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly limit: number;
  /** Signed distance from the edge for every measured pixel, or an infinity for one too far. */
  readonly signed: Float32Array;
  readonly histogram: Uint32Array;
  readonly below: Uint16Array;
  readonly nearest: Int32Array;
  readonly liveAt: Int32Array;
  readonly liveValue: Float64Array;
  readonly hull: Int32Array;
  readonly edges: Float64Array;
}

/** Something outside the band would have changed the answer, so the band is too narrow. */
const UNTRUSTED = 1;
/** Some pixel was further from the edge than the band reaches. */
const FAR_SEEN = 2;

/**
 * Measures, for every pixel on the `target` side in the squares marked, how far it is from the
 * nearest pixel on the other side, as long as that is within `reach`. It is the same two steps as
 * the thorough way: the distance straight up or down first, then the best of those along the row.
 * Only distances within reach are kept, and those are exact. Each goes into the histogram of
 * coverage by distance as it is found.
 */
function measureSide(work: Measuring, target: number, marked: Uint8Array, reach: number): number {
  const { mask, side, kinds, width, height, limit, signed, histogram } = work;
  const { below, nearest, liveAt, liveValue, hull, edges } = work;
  const source = 1 - target;
  const blocksWide = (width + BLOCK - 1) >> BLOCK_SHIFT;
  const blocksHigh = (height + BLOCK - 1) >> BLOCK_SHIFT;
  const farthest = reach * reach;
  // Past the band the typical coverage outside has to be nothing, so nothing faint may land there.
  const lowestTrusted = PROFILE_REACH - reach;
  let found = 0;

  // The row of the nearest pixel of the other side below each column, kept for every pixel that
  // will be measured.
  nearest.fill(NOWHERE);
  for (let blockY = blocksHigh - 1; blockY >= 0; blockY -= 1) {
    const top = blockY * BLOCK;
    const bottom = Math.min(height, top + BLOCK);
    for (let blockX = 0; blockX < blocksWide; blockX += 1) {
      const block = blockY * blocksWide + blockX;
      const left = blockX * BLOCK;
      const right = Math.min(width, left + BLOCK);
      if (kinds[block] === source) {
        nearest.fill(top, left, right);
        continue;
      }
      if (marked[block] === 0) continue;
      for (let y = bottom - 1; y >= top; y -= 1) {
        for (let x = left; x < right; x += 1) {
          const at = y * width + x;
          if (side[at] === source) nearest[x] = y;
          else below[at] = Math.min(65535, (nearest[x] as number) - y);
        }
      }
    }
  }

  // Now the nearest above, row by row, and with both the best along each row.
  nearest.fill(-NOWHERE);
  for (let blockY = 0; blockY < blocksHigh; blockY += 1) {
    const top = blockY * BLOCK;
    const bottom = Math.min(height, top + BLOCK);
    const band = blockY * blocksWide;
    for (let y = top; y < bottom; y += 1) {
      const row = y * width;
      for (let blockX = 0; blockX < blocksWide; blockX += 1) {
        if (kinds[band + blockX] !== BOTH) continue;
        const right = Math.min(width, (blockX + 1) * BLOCK);
        for (let x = blockX * BLOCK; x < right; x += 1) {
          if (side[row + x] === source) nearest[x] = y;
        }
      }
      for (let blockX = 0; blockX < blocksWide;) {
        if (marked[band + blockX] === 0) {
          blockX += 1;
          continue;
        }
        let end = blockX + 1;
        while (end < blocksWide && marked[band + end] === 1) end += 1;
        const left = blockX * BLOCK;
        const right = Math.min(width, end * BLOCK);
        blockX = end;

        // Every column that could hold the nearest pixel for something in this stretch: the ends
        // of runs of the other side in this row, and columns with one close above or below.
        const from = Math.max(0, left - reach);
        const to = Math.min(width, right + reach);
        let live = 0;
        for (let x = from; x < to; x += 1) {
          const at = row + x;
          if (side[at] === source) {
            if ((x > 0 && side[at - 1] !== source) || (x < width - 1 && side[at + 1] !== source)) {
              liveAt[live] = x;
              liveValue[live] = 0;
              live += 1;
            }
          } else if (marked[band + (x >> BLOCK_SHIFT)] === 1) {
            const up = y - (nearest[x] as number);
            const down = below[at] as number;
            const apart = up < down ? up : down;
            if (apart <= reach) {
              liveAt[live] = x;
              liveValue[live] = apart * apart;
              live += 1;
            }
          }
        }
        // The lower envelope of one parabola per column, as in `distanceLine`.
        let peak = 0;
        hull[0] = 0;
        edges[0] = -Infinity;
        edges[1] = Infinity;
        for (let index = 1; index < live; index += 1) {
          const q = liveAt[index] as number;
          const value = liveValue[index] as number;
          let meet: number;
          for (;;) {
            const other = hull[peak] as number;
            const v = liveAt[other] as number;
            meet = (value + q * q - (liveValue[other] as number) - v * v) / (2 * (q - v));
            if (meet > (edges[peak] as number)) break;
            peak -= 1;
          }
          peak += 1;
          hull[peak] = index;
          edges[peak] = meet;
          edges[peak + 1] = Infinity;
        }
        peak = 0;
        for (let x = left; x < right; x += 1) {
          const at = row + x;
          if (side[at] !== target) continue;
          let squared = farthest + 1;
          if (live > 0) {
            while ((edges[peak + 1] as number) < x) peak += 1;
            const other = hull[peak] as number;
            const v = liveAt[other] as number;
            squared = (x - v) * (x - v) + (liveValue[other] as number);
          }
          const level = mask[at] as number;
          if (squared > farthest) {
            // Further than the band reaches. Which side it is on is all that is known.
            signed[at] = target === 1 ? Infinity : -Infinity;
            found |= FAR_SEEN;
            if (target === 0 && level !== 0) found |= UNTRUSTED;
            continue;
          }
          const distance = Math.sqrt(squared);
          const signedDistance = target === 1 ? distance - 0.5 : 0.5 - distance;
          signed[at] = Math.max(-limit, Math.min(limit, signedDistance));
          const bin = profileBin(signed[at] as number);
          (histogram[bin * 256 + level] as number) += 1;
          if (target === 0 && level !== 0 && bin <= lowestTrusted) found |= UNTRUSTED;
        }
      }
    }
    for (let blockX = 0; blockX < blocksWide; blockX += 1) {
      if (kinds[band + blockX] !== source) continue;
      nearest.fill(bottom - 1, blockX * BLOCK, Math.min(width, (blockX + 1) * BLOCK));
    }
  }
  return found;
}

/** Marks every square within `spread` squares, in any direction, of one that is marked. */
function spreadBlocks(marks: Uint8Array, wide: number, high: number, spread: number): Uint8Array {
  const along = new Uint8Array(marks.length);
  for (let y = 0; y < high; y += 1) {
    // How many squares since the last marked one, going right and then going left.
    let since = spread + 1;
    for (let x = 0; x < wide; x += 1) {
      since = marks[y * wide + x] === 1 ? 0 : since + 1;
      if (since <= spread) along[y * wide + x] = 1;
    }
    since = spread + 1;
    for (let x = wide - 1; x >= 0; x -= 1) {
      since = marks[y * wide + x] === 1 ? 0 : since + 1;
      if (since <= spread) along[y * wide + x] = 1;
    }
  }
  const output = new Uint8Array(marks.length);
  for (let x = 0; x < wide; x += 1) {
    let since = spread + 1;
    for (let y = 0; y < high; y += 1) {
      since = along[y * wide + x] === 1 ? 0 : since + 1;
      if (since <= spread) output[y * wide + x] = 1;
    }
    since = spread + 1;
    for (let y = high - 1; y >= 0; y -= 1) {
      since = along[y * wide + x] === 1 ? 0 : since + 1;
      if (since <= spread) output[y * wide + x] = 1;
    }
  }
  return output;
}

/**
 * How soft the edge is, as the typical coverage at each distance from it. A median, since a few
 * anti-aliased corner pixels must not blur the many pixels of a crisp straight edge.
 */
function buildProfile(histogram: Uint32Array, profile: Float32Array): void {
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
}

/** The same, measuring every pixel's distance from the edge however far away it is. */
function growEverywhere(
  selection: Selection,
  mask: Uint8Array,
  rect: Rect,
  threshold: number,
  amount: number,
): Selection | null {
  const count = mask.length;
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

  const histogram = new Uint32Array(PROFILE_BINS * 256);
  for (let index = 0; index < count; index += 1) {
    const bin = profileBin(signed[index] as number);
    (histogram[bin * 256 + (mask[index] as number)] as number) += 1;
  }
  const profile = new Float32Array(PROFILE_BINS);
  buildProfile(histogram, profile);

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
