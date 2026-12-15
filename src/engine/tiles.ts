import type { Rect } from "./geometry";

export const TILE_SIZE = 256;
export const TILE_PIXELS = TILE_SIZE * TILE_SIZE;
export const TILE_BYTES = TILE_PIXELS * 4;

/**
 * Premultiplied sRGB RGBA8. A committed tile is never mutated: painting replaces it with a copy, so
 * history can hold references instead of snapshots.
 */
export type Tile = Uint8ClampedArray<ArrayBuffer>;
export type TileMap = Map<number, Tile>;

export function tileKey(column: number, row: number): number {
  return row * 65536 + column;
}

export function createTile(): Tile {
  return new Uint8ClampedArray(TILE_BYTES);
}

export function isTileEmpty(tile: Tile): boolean {
  for (let index = 3; index < TILE_BYTES; index += 4) {
    if (tile[index] !== 0) return false;
  }
  return true;
}

/** Calls back once per tile overlapping `rect`, with the overlap in document coordinates. */
export function forEachTile(
  rect: Rect,
  visit: (
    column: number,
    row: number,
    left: number,
    top: number,
    right: number,
    bottom: number,
  ) => void,
): void {
  const right = rect.x + rect.width;
  const bottom = rect.y + rect.height;
  const lastColumn = Math.floor((right - 1) / TILE_SIZE);
  const lastRow = Math.floor((bottom - 1) / TILE_SIZE);
  for (let row = Math.floor(rect.y / TILE_SIZE); row <= lastRow; row += 1) {
    for (let column = Math.floor(rect.x / TILE_SIZE); column <= lastColumn; column += 1) {
      visit(
        column,
        row,
        Math.max(rect.x, column * TILE_SIZE),
        Math.max(rect.y, row * TILE_SIZE),
        Math.min(right, (column + 1) * TILE_SIZE),
        Math.min(bottom, (row + 1) * TILE_SIZE),
      );
    }
  }
}

/** Splits a premultiplied image into sparse tiles at its document position. */
export function tilesFromImage(rgba: Uint8ClampedArray, rect: Rect): TileMap {
  const tiles: TileMap = new Map();
  forEachTile(rect, (column, row, left, top, right, bottom) => {
    const tile = createTile();
    let occupied = false;
    for (let y = top; y < bottom; y += 1) {
      let source = ((y - rect.y) * rect.width + (left - rect.x)) * 4;
      let target = ((y - row * TILE_SIZE) * TILE_SIZE + (left - column * TILE_SIZE)) * 4;
      for (let x = left; x < right; x += 1) {
        const alpha = rgba[source + 3] as number;
        if (alpha !== 0) {
          occupied = true;
          tile[target] = rgba[source] as number;
          tile[target + 1] = rgba[source + 1] as number;
          tile[target + 2] = rgba[source + 2] as number;
          tile[target + 3] = alpha;
        }
        source += 4;
        target += 4;
      }
    }
    if (occupied) tiles.set(tileKey(column, row), tile);
  });
  return tiles;
}
