import { describe, expect, it } from "vitest";

import { intersectRect, unionRect, type Rect } from "./geometry";
import { blankMaskTile, isMaskTileBlank, type LayerMask, type MaskFill } from "./mask";
import { Painting } from "./painting";
import { coverageAt, selectionFromPolygon, trim, type Selection } from "./selection";
import {
  createTile,
  forEachTile,
  isTileEmpty,
  TILE_BYTES,
  TILE_SIZE,
  tileKey,
  type Tile,
  type TileMap,
} from "./tiles";
import {
  contentFrame,
  FloatingImage,
  isIdentity,
  liftMask,
  liftPaint,
  TransformPreview,
  transformSelection,
  type Affine,
  type Raster,
} from "./transform";

/**
 * Transforming as it was before it learned any shortcuts, kept word for word: sampling into one
 * big buffer, then laying that over a fresh copy of every tile. Everything the fast path does has
 * to come out as this does, byte for byte, so this is what it is held against.
 */
namespace reference {
  const EPSILON = 1e-6;

  function isUnscaled(matrix: Affine): boolean {
    return (
      Math.abs(matrix.a - 1) < EPSILON &&
      Math.abs(matrix.d - 1) < EPSILON &&
      Math.abs(matrix.b) < EPSILON &&
      Math.abs(matrix.c) < EPSILON
    );
  }

  function invert(matrix: Affine): Affine | null {
    const determinant = matrix.a * matrix.d - matrix.b * matrix.c;
    if (Math.abs(determinant) < EPSILON) return null;
    const a = matrix.d / determinant;
    const b = -matrix.b / determinant;
    const c = -matrix.c / determinant;
    const d = matrix.a / determinant;
    return {
      a,
      b,
      c,
      d,
      e: -(a * matrix.e + c * matrix.f),
      f: -(b * matrix.e + d * matrix.f),
    };
  }

  export function transformedBounds(rect: Rect, matrix: Affine): Rect {
    if (isUnscaled(matrix)) {
      return {
        x: rect.x + Math.round(matrix.e),
        y: rect.y + Math.round(matrix.f),
        width: rect.width,
        height: rect.height,
      };
    }
    let left = Infinity;
    let top = Infinity;
    let right = -Infinity;
    let bottom = -Infinity;
    for (const [x, y] of [
      [rect.x, rect.y],
      [rect.x + rect.width, rect.y],
      [rect.x, rect.y + rect.height],
      [rect.x + rect.width, rect.y + rect.height],
    ] as const) {
      const px = matrix.a * x + matrix.c * y + matrix.e;
      const py = matrix.b * x + matrix.d * y + matrix.f;
      left = Math.min(left, px);
      right = Math.max(right, px);
      top = Math.min(top, py);
      bottom = Math.max(bottom, py);
    }
    const x = Math.floor(left);
    const y = Math.floor(top);
    return { x, y, width: Math.ceil(right) - x, height: Math.ceil(bottom) - y };
  }

  interface Level {
    readonly width: number;
    readonly height: number;
    readonly pixels: Uint8ClampedArray;
  }

  function halve(level: Level): Level {
    const width = Math.max(1, Math.ceil(level.width / 2));
    const height = Math.max(1, Math.ceil(level.height / 2));
    const pixels = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const at = (y * width + x) * 4;
        for (let channel = 0; channel < 4; channel += 1) {
          let sum = 0;
          for (let dy = 0; dy < 2; dy += 1) {
            for (let dx = 0; dx < 2; dx += 1) {
              const sx = x * 2 + dx;
              const sy = y * 2 + dy;
              if (sx < level.width && sy < level.height) {
                sum += level.pixels[(sy * level.width + sx) * 4 + channel] as number;
              }
            }
          }
          pixels[at + channel] = sum / 4;
        }
      }
    }
    return { width, height, pixels };
  }

  export class FloatingImage {
    readonly bounds: Rect;
    readonly #levels: Level[];

    constructor({ bounds, pixels }: { bounds: Rect; pixels: Uint8ClampedArray }) {
      this.bounds = bounds;
      this.#levels = [{ width: bounds.width, height: bounds.height, pixels }];
    }

    #level(index: number): Level {
      while (this.#levels.length <= index) {
        this.#levels.push(halve(this.#levels.at(-1) as Level));
      }
      return this.#levels[index] as Level;
    }

    render(matrix: Affine, target: Rect, output: Uint8ClampedArray): void {
      output.fill(0, 0, target.width * target.height * 4);
      if (isUnscaled(matrix)) {
        this.#copy(Math.round(matrix.e), Math.round(matrix.f), target, output);
        return;
      }
      const inverse = invert(matrix);
      if (inverse === null) return;
      const scale = Math.min(Math.hypot(matrix.a, matrix.b), Math.hypot(matrix.c, matrix.d));
      const levelIndex = scale >= 0.5 ? 0 : Math.floor(Math.log2(1 / scale));
      const level = this.#level(levelIndex);
      const factor = 2 ** levelIndex;
      const { pixels, width, height } = level;
      const { bounds } = this;
      const maximumX = width - 1;
      const maximumY = height - 1;
      const stride = width * 4;
      const stepU = inverse.a / factor;
      const stepV = inverse.b / factor;
      const firstX = target.x + 0.5;

      for (let y = 0; y < target.height; y += 1) {
        const py = target.y + y + 0.5;
        let u = (inverse.a * firstX + inverse.c * py + inverse.e - bounds.x) / factor - 0.5;
        let v = (inverse.b * firstX + inverse.d * py + inverse.f - bounds.y) / factor - 0.5;
        let at = y * target.width * 4;
        for (let x = 0; x < target.width; x += 1, at += 4, u += stepU, v += stepV) {
          if (u >= 0 && v >= 0 && u < maximumX && v < maximumY) {
            const column = u | 0;
            const row = v | 0;
            const i00 = (row * width + column) * 4;
            const i10 = i00 + 4;
            const i01 = i00 + stride;
            const i11 = i01 + 4;
            const a00 = pixels[i00 + 3] as number;
            const a10 = pixels[i10 + 3] as number;
            const a01 = pixels[i01 + 3] as number;
            const a11 = pixels[i11 + 3] as number;
            if (a00 + a10 + a01 + a11 === 0) continue;
            const fx = u - column;
            const fy = v - row;
            const w11 = fx * fy;
            const w10 = fx - w11;
            const w01 = fy - w11;
            const w00 = 1 - fx - fy + w11;
            output[at] =
              (pixels[i00] as number) * w00 +
              (pixels[i10] as number) * w10 +
              (pixels[i01] as number) * w01 +
              (pixels[i11] as number) * w11;
            output[at + 1] =
              (pixels[i00 + 1] as number) * w00 +
              (pixels[i10 + 1] as number) * w10 +
              (pixels[i01 + 1] as number) * w01 +
              (pixels[i11 + 1] as number) * w11;
            output[at + 2] =
              (pixels[i00 + 2] as number) * w00 +
              (pixels[i10 + 2] as number) * w10 +
              (pixels[i01 + 2] as number) * w01 +
              (pixels[i11 + 2] as number) * w11;
            output[at + 3] = a00 * w00 + a10 * w10 + a01 * w01 + a11 * w11;
          } else if (u > -1 && v > -1 && u < width && v < height) {
            sampleEdge(pixels, width, height, u, v, output, at);
          }
        }
      }
    }

    #copy(dx: number, dy: number, target: Rect, output: Uint8ClampedArray): void {
      const { bounds } = this;
      const placed = {
        x: bounds.x + dx,
        y: bounds.y + dy,
        width: bounds.width,
        height: bounds.height,
      };
      const overlap = intersectRect(placed, target);
      if (overlap === null) return;
      const { pixels } = this.#level(0);
      for (let y = 0; y < overlap.height; y += 1) {
        const from = ((overlap.y + y - placed.y) * bounds.width + (overlap.x - placed.x)) * 4;
        const to = ((overlap.y + y - target.y) * target.width + (overlap.x - target.x)) * 4;
        output.set(pixels.subarray(from, from + overlap.width * 4), to);
      }
    }
  }

  function sampleEdge(
    pixels: Uint8ClampedArray,
    width: number,
    height: number,
    u: number,
    v: number,
    output: Uint8ClampedArray,
    at: number,
  ): void {
    const column = Math.floor(u);
    const row = Math.floor(v);
    const fx = u - column;
    const fy = v - row;
    const read = (x: number, y: number, channel: number) =>
      x >= 0 && y >= 0 && x < width && y < height
        ? (pixels[(y * width + x) * 4 + channel] as number)
        : 0;
    for (let channel = 0; channel < 4; channel += 1) {
      output[at + channel] =
        read(column, row, channel) * (1 - fx) * (1 - fy) +
        read(column + 1, row, channel) * fx * (1 - fy) +
        read(column, row + 1, channel) * (1 - fx) * fy +
        read(column + 1, row + 1, channel) * fx * fy;
    }
  }

  export function transformSelection(
    selection: Selection,
    matrix: Affine,
    documentWidth: number,
    documentHeight: number,
  ): Selection | null {
    const target = intersectRect(transformedBounds(selection.bounds, matrix), {
      x: 0,
      y: 0,
      width: documentWidth,
      height: documentHeight,
    });
    if (target === null) return null;
    const source = new Uint8ClampedArray(selection.mask.length * 4);
    for (let index = 0; index < selection.mask.length; index += 1) {
      source[index * 4 + 3] = selection.mask[index] as number;
    }
    const output = new Uint8ClampedArray(target.width * target.height * 4);
    new FloatingImage({ bounds: selection.bounds, pixels: source }).render(matrix, target, output);
    const mask = new Uint8Array(target.width * target.height);
    for (let index = 0; index < mask.length; index += 1) {
      mask[index] = output[index * 4 + 3] as number;
    }
    return trim({ bounds: target, mask });
  }

  /** One surface's preview: every tile the artwork reaches is rebuilt from scratch each frame. */
  export class Preview {
    shown: Rect | null = null;
    readonly #scratch = new Map<number, Tile>();
    #buffer = new Uint8ClampedArray(0);

    constructor(
      readonly floating: FloatingImage,
      readonly base: TileMap,
      readonly blank: Tile | null,
    ) {}

    draw(matrix: Affine, document: Rect, tiles: TileMap): Rect | null {
      const next = intersectRect(transformedBounds(this.floating.bounds, matrix), document);
      if (next !== null) {
        const size = next.width * next.height * 4;
        if (this.#buffer.length < size) this.#buffer = new Uint8ClampedArray(size);
        this.floating.render(matrix, next, this.#buffer);
      }
      const dirty = unionRect(this.shown, next);
      if (dirty === null) return null;
      const { base, blank } = this;
      const buffer = this.#buffer;
      const scratch = this.#scratch;
      forEachTile(dirty, (column, row) => {
        const key = tileKey(column, row);
        const tileRect = {
          x: column * TILE_SIZE,
          y: row * TILE_SIZE,
          width: TILE_SIZE,
          height: TILE_SIZE,
        };
        const overlap = next === null ? null : intersectRect(next, tileRect);
        const under = base.get(key);
        if (overlap === null || next === null) {
          if (under === undefined) tiles.delete(key);
          else tiles.set(key, under);
          return;
        }
        let tile = scratch.get(key);
        if (tile === undefined) {
          tile = createTile();
          scratch.set(key, tile);
        }
        if (under !== undefined) tile.set(under);
        else if (blank !== null) tile.set(blank);
        else tile.fill(0);
        for (let y = 0; y < overlap.height; y += 1) {
          let source = ((overlap.y + y - next.y) * next.width + (overlap.x - next.x)) * 4;
          let target = ((overlap.y + y - tileRect.y) * TILE_SIZE + (overlap.x - tileRect.x)) * 4;
          for (let x = 0; x < overlap.width; x += 1, source += 4, target += 4) {
            const alpha = buffer[source + 3] as number;
            if (alpha === 0) continue;
            if (alpha === 255) {
              tile[target] = buffer[source] as number;
              tile[target + 1] = buffer[source + 1] as number;
              tile[target + 2] = buffer[source + 2] as number;
              tile[target + 3] = 255;
              continue;
            }
            const keep = 1 - alpha / 255;
            tile[target] = (buffer[source] as number) + (tile[target] as number) * keep;
            tile[target + 1] = (buffer[source + 1] as number) + (tile[target + 1] as number) * keep;
            tile[target + 2] = (buffer[source + 2] as number) + (tile[target + 2] as number) * keep;
            tile[target + 3] = alpha + (tile[target + 3] as number) * keep;
          }
        }
        tiles.set(key, tile);
      });
      this.shown = next;
      return dirty;
    }
  }

  export function contentBounds(
    tiles: TileMap,
    selection: Selection | null,
    document: Rect,
  ): Rect | null {
    let left = Infinity;
    let top = Infinity;
    let right = -Infinity;
    let bottom = -Infinity;
    forEachTile(selection?.bounds ?? document, (column, row, x0, y0, x1, y1) => {
      const tile = tiles.get(tileKey(column, row));
      if (tile === undefined) return;
      const originX = column * TILE_SIZE;
      const originY = row * TILE_SIZE;
      for (let y = y0; y < y1; y += 1) {
        for (let x = x0; x < x1; x += 1) {
          if (tile[((y - originY) * TILE_SIZE + (x - originX)) * 4 + 3] === 0) continue;
          if (selection !== null && coverageAt(selection, x, y) === 0) continue;
          if (x < left) left = x;
          if (x > right) right = x;
          if (y < top) top = y;
          if (y > bottom) bottom = y;
        }
      }
    });
    if (right < left) return null;
    return { x: left, y: top, width: right - left + 1, height: bottom - top + 1 };
  }

  export function maskContentBounds(
    mask: { readonly tiles: TileMap; readonly fill: MaskFill },
    selection: Selection | null,
    document: Rect,
  ): Rect | null {
    let left = Infinity;
    let top = Infinity;
    let right = -Infinity;
    let bottom = -Infinity;
    forEachTile(selection?.bounds ?? document, (column, row, x0, y0, x1, y1) => {
      const tile = mask.tiles.get(tileKey(column, row));
      if (tile === undefined) return;
      const originX = column * TILE_SIZE;
      const originY = row * TILE_SIZE;
      for (let y = y0; y < y1; y += 1) {
        for (let x = x0; x < x1; x += 1) {
          if (tile[((y - originY) * TILE_SIZE + (x - originX)) * 4] === mask.fill) continue;
          if (selection !== null && coverageAt(selection, x, y) === 0) continue;
          if (x < left) left = x;
          if (x > right) right = x;
          if (y < top) top = y;
          if (y > bottom) bottom = y;
        }
      }
    });
    if (right < left) return null;
    return { x: left, y: top, width: right - left + 1, height: bottom - top + 1 };
  }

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

  function lift(
    layer: { tiles: TileMap },
    selection: Selection,
    area: Rect,
    into: { readonly rect: Rect; readonly pixels: Uint8ClampedArray },
  ): void {
    forEachTile(area, (column, row, left, top, right, bottom) => {
      const key = tileKey(column, row);
      const tile = layer.tiles.get(key);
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
          const to = ((y - into.rect.y) * into.rect.width + (x - into.rect.x)) * 4;
          for (let channel = 0; channel < 4; channel += 1) {
            into.pixels[to + channel] = ((tile[at + channel] as number) * coverage) / 255;
          }
          copy ??= tile.slice() as Tile;
          const keep = (255 - coverage) / 255;
          for (let channel = 0; channel < 4; channel += 1) {
            copy[at + channel] = (tile[at + channel] as number) * keep;
          }
        }
      }
      if (copy === null) return;
      const after = isTileEmpty(copy) ? null : copy;
      if (after === null) layer.tiles.delete(key);
      else layer.tiles.set(key, after);
    });
  }

  export function liftPaint(tiles: TileMap, selection: Selection | null, frame: Rect) {
    const pixels = new Uint8ClampedArray(frame.width * frame.height * 4);
    const layer = { tiles };
    if (selection === null) {
      copyTiles(tiles, frame, pixels);
      layer.tiles = new Map();
    } else {
      layer.tiles = new Map(tiles);
      lift(layer, selection, frame, { rect: frame, pixels });
    }
    return { pixels, base: new Map(layer.tiles) };
  }

  export function liftMask(
    original: TileMap,
    fill: MaskFill,
    selection: Selection | null,
    frame: Rect,
  ) {
    const pixels = new Uint8ClampedArray(frame.width * frame.height * 4);
    const base: TileMap = selection === null ? new Map() : new Map(original);
    forEachTile(frame, (column, row, left, top, right, bottom) => {
      const key = tileKey(column, row);
      const tile = original.get(key);
      if (tile === undefined) return;
      const originX = column * TILE_SIZE;
      const originY = row * TILE_SIZE;
      let copy: Tile | null = null;
      for (let y = top; y < bottom; y += 1) {
        for (let x = left; x < right; x += 1) {
          const coverage = selection === null ? 255 : coverageAt(selection, x, y);
          if (coverage === 0) continue;
          const at = ((y - originY) * TILE_SIZE + (x - originX)) * 4;
          const value = tile[at] as number;
          const difference = Math.abs(value - fill);
          if (difference === 0) continue;
          const to = ((y - frame.y) * frame.width + (x - frame.x)) * 4;
          const lifted = (difference * coverage) / 255;
          const ink = fill === 0 ? lifted : 0;
          pixels[to] = ink;
          pixels[to + 1] = ink;
          pixels[to + 2] = ink;
          pixels[to + 3] = lifted;
          if (selection === null) continue;
          copy ??= tile.slice() as Tile;
          const left_ = value + ((fill - value) * coverage) / 255;
          copy[at] = left_;
          copy[at + 1] = left_;
          copy[at + 2] = left_;
        }
      }
      if (copy !== null) {
        if (isMaskTileBlank(copy, fill)) base.delete(key);
        else base.set(key, copy);
      }
    });
    return { pixels, base };
  }
}

/** The same numbers every run, so a failure can be found again. */
function randomFrom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

type Kind = "noise" | "flat" | "blocks" | "opaque" | "stray" | "soft" | "sparse" | "ink" | "grey";
const KINDS: readonly Kind[] = [
  "noise",
  "flat",
  "blocks",
  "opaque",
  "stray",
  "soft",
  "sparse",
  "ink",
  "grey",
];

/** One pixel of a kind of artwork. `stray` leaves color where there is no alpha. */
function paint(
  kind: Kind,
  random: () => number,
  x: number,
  y: number,
  out: Uint8ClampedArray,
  at: number,
): void {
  let alpha = 0;
  let red = 200;
  let green = 60;
  let blue = 120;
  if (kind === "noise") {
    alpha = Math.floor(random() * 256);
    red = random() * 256;
    green = random() * 256;
    blue = random() * 256;
  } else if (kind === "flat") {
    alpha = 178;
  } else if (kind === "blocks") {
    // Large flat areas with hard edges and holes, bigger than the squares sampling looks for.
    const cell = (Math.floor(x / 45) * 7 + Math.floor(y / 70) * 13) % 5;
    alpha = cell === 0 ? 0 : cell === 1 ? 255 : 90;
    if (cell === 2) red = 20;
  } else if (kind === "opaque") {
    alpha = 255;
    red = (x * 3) & 255;
    green = (y * 5) & 255;
  } else if (kind === "stray") {
    alpha = random() < 0.5 ? 0 : Math.floor(random() * 256);
    if (alpha === 0) {
      out[at] = 50;
      out[at + 2] = 7;
      return;
    }
  } else if (kind === "soft") {
    alpha = Math.max(0, Math.min(255, Math.round(255 - Math.hypot(x - 90, y - 70) * 2.4)));
  } else if (kind === "ink") {
    // Black with a soft edge: no color at all, under an alpha that changes.
    alpha = Math.max(0, Math.min(255, Math.round(300 - Math.abs((x % 40) - 20) * 30 + y)));
    red = 0;
    green = 0;
    blue = 0;
  } else if (kind === "grey") {
    alpha = 60 + Math.floor(random() * 196);
    red = Math.floor(random() * 256);
    green = red;
    blue = red;
  } else {
    alpha = random() < 0.03 ? 255 : 0;
  }
  if (alpha === 0) return;
  out[at] = Math.min(alpha, red);
  out[at + 1] = Math.min(alpha, green);
  out[at + 2] = Math.min(alpha, blue);
  out[at + 3] = alpha;
}

function randomRaster(random: () => number, kind: Kind, bounds: Rect): Raster {
  const pixels = new Uint8ClampedArray(bounds.width * bounds.height * 4);
  for (let y = 0; y < bounds.height; y += 1) {
    for (let x = 0; x < bounds.width; x += 1) {
      paint(kind, random, x, y, pixels, (y * bounds.width + x) * 4);
    }
  }
  return { bounds, pixels };
}

function randomTile(random: () => number, kind: Kind): Tile {
  const tile = createTile();
  for (let y = 0; y < TILE_SIZE; y += 1) {
    for (let x = 0; x < TILE_SIZE; x += 1) {
      paint(kind, random, x, y, tile, (y * TILE_SIZE + x) * 4);
    }
  }
  return tile;
}

function randomTiles(random: () => number, document: Rect, density: number): TileMap {
  const tiles: TileMap = new Map();
  forEachTile(document, (column, row) => {
    if (random() >= density) return;
    const kind = KINDS[Math.floor(random() * KINDS.length)] as Kind;
    tiles.set(tileKey(column, row), randomTile(random, kind));
  });
  return tiles;
}

function randomMaskTiles(random: () => number, document: Rect, fill: MaskFill): TileMap {
  const tiles: TileMap = new Map();
  for (const [key, source] of randomTiles(random, document, 0.7)) {
    const tile = blankMaskTile(fill).slice() as Tile;
    for (let at = 0; at < TILE_BYTES; at += 4) {
      const value = source[at + 3] as number;
      tile[at] = value;
      tile[at + 1] = value;
      tile[at + 2] = value;
    }
    tiles.set(key, tile);
  }
  return tiles;
}

function randomSelection(random: () => number, document: Rect): Selection | null {
  const points: number[] = [];
  const count = 3 + Math.floor(random() * 5);
  for (let index = 0; index < count; index += 1) {
    points.push(random() * document.width * 1.1 - 10, random() * document.height * 1.1 - 10);
  }
  return selectionFromPolygon(points, document.width, document.height);
}

function randomRect(random: () => number, document: Rect, most: number): Rect {
  const width = 1 + Math.floor(random() * Math.min(most, document.width));
  const height = 1 + Math.floor(random() * Math.min(most, document.height));
  return {
    x: Math.floor(random() * (document.width - width + 1)),
    y: Math.floor(random() * (document.height - height + 1)),
    width,
    height,
  };
}

/** Turning and scaling about a point, the way the handles on screen do. */
function about(x: number, y: number, angle: number, scaleX: number, scaleY = scaleX): Affine {
  const a = Math.cos(angle) * scaleX;
  const b = Math.sin(angle) * scaleX;
  const c = -Math.sin(angle) * scaleY;
  const d = Math.cos(angle) * scaleY;
  return { a, b, c, d, e: x - a * x - c * y, f: y - b * x - d * y };
}

function randomMatrix(random: () => number, bounds: Rect, document: Rect): Affine {
  const centerX = bounds.x + bounds.width / 2;
  const centerY = bounds.y + bounds.height / 2;
  const pick = random();
  if (pick < 0.3) {
    // A move, sometimes by a fraction, sometimes most or all of the way off the painting.
    const far = random() < 0.25 ? 3 : 0.6;
    return {
      a: 1,
      b: 0,
      c: 0,
      d: 1,
      e: (random() - 0.5) * document.width * far * (random() < 0.5 ? 1 : 0.1),
      f: (random() - 0.5) * document.height * far,
    };
  }
  if (pick < 0.55) return about(centerX, centerY, (random() - 0.5) * 6, 0.5 + random() * 1.5);
  if (pick < 0.7) return about(centerX, centerY, (random() - 0.5) * 2, 0.05 + random() * 0.45);
  if (pick < 0.8)
    return about(centerX, centerY, 0, random() < 0.5 ? -1 : 1, random() < 0.5 ? -1 : 1);
  if (pick < 0.9) return about(centerX, centerY, random() * 3, 0.2 + random() * 3, 0.2 + random());
  if (pick < 0.95) return about(centerX, centerY, 0, 2, 2);
  return { a: 0, b: 0, c: 0, d: 0, e: 5, f: 5 };
}

function firstDifference(a: Uint8ClampedArray, b: Uint8ClampedArray, length = a.length): number {
  for (let at = 0; at < length; at += 1) if (a[at] !== b[at]) return at;
  return -1;
}

/** The same tiles, under the same keys, in the same order, with the same bytes. */
function expectSameTiles(actual: TileMap, expected: TileMap, where: string): void {
  expect([...actual.keys()], where).toEqual([...expected.keys()]);
  for (const [key, tile] of expected) {
    const differs = firstDifference(actual.get(key) as Tile, tile);
    expect(differs, `${where}, tile ${key} at byte ${differs}`).toBe(-1);
  }
}

function copyOf(tiles: TileMap): TileMap {
  return new Map([...tiles].map(([key, tile]) => [key, tile.slice() as Tile]));
}

describe("FloatingImage.render against plain sampling", () => {
  for (const kind of KINDS) {
    it(`draws ${kind} artwork the same at any angle and scale`, () => {
      const random = randomFrom(KINDS.indexOf(kind) + 1);
      const document = { x: 0, y: 0, width: 700, height: 520 };
      for (let round = 0; round < 14; round += 1) {
        const bounds = randomRect(random, document, round % 5 === 0 ? 6 : 400);
        const raster = randomRaster(random, kind, bounds);
        const fast = new FloatingImage(raster);
        const plain = new reference.FloatingImage(raster);
        for (let frame = 0; frame < 6; frame += 1) {
          const matrix = randomMatrix(random, bounds, document);
          const target = random() < 0.5 ? document : randomRect(random, document, 500);
          const size = target.width * target.height * 4;
          const expected = new Uint8ClampedArray(size).fill(77);
          const actual = new Uint8ClampedArray(size).fill(99);
          plain.render(matrix, target, expected);
          fast.render(matrix, target, actual);
          const differs = firstDifference(actual, expected);
          expect(differs, `round ${round} frame ${frame} at byte ${differs}`).toBe(-1);
        }
      }
    });
  }

  it("draws into, and from, pixels that start partway into their buffer", () => {
    const random = randomFrom(404);
    const bounds = { x: 20, y: 30, width: 90, height: 60 };
    const whole = randomRaster(random, "noise", bounds);
    const odd = new Uint8ClampedArray(
      new ArrayBuffer(whole.pixels.length + 8),
      1,
      whole.pixels.length,
    );
    odd.set(whole.pixels);
    const target = { x: 0, y: 0, width: 200, height: 150 };
    const size = target.width * target.height * 4;
    for (const matrix of [about(60, 60, 0.4, 1.3), { a: 1, b: 0, c: 0, d: 1, e: 7.4, f: -3 }]) {
      const expected = new Uint8ClampedArray(size);
      new reference.FloatingImage(whole).render(matrix, target, expected);
      const actual = new Uint8ClampedArray(new ArrayBuffer(size + 8), 3, size);
      new FloatingImage({ bounds, pixels: odd as Uint8ClampedArray<ArrayBuffer> }).render(
        matrix,
        target,
        actual,
      );
      expect(firstDifference(actual, expected, size)).toBe(-1);
    }
  });
});

describe("TransformPreview against rebuilding every tile", () => {
  const document = { x: 0, y: 0, width: 700, height: 520 };

  function scenario(seed: number, kind: Kind, surface: "paint" | "over paint" | MaskFill): void {
    const random = randomFrom(seed);
    const blank = typeof surface === "number" ? blankMaskTile(surface) : null;
    const base =
      surface === "paint"
        ? new Map()
        : typeof surface === "number"
          ? randomMaskTiles(random, document, surface)
          : randomTiles(random, document, 0.6);
    const untouched = copyOf(base);
    const bounds = randomRect(random, document, seed % 3 === 0 ? 700 : 300);
    const raster = randomRaster(random, kind, bounds);
    const fast = new TransformPreview(new FloatingImage(raster), base, blank);
    const plain = new reference.Preview(new reference.FloatingImage(raster), base, blank);
    const actual: TileMap = new Map(base);
    const expected: TileMap = new Map(base);
    /** What a display that only re-reads the areas it is told about would be showing. */
    const display = new Map<Tile, Uint8ClampedArray>();
    let matrix: Affine = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
    for (let frame = 0; frame < 16; frame += 1) {
      // Now and then the same placement twice, as a slow drag gives.
      if (frame === 0 || random() > 0.15)
        matrix = frame === 0 ? matrix : randomMatrix(random, bounds, document);
      const where = `seed ${seed} frame ${frame} ${JSON.stringify(matrix)}`;
      const writes: (readonly [Tile, Rect])[] = [];
      const dirty = fast.draw(matrix, document, actual, (tile, area) => writes.push([tile, area]));
      expect(dirty, where).toEqual(plain.draw(matrix, document, expected));
      expect(fast.shown, where).toEqual(plain.shown);
      expectSameTiles(actual, expected, where);
      for (const [tile, area] of writes) {
        const shown = display.get(tile);
        if (shown === undefined) continue;
        expect(area.x >= 0 && area.y >= 0 && area.width > 0 && area.height > 0, where).toBe(true);
        expect(area.x + area.width <= TILE_SIZE && area.y + area.height <= TILE_SIZE, where).toBe(
          true,
        );
        for (let y = area.y; y < area.y + area.height; y += 1) {
          const from = (y * TILE_SIZE + area.x) * 4;
          shown.set(tile.subarray(from, from + area.width * 4), from);
        }
      }
      for (const tile of actual.values()) {
        const shown = display.get(tile);
        if (shown === undefined) display.set(tile, tile.slice());
        else expect(firstDifference(shown, tile), `${where}, a write went unreported`).toBe(-1);
      }
      // A tile the artwork does not reach is the surface's own tile again, not a copy of it.
      for (const [key, tile] of base) {
        if (expected.get(key) === tile) expect(actual.get(key), where).toBe(tile);
      }
    }
    expectSameTiles(base, untouched, `seed ${seed}, a committed tile was written to`);
  }

  for (const surface of ["paint", "over paint", 0, 255] as const) {
    it(`matches frame after frame on ${typeof surface === "number" ? `a mask filled with ${surface}` : surface}`, () => {
      for (let index = 0; index < KINDS.length * 2; index += 1) {
        scenario(
          index * 17 + (typeof surface === "number" ? surface + 3 : surface.length),
          KINDS[index % KINDS.length] as Kind,
          surface,
        );
      }
    });
  }
});

describe("lifting against the plain versions", () => {
  const document = { x: 0, y: 0, width: 600, height: 500 };

  it("finds the same frame around paint and around a mask", () => {
    const random = randomFrom(11);
    for (let round = 0; round < 40; round += 1) {
      const selection = round % 3 === 0 ? null : randomSelection(random, document);
      const tiles = randomTiles(random, document, round % 4 === 0 ? 0.2 : 0.7);
      expect(contentFrame(tiles, 3, 0, selection, document), `paint ${round}`).toEqual(
        reference.contentBounds(tiles, selection, document),
      );
      const fill: MaskFill = round % 2 === 0 ? 0 : 255;
      const mask = { tiles: randomMaskTiles(random, document, fill), fill };
      expect(contentFrame(mask.tiles, 0, fill, selection, document), `mask ${round}`).toEqual(
        reference.maskContentBounds(mask, selection, document),
      );
    }
  });

  it("finds a single painted pixel wherever it is", () => {
    const random = randomFrom(12);
    for (let round = 0; round < 60; round += 1) {
      const tiles: TileMap = new Map();
      for (let dots = 1 + Math.floor(random() * 3); dots > 0; dots -= 1) {
        const x = Math.floor(random() * document.width);
        const y = Math.floor(random() * document.height);
        const key = tileKey(Math.floor(x / TILE_SIZE), Math.floor(y / TILE_SIZE));
        const tile = tiles.get(key) ?? createTile();
        tile[((y % TILE_SIZE) * TILE_SIZE + (x % TILE_SIZE)) * 4 + 3] = 9;
        tiles.set(key, tile);
      }
      expect(contentFrame(tiles, 3, 0, null, document)).toEqual(
        reference.contentBounds(tiles, null, document),
      );
    }
  });

  it("lifts paint the same, with and without a selection", () => {
    const random = randomFrom(13);
    for (let round = 0; round < 30; round += 1) {
      const selection = round % 3 === 0 ? null : randomSelection(random, document);
      const tiles = randomTiles(random, document, 0.7);
      const untouched = copyOf(tiles);
      const frame = reference.contentBounds(tiles, selection, document);
      if (frame === null) continue;
      const expected = reference.liftPaint(tiles, selection, frame);
      const actual = liftPaint(tiles, selection, frame);
      expect(firstDifference(actual.pixels, expected.pixels), `round ${round}`).toBe(-1);
      expectSameTiles(actual.base, expected.base, `round ${round}`);
      expectSameTiles(tiles, untouched, `round ${round}, a committed tile was written to`);
      for (const [key, tile] of expected.base) {
        if (tiles.get(key) === tile) expect(actual.base.get(key)).toBe(tile);
      }
    }
  });

  it("lifts a mask the same, with and without a selection", () => {
    const random = randomFrom(14);
    for (let round = 0; round < 30; round += 1) {
      const selection = round % 3 === 0 ? null : randomSelection(random, document);
      const fill: MaskFill = round % 2 === 0 ? 0 : 255;
      const tiles = randomMaskTiles(random, document, fill);
      const untouched = copyOf(tiles);
      const frame = reference.maskContentBounds({ tiles, fill }, selection, document);
      if (frame === null) continue;
      const expected = reference.liftMask(tiles, fill, selection, frame);
      const actual = liftMask(tiles, fill, selection, frame);
      expect(firstDifference(actual.pixels, expected.pixels), `round ${round}`).toBe(-1);
      expectSameTiles(actual.base, expected.base, `round ${round}`);
      expectSameTiles(tiles, untouched, `round ${round}, a committed tile was written to`);
    }
  });
});

describe("transformSelection against drawing it as artwork", () => {
  it("matches for moves, turns, and scales", () => {
    const random = randomFrom(15);
    const document = { x: 0, y: 0, width: 600, height: 500 };
    for (let round = 0; round < 60; round += 1) {
      const selection = randomSelection(random, document);
      if (selection === null) continue;
      // Half of them soft at the edges, since a hard selection is nearly all one value.
      const soft =
        round % 2 === 0
          ? selection
          : {
              bounds: selection.bounds,
              mask: selection.mask.map((value, index) => (value * ((index * 7) % 256)) >> 8),
            };
      const matrix = randomMatrix(random, soft.bounds, document);
      const expected = reference.transformSelection(soft, matrix, document.width, document.height);
      const actual = transformSelection(soft, matrix, document.width, document.height);
      const where = `round ${round} ${JSON.stringify(matrix)}`;
      expect(actual?.bounds, where).toEqual(expected?.bounds);
      if (actual === null || expected === null) continue;
      expect(
        firstDifference(new Uint8ClampedArray(actual.mask), new Uint8ClampedArray(expected.mask)),
        where,
      ).toBe(-1);
    }
  });
});

describe("a painting being transformed, against the plain steps", () => {
  const WIDTH = 520;
  const HEIGHT = 400;
  const document = { x: 0, y: 0, width: WIDTH, height: HEIGHT };

  function paintOn(painting: Painting, random: () => number, strokes: number): void {
    for (let stroke = 0; stroke < strokes; stroke += 1) {
      painting.beginStroke({
        tool: "paint",
        brush: random() < 0.5 ? "ink" : "soft",
        color: [random() * 255, random() * 255, random() * 255],
        size: 10 + random() * 90,
        opacity: 0.3 + random() * 0.7,
      });
      painting.addSamples([
        { x: random() * WIDTH, y: random() * HEIGHT, pressure: 0.4 + random() * 0.6 },
        { x: random() * WIDTH, y: random() * HEIGHT, pressure: 0.4 + random() * 0.6 },
      ]);
      painting.endStroke();
    }
  }

  function check(seed: number, withSelection: boolean, withMask: boolean, onMask: boolean): void {
    const random = randomFrom(seed);
    const painting = new Painting(WIDTH, HEIGHT);
    paintOn(painting, random, 6);
    const layer = painting.layers[0] as Painting["layers"][number];
    if (withMask) {
      painting.setSelection(randomSelection(random, document));
      painting.addMask(layer.id);
      painting.setSelection(null);
      painting.selectLayer(layer.id, true);
      paintOn(painting, random, 3);
      painting.selectLayer(layer.id, onMask);
    }
    if (withSelection) painting.setSelection(randomSelection(random, document));
    const { selection } = painting;
    const paintBefore = layer.tiles;
    const mask = layer.mask as LayerMask | null;
    const maskBefore = mask === null ? null : new Map(mask.tiles);

    const parts: {
      preview: reference.Preview;
      tiles: TileMap;
      owner: () => TileMap;
      fill: MaskFill | null;
    }[] = [];
    const liftedMask = (frame: Rect) => {
      const { fill } = mask as LayerMask;
      const lifted = reference.liftMask(maskBefore as TileMap, fill, selection, frame);
      parts.push({
        preview: new reference.Preview(
          new reference.FloatingImage({ bounds: frame, pixels: lifted.pixels }),
          lifted.base,
          blankMaskTile(fill),
        ),
        tiles: new Map(lifted.base),
        owner: () => (layer.mask as LayerMask).tiles,
        fill,
      });
    };
    let frame: Rect | null;
    if (onMask && mask !== null) {
      frame = reference.maskContentBounds(mask, selection, document);
      if (frame !== null) liftedMask(frame);
    } else {
      frame = reference.contentBounds(paintBefore, selection, document);
      if (frame !== null) {
        const lifted = reference.liftPaint(paintBefore, selection, frame);
        parts.push({
          preview: new reference.Preview(
            new reference.FloatingImage({ bounds: frame, pixels: lifted.pixels }),
            lifted.base,
            null,
          ),
          tiles: new Map(lifted.base),
          owner: () => layer.tiles,
          fill: null,
        });
        if (mask !== null) {
          const reach = reference.maskContentBounds(mask, selection, document);
          if (reach !== null) liftedMask(reach);
        }
      }
    }
    expect(painting.beginTransform(), `seed ${seed}`).toEqual(frame);
    if (frame === null) return;

    let matrix: Affine = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
    for (let step = 0; step < 6; step += 1) {
      const where = `seed ${seed} step ${step} ${JSON.stringify(matrix)}`;
      let dirty: Rect | null = null;
      for (const part of parts)
        dirty = unionRect(dirty, part.preview.draw(matrix, document, part.tiles));
      if (step > 0) expect(painting.setTransform(matrix), where).toEqual(dirty);
      for (const part of parts) expectSameTiles(part.owner(), part.tiles, where);
      matrix = randomMatrix(random, frame, document);
    }

    painting.commitTransform(matrix);
    if (isIdentity(matrix)) {
      // Not moving anything leaves no trace at all, so the layer has its own tiles back.
      expect(layer.tiles).toBe(paintBefore);
      expect(painting.selection).toBe(selection);
      return;
    }
    for (const part of parts) {
      part.preview.draw(matrix, document, part.tiles);
      for (const [key, tile] of part.tiles) {
        const blank = part.fill === null ? isTileEmpty(tile) : isMaskTileBlank(tile, part.fill);
        if (blank) part.tiles.delete(key);
      }
      expectSameTiles(part.owner(), part.tiles, `seed ${seed} committed ${JSON.stringify(matrix)}`);
    }
    if (selection !== null) {
      const expected = reference.transformSelection(selection, matrix, WIDTH, HEIGHT);
      const moved = painting.selection;
      expect(moved?.bounds).toEqual(expected?.bounds);
      if (moved !== null && expected !== null) {
        const differs = firstDifference(
          new Uint8ClampedArray(moved.mask),
          new Uint8ClampedArray(expected.mask),
        );
        expect(differs, `seed ${seed}, the selection at ${differs}`).toBe(-1);
      }
    }

    // Undo hands back the very tiles that were there, which is how history stays light.
    painting.undo();
    expect([...layer.tiles.keys()].sort()).toEqual([...paintBefore.keys()].sort());
    for (const [key, tile] of paintBefore) expect(layer.tiles.get(key)).toBe(tile);
    if (maskBefore !== null) {
      const restored = (layer.mask as LayerMask).tiles;
      expect([...restored.keys()].sort()).toEqual([...maskBefore.keys()].sort());
      for (const [key, tile] of maskBefore) expect(restored.get(key)).toBe(tile);
    }
  }

  it("moves, turns, and commits a whole layer the same", () => {
    for (let seed = 1; seed <= 6; seed += 1) check(seed, false, false, false);
  });

  it("does the same for what a selection holds", () => {
    for (let seed = 11; seed <= 16; seed += 1) check(seed, true, false, false);
  });

  it("does the same for a layer with a mask riding along", () => {
    for (let seed = 21; seed <= 24; seed += 1) check(seed, seed % 2 === 0, true, false);
  });

  it("does the same for a mask on its own", () => {
    for (let seed = 31; seed <= 34; seed += 1) check(seed, seed % 2 === 0, true, true);
  });
});
