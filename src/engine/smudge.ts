import type { Rect } from "./geometry";
import { coverageAt, type Selection } from "./selection";
import { forEachTile, TILE_SIZE, tileKey, type Tile } from "./tiles";

/**
 * How quickly the tip takes on what was on the layer before this stroke. It never picks up its own
 * trail, or a smear would run on as a solid tube. So paint fades away over bare canvas within a few
 * brush widths, and stays at full strength over solid paint.
 */
const PICKUP = 0.06;
/** Light pressure still moves paint, and full pressure moves it at the chosen strength. */
const LIGHTEST_PRESS = 0.35;

/** The layer as the tip sees it. Writing goes through copies, so undo keeps what it holds. */
export interface SmudgeSurface {
  read(key: number): Tile | undefined;
  /** The tile as it was when this stroke began. */
  original(key: number): Tile | undefined;
  write(key: number): Tile;
  wrote(tile: Tile, area: Rect): void;
}

/**
 * A round tip carrying a small picture of the paint it has passed over, which it lays down as it goes
 * and slowly replaces with what it finds. Colors and alpha mix together while premultiplied, so paint
 * dragged onto bare canvas thins out instead of bringing a dark fringe with it.
 */
export class SmudgeTip {
  readonly #surface: SmudgeSurface;
  readonly #selection: Selection | null;
  readonly #strength: number;
  readonly #documentWidth: number;
  readonly #documentHeight: number;
  /** Alpha lock: the tip recolors what is there, and cannot thin it or carry it onto bare canvas. */
  readonly #keepAlpha: boolean;
  readonly #half: number;
  readonly #side: number;
  /** Premultiplied, and fractional so that a slow fade is not lost to rounding. */
  readonly #carried: Float32Array;
  #loaded = false;

  constructor(
    surface: SmudgeSurface,
    selection: Selection | null,
    strength: number,
    maximumRadius: number,
    documentWidth: number,
    documentHeight: number,
    keepAlpha = false,
  ) {
    this.#surface = surface;
    this.#selection = selection;
    this.#strength = strength;
    this.#documentWidth = documentWidth;
    this.#documentHeight = documentHeight;
    this.#keepAlpha = keepAlpha;
    this.#half = Math.ceil(maximumRadius) + 1;
    this.#side = this.#half * 2 + 1;
    this.#carried = new Float32Array(this.#side * this.#side * 4);
  }

  /** Returns the area it may have changed, which is empty only if off the painting. */
  dab(x: number, y: number, radius: number, pressure: number): Rect | null {
    const reach = Math.min(radius, this.#half - 1);
    const centerX = Math.round(x);
    const centerY = Math.round(y);
    if (!this.#loaded) {
      this.#load(centerX, centerY);
      this.#loaded = true;
      return null;
    }
    const left = Math.max(0, centerX - Math.ceil(reach));
    const top = Math.max(0, centerY - Math.ceil(reach));
    const right = Math.min(this.#documentWidth, centerX + Math.ceil(reach) + 1);
    const bottom = Math.min(this.#documentHeight, centerY + Math.ceil(reach) + 1);
    if (right <= left || bottom <= top) return null;
    const rect = { x: left, y: top, width: right - left, height: bottom - top };
    const press = LIGHTEST_PRESS + (1 - LIGHTEST_PRESS) * pressure;
    const strength = this.#strength * press;
    const carried = this.#carried;
    const selection = this.#selection;
    const side = this.#side;
    const half = this.#half;

    forEachTile(rect, (column, row, x0, y0, x1, y1) => {
      const key = tileKey(column, row);
      const originX = column * TILE_SIZE;
      const originY = row * TILE_SIZE;
      let tile = this.#surface.read(key);
      const original = this.#surface.original(key);
      let written = false;
      for (let py = y0; py < y1; py += 1) {
        const dy = py - centerY;
        for (let px = x0; px < x1; px += 1) {
          const dx = px - centerX;
          const distance = Math.sqrt(dx * dx + dy * dy) / reach;
          if (distance >= 1) continue;
          const falloff = 1 - distance * distance;
          let amount = falloff * falloff * strength;
          if (selection !== null) amount *= coverageAt(selection, px, py) / 255;
          const at = ((dy + half) * side + dx + half) * 4;
          const byte = ((py - originY) * TILE_SIZE + (px - originX)) * 4;
          const red = tile === undefined ? 0 : (tile[byte] as number);
          const green = tile === undefined ? 0 : (tile[byte + 1] as number);
          const blue = tile === undefined ? 0 : (tile[byte + 2] as number);
          const alpha = tile === undefined ? 0 : (tile[byte + 3] as number);
          const carriedRed = carried[at] as number;
          const carriedGreen = carried[at + 1] as number;
          const carriedBlue = carried[at + 2] as number;
          const carriedAlpha = carried[at + 3] as number;
          const originalRed = original === undefined ? 0 : (original[byte] as number);
          const originalGreen = original === undefined ? 0 : (original[byte + 1] as number);
          const originalBlue = original === undefined ? 0 : (original[byte + 2] as number);
          const originalAlpha = original === undefined ? 0 : (original[byte + 3] as number);
          carried[at] = carriedRed + (originalRed - carriedRed) * PICKUP;
          carried[at + 1] = carriedGreen + (originalGreen - carriedGreen) * PICKUP;
          carried[at + 2] = carriedBlue + (originalBlue - carriedBlue) * PICKUP;
          carried[at + 3] = carriedAlpha + (originalAlpha - carriedAlpha) * PICKUP;
          if (amount === 0) continue;
          if (this.#keepAlpha && alpha === 0) continue;
          const nextAlpha = alpha + (carriedAlpha - alpha) * amount;
          // Writes that would change nothing make no copies, so a stroke over bare canvas is no edit.
          if (
            Math.abs(nextAlpha - alpha) < 0.5 &&
            Math.abs((carriedRed - red) * amount) < 0.5 &&
            Math.abs((carriedGreen - green) * amount) < 0.5 &&
            Math.abs((carriedBlue - blue) * amount) < 0.5
          ) {
            continue;
          }
          if (!written) {
            tile = this.#surface.write(key);
            written = true;
          }
          const output = tile as Tile;
          // Colors are premultiplied, so holding alpha still means rescaling them to it.
          const scale = this.#keepAlpha && nextAlpha > 0 ? alpha / nextAlpha : 1;
          output[byte] = (red + (carriedRed - red) * amount) * scale;
          output[byte + 1] = (green + (carriedGreen - green) * amount) * scale;
          output[byte + 2] = (blue + (carriedBlue - blue) * amount) * scale;
          output[byte + 3] = this.#keepAlpha ? alpha : nextAlpha;
        }
      }
      if (written) {
        this.#surface.wrote(tile as Tile, {
          x: x0 - originX,
          y: y0 - originY,
          width: x1 - x0,
          height: y1 - y0,
        });
      }
    });
    return rect;
  }

  /** The first touch only picks up, so a tap alone changes nothing. */
  #load(centerX: number, centerY: number): void {
    const half = this.#half;
    const side = this.#side;
    const rect = { x: centerX - half, y: centerY - half, width: side, height: side };
    const left = Math.max(0, rect.x);
    const top = Math.max(0, rect.y);
    const right = Math.min(this.#documentWidth, rect.x + side);
    const bottom = Math.min(this.#documentHeight, rect.y + side);
    if (right <= left || bottom <= top) return;
    forEachTile(
      { x: left, y: top, width: right - left, height: bottom - top },
      (column, row, x0, y0, x1, y1) => {
        const tile = this.#surface.read(tileKey(column, row));
        if (tile === undefined) return;
        for (let py = y0; py < y1; py += 1) {
          for (let px = x0; px < x1; px += 1) {
            const at = ((py - rect.y) * side + px - rect.x) * 4;
            const byte = ((py - row * TILE_SIZE) * TILE_SIZE + (px - column * TILE_SIZE)) * 4;
            this.#carried[at] = tile[byte] as number;
            this.#carried[at + 1] = tile[byte + 1] as number;
            this.#carried[at + 2] = tile[byte + 2] as number;
            this.#carried[at + 3] = tile[byte + 3] as number;
          }
        }
      },
    );
  }
}
