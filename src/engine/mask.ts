import type { Rgb } from "./brush";
import type { Rect } from "./geometry";
import type { Selection } from "./selection";
import { forEachTile, TILE_BYTES, TILE_SIZE, tileKey, type Tile, type TileMap } from "./tiles";

/** What a mask is everywhere nobody has painted on it: 255 shows the layer, and 0 hides it. */
export type MaskFill = 0 | 255;

/**
 * Hides part of a layer without touching its paint. The value is the red channel of an opaque tile,
 * which lets a brush paint on a mask the way it paints on a layer, and lets a mask share everything
 * tiles already have: undo, saving, and the GPU's texture cache.
 */
export interface LayerMask {
  tiles: TileMap;
  readonly fill: MaskFill;
  readonly enabled: boolean;
}

const BLANK: Readonly<Record<MaskFill, Tile>> = {
  0: makeBlank(0),
  255: makeBlank(255),
};

function makeBlank(fill: MaskFill): Tile {
  const tile = new Uint8ClampedArray(TILE_BYTES).fill(255) as Tile;
  if (fill === 0) for (let at = 0; at < TILE_BYTES; at += 4) tile.fill(0, at, at + 3);
  return tile;
}

/** Shared and never written to. What a mask is in a tile nobody has painted. */
export function blankMaskTile(fill: MaskFill): Tile {
  return BLANK[fill];
}

export function isMaskTileBlank(tile: Tile, fill: MaskFill): boolean {
  for (let at = 0; at < TILE_BYTES; at += 4) {
    if (tile[at] !== fill) return false;
  }
  return true;
}

/** The grey a color paints on a mask, with the same weights the blend modes use for luminance. */
export function maskValue([red, green, blue]: Rgb): number {
  return Math.round(0.3 * red + 0.59 * green + 0.11 * blue);
}

/** The mask that shows what is selected and hides the rest. */
export function maskFromSelection(selection: Selection): LayerMask {
  const tiles: TileMap = new Map();
  const { bounds, mask } = selection;
  forEachTile(bounds, (column, row, left, top, right, bottom) => {
    let tile: Tile | null = null;
    const originX = column * TILE_SIZE;
    const originY = row * TILE_SIZE;
    for (let y = top; y < bottom; y += 1) {
      let from = (y - bounds.y) * bounds.width + left - bounds.x;
      let at = ((y - originY) * TILE_SIZE + (left - originX)) * 4;
      for (let x = left; x < right; x += 1, from += 1, at += 4) {
        const value = mask[from] as number;
        if (value === 0) continue;
        tile ??= blankMaskTile(0).slice() as Tile;
        tile[at] = value;
        tile[at + 1] = value;
        tile[at + 2] = value;
      }
    }
    if (tile !== null) tiles.set(tileKey(column, row), tile);
  });
  return { tiles, fill: 0, enabled: true };
}

/** Swaps what is shown and hidden. Sparse areas stay sparse, because the fill flips with them. */
export function invertMask(mask: LayerMask): LayerMask {
  const tiles: TileMap = new Map();
  for (const [key, tile] of mask.tiles) {
    const next = tile.slice() as Tile;
    for (let at = 0; at < TILE_BYTES; at += 4) {
      const value = 255 - (tile[at] as number);
      next[at] = value;
      next[at + 1] = value;
      next[at + 2] = value;
    }
    tiles.set(key, next);
  }
  return { tiles, fill: mask.fill === 0 ? 255 : 0, enabled: mask.enabled };
}

/** One mask that hides whatever either of two masks hides. */
export function multiplyMasks(a: LayerMask, b: LayerMask): LayerMask {
  const fill: MaskFill = a.fill === 0 || b.fill === 0 ? 0 : 255;
  const tiles: TileMap = new Map();
  for (const key of new Set([...a.tiles.keys(), ...b.tiles.keys()])) {
    const first = a.tiles.get(key) ?? blankMaskTile(a.fill);
    const second = b.tiles.get(key) ?? blankMaskTile(b.fill);
    const tile = blankMaskTile(0).slice() as Tile;
    for (let at = 0; at < TILE_BYTES; at += 4) {
      const value = ((first[at] as number) * (second[at] as number)) / 255;
      tile[at] = value;
      tile[at + 1] = value;
      tile[at + 2] = value;
    }
    if (!isMaskTileBlank(tile, fill)) tiles.set(key, tile);
  }
  return { tiles, fill, enabled: a.enabled && b.enabled };
}

/** The bounds of the tile area this mask has painting in, or null if it is the same everywhere. */
export function maskTileBounds(mask: LayerMask, documentWidth: number, documentHeight: number) {
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const key of mask.tiles.keys()) {
    const column = key % 65536;
    const row = Math.floor(key / 65536);
    left = Math.min(left, column * TILE_SIZE);
    top = Math.min(top, row * TILE_SIZE);
    right = Math.max(right, Math.min(documentWidth, (column + 1) * TILE_SIZE));
    bottom = Math.max(bottom, Math.min(documentHeight, (row + 1) * TILE_SIZE));
  }
  if (right < left) return null;
  return { x: left, y: top, width: right - left, height: bottom - top } satisfies Rect;
}
