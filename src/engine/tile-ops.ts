import type { Selection } from "./selection";
import { TILE_BYTES, TILE_PIXELS, TILE_SIZE, createTile, isTileEmpty, type Tile } from "./tiles";

/** How far a color has to be from white paper to contain any ink, as `inkAlpha` has it. */
const PAPER_MARGIN = 5;
const INK_FROM = 255 - PAPER_MARGIN;

/** A tile's pixels as whole numbers, when it sits where a processor can read them that way. */
function wordsOf(tile: Tile): Uint32Array | null {
  if (tile.byteOffset % 4 !== 0 || tile.length !== TILE_BYTES) return null;
  return new Uint32Array(tile.buffer, tile.byteOffset, TILE_PIXELS);
}

/**
 * Turns the white in a tile into transparency, keeping how it looks on white. Null if nothing is
 * left. This is `inkAlpha` over white for every pixel, with the darkest channel deciding the ink.
 * Flat color comes in long runs, so a pixel the same as the one before it reuses that answer.
 */
export function whiteToClear(tile: Tile): Tile | null {
  const next = createTile();
  const from = wordsOf(tile);
  const to = new Uint32Array(next.buffer);
  // A clear pixel is white paper, which has no ink in it and stays clear.
  let lastIn = 0;
  let lastOut = 0;
  for (let index = 0; index < TILE_PIXELS; index += 1) {
    const at = index * 4;
    if (from !== null) {
      const word = from[index] as number;
      if (word === lastIn) {
        if (lastOut !== 0) to[index] = lastOut;
        continue;
      }
      lastIn = word;
    }
    const paper = 255 - (tile[at + 3] as number);
    const red = (tile[at] as number) + paper;
    const green = (tile[at + 1] as number) + paper;
    const blue = (tile[at + 2] as number) + paper;
    const darkest = Math.min(red, green, blue);
    const ink = darkest < INK_FROM ? (INK_FROM - darkest) / INK_FROM : 0;
    next[at] = Math.max(0, red - (1 - ink) * 255);
    next[at + 1] = Math.max(0, green - (1 - ink) * 255);
    next[at + 2] = Math.max(0, blue - (1 - ink) * 255);
    next[at + 3] = ink * 255;
    lastOut = to[index] as number;
  }
  return isTileEmpty(next) ? null : next;
}

/** Whether a selection fully covers every pixel of the tile at this origin. */
function coversTile(selection: Selection, originX: number, originY: number): boolean {
  const { bounds, mask } = selection;
  if (
    originX < bounds.x ||
    originY < bounds.y ||
    originX + TILE_SIZE > bounds.x + bounds.width ||
    originY + TILE_SIZE > bounds.y + bounds.height
  ) {
    return false;
  }
  const view = new DataView(mask.buffer, mask.byteOffset, mask.byteLength);
  for (let y = 0; y < TILE_SIZE; y += 1) {
    const row = (originY + y - bounds.y) * bounds.width + originX - bounds.x;
    for (let x = 0; x < TILE_SIZE; x += 4) {
      if (view.getUint32(row + x) !== 0xffffffff) return false;
    }
  }
  return true;
}

/**
 * Removes what a selection covers from a tile of paint. Gives back the tile itself if nothing in it
 * was both selected and painted, null if nothing is left, and otherwise a changed copy. `left` to
 * `bottom` is the part of the tile inside the selection's bounds, in document pixels.
 */
export function eraseSelected(
  tile: Tile,
  selection: Selection,
  originX: number,
  originY: number,
  left: number,
  top: number,
  right: number,
  bottom: number,
): Tile | null {
  // A tile wholly inside the selection is simply gone, with no copy made to find that out.
  if (coversTile(selection, originX, originY)) return isTileEmpty(tile) ? tile : null;
  const { bounds, mask } = selection;
  let copy: Tile | null = null;
  let words: Uint32Array | null = null;
  for (let y = top; y < bottom; y += 1) {
    let from = (y - bounds.y) * bounds.width + left - bounds.x;
    let at = ((y - originY) * TILE_SIZE + (left - originX)) * 4;
    for (let x = left; x < right; x += 1, from += 1, at += 4) {
      const coverage = mask[from] as number;
      if (coverage === 0 || tile[at + 3] === 0) continue;
      if (copy === null) {
        copy = tile.slice() as Tile;
        words = new Uint32Array(copy.buffer);
      }
      if (coverage === 255) {
        (words as Uint32Array)[at >> 2] = 0;
        continue;
      }
      const keep = (255 - coverage) / 255;
      copy[at] = (tile[at] as number) * keep;
      copy[at + 1] = (tile[at + 1] as number) * keep;
      copy[at + 2] = (tile[at + 2] as number) * keep;
      copy[at + 3] = (tile[at + 3] as number) * keep;
    }
  }
  if (copy === null) return tile;
  return isTileEmpty(copy) ? null : copy;
}

/**
 * Hides what a selection covers on a tile of a mask, the way a stroke of the eraser does. Null if
 * the selection has nothing over this part of the tile.
 */
export function hideSelected(
  tile: Tile,
  selection: Selection,
  originX: number,
  originY: number,
  left: number,
  top: number,
  right: number,
  bottom: number,
): Tile | null {
  const { bounds, mask } = selection;
  let next: Tile | null = null;
  for (let y = top; y < bottom; y += 1) {
    let from = (y - bounds.y) * bounds.width + left - bounds.x;
    let at = ((y - originY) * TILE_SIZE + (left - originX)) * 4;
    for (let x = left; x < right; x += 1, from += 1, at += 4) {
      const coverage = mask[from] as number;
      if (coverage === 0) continue;
      next ??= tile.slice() as Tile;
      const value = ((next[at] as number) * (255 - coverage)) / 255;
      next[at] = value;
      next[at + 1] = value;
      next[at + 2] = value;
    }
  }
  return next;
}
