import type { Rect } from "./geometry";
import { TILE_PIXELS, TILE_SIZE, tileKey, type Tile, type TileMap } from "./tiles";

export interface FillMask {
  readonly bounds: Rect;
  /** Coverage from 0 to 255, one value per pixel of `bounds`. */
  readonly mask: Uint8Array;
}

/**
 * Where a flood or a color pick reads its pixels: one flat image of the whole painting, or a layer's
 * own tiles. Reading tiles in place is what lets a bucket on one layer skip building a copy of the
 * whole painting first.
 */
export interface PixelSource {
  readonly width: number;
  readonly height: number;
  readonly pixels: Uint8ClampedArray | null;
  readonly tiles: TileMap | null;
  /** What a tile nobody painted holds. Paint has none, so there it is transparent. */
  readonly blank: Tile | null;
}

export function flatSource(pixels: Uint8ClampedArray, width: number, height: number): PixelSource {
  return { width, height, pixels, tiles: null, blank: null };
}

export function tileSource(
  tiles: TileMap,
  blank: Tile | null,
  width: number,
  height: number,
): PixelSource {
  return { width, height, pixels: null, tiles, blank };
}

/** Copies one pixel's four channels into `into`. */
export function readPixel(
  source: PixelSource,
  x: number,
  y: number,
  into: Uint8ClampedArray,
): void {
  if (source.pixels !== null) {
    const at = (y * source.width + x) * 4;
    into[0] = source.pixels[at] as number;
    into[1] = source.pixels[at + 1] as number;
    into[2] = source.pixels[at + 2] as number;
    into[3] = source.pixels[at + 3] as number;
    return;
  }
  const column = Math.floor(x / TILE_SIZE);
  const row = Math.floor(y / TILE_SIZE);
  const tile = (source.tiles as TileMap).get(tileKey(column, row)) ?? source.blank;
  if (tile === null) {
    into.fill(0);
    return;
  }
  const at = ((y - row * TILE_SIZE) * TILE_SIZE + (x - column * TILE_SIZE)) * 4;
  into[0] = tile[at] as number;
  into[1] = tile[at + 1] as number;
  into[2] = tile[at + 2] as number;
  into[3] = tile[at + 3] as number;
}

/** Runs this short are written a byte at a time, which beats the call into a built-in fill. */
const SHORT_RUN = 12;

/** A whole pixel read as one number, which is the quickest way to see that two are the same. */
function wordsOf(bytes: Uint8ClampedArray): Uint32Array | null {
  if (bytes.byteOffset % 4 !== 0) return null;
  return new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.length >> 2);
}

/**
 * Decides which pixels of a painting are within `tolerance` of a color, one tile-sized block at a
 * time, and only for the blocks somebody asks about. A flood that stays in one corner never looks
 * at the rest of the painting.
 */
class Matcher {
  readonly #source: PixelSource;
  readonly #words: Uint32Array | null;
  readonly #seed = new Uint8ClampedArray(4);
  readonly #seedWord: number;
  readonly #tolerance: number;
  readonly #clearMatches: boolean;
  readonly columns: number;
  readonly rows: number;

  constructor(source: PixelSource, seed: Uint8ClampedArray, tolerance: number) {
    this.#source = source;
    this.#words = source.pixels === null ? null : wordsOf(source.pixels);
    this.#seed.set(seed);
    this.#seedWord = new Uint32Array(this.#seed.buffer)[0] as number;
    this.#tolerance = tolerance;
    this.#clearMatches = this.#near(new Uint8ClampedArray(4), 0);
    this.columns = Math.ceil(source.width / TILE_SIZE);
    this.rows = Math.ceil(source.height / TILE_SIZE);
  }

  #near(bytes: Uint8ClampedArray, at: number): boolean {
    const seed = this.#seed;
    const tolerance = this.#tolerance;
    return (
      Math.abs((bytes[at] as number) - (seed[0] as number)) <= tolerance &&
      Math.abs((bytes[at + 1] as number) - (seed[1] as number)) <= tolerance &&
      Math.abs((bytes[at + 2] as number) - (seed[2] as number)) <= tolerance &&
      Math.abs((bytes[at + 3] as number) - (seed[3] as number)) <= tolerance
    );
  }

  /** Writes `value` into `map` for every matching pixel of one block. Rows of `map` are `stride` apart. */
  mark(column: number, row: number, map: Uint8Array, stride: number, value: number): void {
    const source = this.#source;
    const x0 = column * TILE_SIZE;
    const y0 = row * TILE_SIZE;
    const x1 = Math.min(source.width, x0 + TILE_SIZE);
    const y1 = Math.min(source.height, y0 + TILE_SIZE);
    let bytes: Uint8ClampedArray;
    let words: Uint32Array | null;
    // Where the block's first pixel sits in `bytes`, and how far apart its rows are, in pixels.
    let origin: number;
    let pitch: number;
    if (source.pixels !== null) {
      bytes = source.pixels;
      words = this.#words;
      origin = y0 * source.width + x0;
      pitch = source.width;
    } else {
      const tile = (source.tiles as TileMap).get(tileKey(column, row)) ?? source.blank;
      if (tile === null) {
        if (!this.#clearMatches) return;
        for (let y = y0; y < y1; y += 1) map.fill(value, y * stride + x0, y * stride + x1);
        return;
      }
      bytes = tile;
      words = tile.length === TILE_PIXELS * 4 ? wordsOf(tile) : null;
      origin = 0;
      pitch = TILE_SIZE;
    }
    const seedWord = this.#seedWord;
    // Channels are whole numbers, so under a tolerance of one only the same color is close enough.
    const exact = this.#tolerance < 1;
    const seed = this.#seed;
    const tolerance = this.#tolerance;
    const red = seed[0] as number;
    const green = seed[1] as number;
    const blue = seed[2] as number;
    const alpha = seed[3] as number;
    for (let y = y0; y < y1; y += 1) {
      let from = origin + (y - y0) * pitch;
      let to = y * stride + x0;
      const end = to + (x1 - x0);
      if (words !== null) {
        while (to < end) {
          if (words[from] === seedWord) {
            // Flat color is the same pixel over and over, so it is found and marked a run at a time.
            const start = to;
            do {
              to += 1;
              from += 1;
            } while (to < end && words[from] === seedWord);
            if (to - start < SHORT_RUN) for (let at = start; at < to; at += 1) map[at] = value;
            else map.fill(value, start, to);
            continue;
          }
          if (!exact) {
            const at = from * 4;
            if (
              Math.abs((bytes[at] as number) - red) <= tolerance &&
              Math.abs((bytes[at + 1] as number) - green) <= tolerance &&
              Math.abs((bytes[at + 2] as number) - blue) <= tolerance &&
              Math.abs((bytes[at + 3] as number) - alpha) <= tolerance
            ) {
              map[to] = value;
            }
          }
          to += 1;
          from += 1;
        }
      } else {
        for (; to < end; to += 1, from += 1) {
          if (this.#near(bytes, from * 4)) map[to] = value;
        }
      }
    }
  }
}

/**
 * A region of the painting as a map of 0 and 255. Rows are `stride` apart, a multiple of four that
 * is wider than the painting, so every row ends in a zero and can be read four pixels at a time.
 */
export interface Region {
  readonly map: Uint8Array;
  readonly stride: number;
  readonly left: number;
  readonly top: number;
  /** The last column and row holding anything, not one past them. */
  readonly right: number;
  readonly bottom: number;
}

function regionStride(width: number): number {
  return (width + 4) & ~3;
}

/** Past this many pixels a search is handed to the built-in one, which is far quicker per pixel. */
const LONG_SEARCH = 48;

/** The first index from `from` up to `to` holding a one, or `to`. */
function nextOpen(map: Uint8Array, from: number, to: number): number {
  if (to - from > LONG_SEARCH) {
    const found = map.subarray(from, to).indexOf(1);
    return found < 0 ? to : from + found;
  }
  let at = from;
  while (at < to && map[at] === 0) at += 1;
  return at;
}

/**
 * Finds the region connected to a point. Pixels count as the same region when every channel is
 * within `tolerance` of the starting pixel. Null when the starting pixel is not even like itself,
 * which a tolerance below zero means.
 *
 * It fills a whole run of a row at a time and searches rows with the built-in byte search, so an
 * open area costs almost nothing per pixel beyond comparing its color once.
 */
export function floodSource(
  source: PixelSource,
  startX: number,
  startY: number,
  tolerance: number,
): Region | null {
  const { width, height } = source;
  if (!(tolerance >= 0)) return null;
  const seed = new Uint8ClampedArray(4);
  readPixel(source, startX, startY, seed);
  const matcher = new Matcher(source, seed, tolerance);
  const stride = regionStride(width);
  const map = new Uint8Array(stride * height);
  // One where a pixel matches and the flood has not reached it yet. A block nobody has compared
  // yet is all zeros, so a search stops at its edge and it is compared then.
  const open = new Uint8Array(stride * height);
  const { columns } = matcher;
  const known = new Uint8Array(columns * matcher.rows);
  const learn = (block: number) => {
    known[block] = 1;
    matcher.mark(block % columns, Math.floor(block / columns), open, stride, 1);
  };

  let left = width;
  let right = -1;
  let top = height;
  let bottom = -1;
  let runLeft = 0;
  let runRight = 0;
  /** Fills the whole run of open pixels around an open one, leaving it in `runLeft` and `runRight`. */
  const fillRun = (x: number, y: number) => {
    const base = y * stride;
    const blocks = Math.floor(y / TILE_SIZE) * columns;
    let from = x;
    for (;;) {
      const stop = open.lastIndexOf(0, base + from) - base;
      from = stop + 1;
      // Before the first column there is only the zero that ends the row above.
      if (stop < 0) break;
      const block = blocks + Math.floor(stop / TILE_SIZE);
      if (known[block] !== 0) break;
      learn(block);
      if (open[base + stop] === 0) break;
      from = stop;
    }
    let to = x;
    for (;;) {
      const stop = open.indexOf(0, base + to) - base;
      to = stop - 1;
      if (stop >= width) break;
      const block = blocks + Math.floor(stop / TILE_SIZE);
      if (known[block] !== 0) break;
      learn(block);
      if (open[base + stop] === 0) break;
      to = stop;
    }
    open.fill(0, base + from, base + to + 1);
    map.fill(255, base + from, base + to + 1);
    if (from < left) left = from;
    if (to > right) right = to;
    if (y < top) top = y;
    if (y > bottom) bottom = y;
    runLeft = from;
    runRight = to;
  };

  // Filled runs whose neighbors in one direction still need looking at: row, first column, last
  // column, and which way to look.
  let stack = new Int32Array(1024);
  let depth = 0;
  const push = (y: number, from: number, to: number, direction: number) => {
    if (depth + 4 > stack.length) {
      const grown = new Int32Array(stack.length * 2);
      grown.set(stack);
      stack = grown;
    }
    stack[depth] = y;
    stack[depth + 1] = from;
    stack[depth + 2] = to;
    stack[depth + 3] = direction;
    depth += 4;
  };

  learn(Math.floor(startY / TILE_SIZE) * columns + Math.floor(startX / TILE_SIZE));
  fillRun(startX, startY);
  push(startY, runLeft, runRight, 1);
  push(startY, runLeft, runRight, -1);
  while (depth > 0) {
    depth -= 4;
    const from = stack[depth + 1] as number;
    const to = stack[depth + 2] as number;
    const direction = stack[depth + 3] as number;
    const y = (stack[depth] as number) + direction;
    if (y < 0 || y >= height) continue;
    const blocks = Math.floor(y / TILE_SIZE) * columns;
    const lastBlock = blocks + Math.floor(to / TILE_SIZE);
    for (let block = blocks + Math.floor(from / TILE_SIZE); block <= lastBlock; block += 1) {
      if (known[block] === 0) learn(block);
    }
    const base = y * stride;
    let x = from;
    while (x <= to) {
      if (open[base + x] === 0) {
        x = nextOpen(open, base + x + 1, base + to + 1) - base;
        continue;
      }
      fillRun(x, y);
      push(y, runLeft, runRight, direction);
      // Only the parts that stick out past the run this one was found from can lead back.
      if (runLeft < from) push(y, runLeft, from - 1, -direction);
      if (runRight > to) push(y, to + 1, runRight, -direction);
      x = runRight + 2;
    }
  }
  return { map, stride, left, top, right, bottom };
}

/** Every pixel within `tolerance` of a color, connected to anything or not. Null if there are none. */
export function matchSource(
  source: PixelSource,
  seed: Uint8ClampedArray,
  tolerance: number,
): Region | null {
  const { width, height } = source;
  if (!(tolerance >= 0)) return null;
  const matcher = new Matcher(source, seed, tolerance);
  const stride = regionStride(width);
  const map = new Uint8Array(stride * height);
  for (let row = 0; row < matcher.rows; row += 1) {
    for (let column = 0; column < matcher.columns; column += 1) {
      matcher.mark(column, row, map, stride, 255);
    }
  }
  let first = 0;
  while (first < map.length && map[first] === 0) first += 1;
  if (first === map.length) return null;
  let last = map.length - 1;
  while (map[last] === 0) last -= 1;
  const top = Math.floor(first / stride);
  const bottom = Math.floor(last / stride);
  let left = width;
  let right = -1;
  for (let y = top; y <= bottom; y += 1) {
    const base = y * stride;
    for (let x = 0; x < left; x += 1) {
      if (map[base + x] !== 0) left = x;
    }
    for (let x = width - 1; x > right; x -= 1) {
      if (map[base + x] !== 0) right = x;
    }
  }
  return { map, stride, left, top, right, bottom };
}

/**
 * Finds the region connected to a point, scanline by scanline. Pixels count as the same region when
 * every channel is within `tolerance` of the starting pixel. Returns a binary mask of the document.
 */
export function floodRegion(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  startX: number,
  startY: number,
  tolerance: number,
): Uint8Array | null {
  if (startX < 0 || startY < 0 || startX >= width || startY >= height) return null;
  const region = new Uint8Array(width * height);
  // A point between pixels has no color to match, so nothing is like it.
  if (!Number.isInteger(startX) || !Number.isInteger(startY)) return region;
  const found = floodSource(flatSource(pixels, width, height), startX, startY, tolerance);
  if (found === null) return region;
  const { map, stride, left, right } = found;
  for (let y = found.top; y <= found.bottom; y += 1) {
    region.set(map.subarray(y * stride + left, y * stride + right + 1), y * width + left);
  }
  return region;
}

/**
 * The soft-edged shape a bucket pours color into: a region grown by `expand`, then blurred by one
 * pixel. It covers `bounds`, but its rows are `stride` apart and start at column `origin`, a
 * multiple of four at or left of the bounds, so it lines up with tiles four pixels at a time.
 * Everything outside the bounds is zero.
 */
export interface Pour {
  readonly bounds: Rect;
  readonly mask: Uint8Array;
  readonly stride: number;
  readonly origin: number;
}

/** A ninth of a sum of nine values that are each 0 or 255, rounded down as a byte array does. */
const NINTHS = Uint8Array.from({ length: 10 }, (_, count) => (count * 255) / 9);
const SOLID = 0xffffffff;

/**
 * Grows a region so its color tucks under the soft edge of a line, then softens its own edge by one
 * pixel. Without the growth a light halo is left between the fill and the line. `expand` has to be
 * a whole number of pixels, zero or more.
 */
export function pourRegion(region: Region, width: number, height: number, expand: number): Pour {
  const reach = expand + 1;
  const x0 = Math.max(0, region.left - reach);
  const y0 = Math.max(0, region.top - reach);
  const boxWidth = Math.min(width - 1, region.right + reach) - x0 + 1;
  const boxHeight = Math.min(height - 1, region.bottom + reach) - y0 + 1;
  const origin = x0 & ~3;
  const stride = (x0 + boxWidth - origin + 3) & ~3;
  const lastX = x0 + boxWidth - 1;

  // Growing one pixel at a time, `expand` times, reaches every pixel within that many steps up,
  // down, left, and right. So each run of the region lands on the rows around it, a pixel narrower
  // for every row further away. The runs are kept, since they say where the shape has an edge.
  const grown = new Uint8Array(stride * boxHeight);
  const { map } = region;
  const regionRows = region.bottom - region.top + 1;
  const firstRun = new Int32Array(regionRows + 1);
  let runs = new Int32Array(regionRows * 2 + 64);
  let runCount = 0;
  for (let y = region.top; y <= region.bottom; y += 1) {
    firstRun[y - region.top] = runCount;
    const row = map.subarray(y * region.stride + region.left, y * region.stride + region.right + 1);
    let at = 0;
    for (;;) {
      const start = row.indexOf(255, at);
      if (start < 0) break;
      let end = row.indexOf(0, start);
      if (end < 0) end = row.length;
      at = end + 1;
      if (runCount * 2 === runs.length) {
        const more = new Int32Array(runs.length * 2);
        more.set(runs);
        runs = more;
      }
      runs[runCount * 2] = region.left + start;
      runs[runCount * 2 + 1] = region.left + end - 1;
      runCount += 1;
      for (let dy = -expand; dy <= expand; dy += 1) {
        const target = y + dy - y0;
        if (target < 0 || target >= boxHeight) continue;
        const wider = expand - Math.abs(dy);
        const from = Math.max(x0, region.left + start - wider);
        const to = Math.min(lastX, region.left + end - 1 + wider);
        const base = target * stride - origin;
        if (to - from < SHORT_RUN) {
          for (let x = from; x <= to; x += 1) grown[base + x] = 255;
        } else {
          grown.fill(255, base + from, base + to + 1);
        }
      }
    }
  }
  firstRun[regionRows] = runCount;

  // The blur is the average of a pixel and the eight around it, repeating the edge of the box.
  // Where the three rows it reads are each unchanging from one column to the next, so is the
  // answer, and a whole stretch is filled from one pixel of it. A row can only change within
  // `expand` columns of where a run of the region starts or stops on a row near it, so those few
  // columns are counted pixel by pixel, and the stretches between them are filled.
  const mask = new Uint8Array(stride * boxHeight);
  const pad = x0 - origin;
  /** The blurred value of one pixel of the box, counted from the nine around it. */
  const count = (x: number, above: number, current: number, below: number): number => {
    const leftX = pad + (x > 0 ? x - 1 : x);
    const midX = pad + x;
    const rightX = pad + (x < boxWidth - 1 ? x + 1 : x);
    let total = 0;
    if (grown[above + leftX] !== 0) total += 1;
    if (grown[above + midX] !== 0) total += 1;
    if (grown[above + rightX] !== 0) total += 1;
    if (grown[current + leftX] !== 0) total += 1;
    if (grown[current + midX] !== 0) total += 1;
    if (grown[current + rightX] !== 0) total += 1;
    if (grown[below + leftX] !== 0) total += 1;
    if (grown[below + midX] !== 0) total += 1;
    if (grown[below + rightX] !== 0) total += 1;
    return NINTHS[total] as number;
  };
  // Stretches of a row that have to be counted, as first and last columns of the box.
  let edges = new Int32Array(64);
  // A row with this many is busy enough that reading it four pixels at a time is quicker.
  const crowded = Math.max(8, Math.floor(boxWidth / (16 * (expand + 1))));
  const grownWords = new Uint32Array(grown.buffer);
  const maskWords = new Uint32Array(mask.buffer);
  const words = stride >> 2;
  for (let y = 0; y < boxHeight; y += 1) {
    const current = y * stride;
    const above = (y > 0 ? y - 1 : y) * stride;
    const below = (y < boxHeight - 1 ? y + 1 : y) * stride;
    // Every run on the rows this one's three rows were grown from.
    const firstRow = Math.max(region.top, y0 + y - 1 - expand);
    const lastRow = Math.min(region.bottom, y0 + y + 1 + expand);
    let edgeCount = 0;
    if (lastRow >= firstRow) {
      const from = firstRun[firstRow - region.top] as number;
      const to = firstRun[lastRow - region.top + 1] as number;
      edgeCount = to - from > crowded ? -1 : 0;
      for (let run = from; run < to && edgeCount >= 0; run += 1) {
        if (edgeCount + 4 > edges.length) {
          const more = new Int32Array(edges.length * 2);
          more.set(edges);
          edges = more;
        }
        const start = (runs[run * 2] as number) - x0;
        const end = (runs[run * 2 + 1] as number) - x0;
        edges[edgeCount] = start - expand - 1;
        edges[edgeCount + 1] = start + expand;
        edges[edgeCount + 2] = end - expand;
        edges[edgeCount + 3] = end + expand + 1;
        edgeCount += 4;
      }
    }
    if (edgeCount < 0) {
      // Whether the three rows agree over a word and what they hold: 0, 1 for solid, 2 for mixed.
      // The first and last words are always counted, since the box may end inside them.
      const currentWord = current >> 2;
      const aboveWord = above >> 2;
      const belowWord = below >> 2;
      let before = 2;
      let here = 2;
      for (let word = 0; word < words; word += 1) {
        let after = 2;
        if (word + 2 < words) {
          const value = grownWords[currentWord + word + 1] as number;
          if (
            (value === 0 || value === SOLID) &&
            grownWords[aboveWord + word + 1] === value &&
            grownWords[belowWord + word + 1] === value
          ) {
            after = value === 0 ? 0 : 1;
          }
        }
        if (here !== 2 && before === here && after === here) {
          if (here === 1) maskWords[currentWord + word] = SOLID;
        } else {
          const end = Math.min(boxWidth, word * 4 + 4 - pad);
          for (let x = Math.max(0, word * 4 - pad); x < end; x += 1) {
            mask[current + pad + x] = count(x, above, current, below);
          }
        }
        before = here;
        here = after;
      }
      continue;
    }
    // Put the stretches in order by where they start. There are only a few.
    for (let index = 2; index < edgeCount; index += 2) {
      const first = edges[index] as number;
      const last = edges[index + 1] as number;
      let slot = index;
      while (slot > 0 && (edges[slot - 2] as number) > first) {
        edges[slot] = edges[slot - 2] as number;
        edges[slot + 1] = edges[slot - 1] as number;
        slot -= 2;
      }
      edges[slot] = first;
      edges[slot + 1] = last;
    }
    let x = 0;
    for (let index = 0; index <= edgeCount; index += 2) {
      const first = index < edgeCount ? Math.max(x, edges[index] as number) : boxWidth;
      const stop = Math.min(boxWidth, first);
      if (stop > x) {
        const value = count(x, above, current, below);
        if (value !== 0) mask.fill(value, current + pad + x, current + pad + stop);
        x = stop;
      }
      if (index === edgeCount) break;
      const last = Math.min(boxWidth - 1, edges[index + 1] as number);
      for (; x <= last; x += 1) mask[current + pad + x] = count(x, above, current, below);
    }
  }
  return { bounds: { x: x0, y: y0, width: boxWidth, height: boxHeight }, mask, stride, origin };
}

/**
 * Grows a region so its color tucks under the soft edge of a line, then softens its own edge by one
 * pixel. Without the growth a light halo is left between the fill and the line.
 */
export function finishFill(
  region: Uint8Array,
  width: number,
  height: number,
  expand: number,
): FillMask | null {
  let left = width;
  let top = height;
  let right = -1;
  let bottom = -1;
  let binary = true;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const value = region[y * width + x];
      if (value === 0) continue;
      if (value !== 255) binary = false;
      if (x < left) left = x;
      if (x > right) right = x;
      if (y < top) top = y;
      if (y > bottom) bottom = y;
    }
  }
  if (right < 0) return null;
  // The quick way needs a plain region and a whole number of steps. Anything else is odd enough
  // to be rare, and gets the plain way so it comes out as it always has.
  if (!binary || !Number.isInteger(expand) || expand < 0) {
    return finishSlowly(region, width, height, expand, left, top, right, bottom);
  }
  const stride = regionStride(width);
  const map = new Uint8Array(stride * height);
  for (let y = top; y <= bottom; y += 1) {
    map.set(region.subarray(y * width + left, y * width + right + 1), y * stride + left);
  }
  const pour = pourRegion({ map, stride, left, top, right, bottom }, width, height, expand);
  const { bounds } = pour;
  const mask = new Uint8Array(bounds.width * bounds.height);
  const pad = bounds.x - pour.origin;
  for (let y = 0; y < bounds.height; y += 1) {
    const from = y * pour.stride + pad;
    mask.set(pour.mask.subarray(from, from + bounds.width), y * bounds.width);
  }
  return { bounds, mask };
}

/** One pixel at a time, for a region that is not plainly in or out or an `expand` that is not whole. */
function finishSlowly(
  region: Uint8Array,
  width: number,
  height: number,
  expand: number,
  left: number,
  top: number,
  right: number,
  bottom: number,
): FillMask {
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
