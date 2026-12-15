import {
  LEGACY_PROFILES,
  curveTable,
  curveValue,
  normalizeProfile,
  type BrushProfile,
} from "./brush-profile";
import { unionRect, type Rect } from "./geometry";
import { BRISTLES, BRISTLE_COUNT, BRISTLE_MASK, GRAIN_MASK, GRAIN_SIZE, textureMap } from "./grain";
import { TILE_PIXELS, TILE_SIZE, tileKey } from "./tiles";

export {
  BRUSH_LIBRARY,
  LEGACY_BRUSHES,
  builtInBrush,
  normalizeProfile,
  type BrushDefinition,
  type BrushProfile,
} from "./brush-profile";

/** A built-in brush's name, or the id of one in the artist's own collection. */
export type BrushId = string;

export type Tool = "paint" | "erase" | "smudge";
export type Rgb = readonly [red: number, green: number, blue: number];

export interface StrokeSettings {
  readonly tool: Tool;
  readonly brush: BrushId;
  readonly color: Rgb;
  readonly size: number;
  readonly opacity: number;
  /**
   * The brush as it was when this stroke was painted, so a replay never depends on a brush that has
   * since been changed or deleted. Strokes from before brushes could be edited have none.
   */
  readonly profile?: BrushProfile;
}

export interface Sample {
  readonly x: number;
  readonly y: number;
  /** 0 to 1. Devices without real pressure report 1. */
  readonly pressure: number;
  /** 0 with the pen upright, up to 1 lying flat. Only pens have it. */
  readonly tilt?: number;
  /** Which way the pen leans, in radians clockwise from the document's x axis. */
  readonly azimuth?: number;
}

/** A pen held normally already leans a little, and that should not change anything. */
const RESTING_TILT = 0.3;
/** How quickly the brush follows a change of tilt, per sample. */
const TILT_RESPONSE = 0.3;

/** How quickly a tip that follows the stroke turns, per step along the path. */
const TURN_RESPONSE = 0.35;

const MASK_MAX = 65535;
const MINIMUM_SPACING = 0.5;
/** A wash's edge is a table of the mask's top twelve bits, which is finer than a screen can show. */
const COVERAGE_MAP_SHIFT = 4;
const COVERAGE_MAP_SIZE = (MASK_MAX >> COVERAGE_MAP_SHIFT) + 2;
/** Even the hardest soft tip fades over this many pixels, or its edge would be jagged. */
const MINIMUM_FADE_PIXELS = 1.5;

const smoothStep = (from: number, to: number, value: number) => {
  const t = Math.max(0, Math.min(1, (value - from) / (to - from)));
  return t * t * (3 - 2 * t);
};

/**
 * What a drying wash does: the outer edge of the mask is pushed darker than its body. Because it is a
 * pure function of the mask, a stroke that has moved on leaves its old edge looking like body.
 */
function wetEdgeMap(profile: BrushProfile): Uint16Array | null {
  if (profile.wetEdge === 0) return null;
  const body = Math.max(profile.flow[0], profile.flow[1], 0.01);
  const rim = Math.min(1, body * (1 + profile.wetEdge * 0.7));
  const map = new Uint16Array(COVERAGE_MAP_SIZE);
  for (let index = 0; index < COVERAGE_MAP_SIZE; index += 1) {
    const value = (index << COVERAGE_MAP_SHIFT) / MASK_MAX;
    const onset = smoothStep(0, body * 0.16, value);
    const settle = smoothStep(body * 0.16, body * 0.9, value);
    map[index] = Math.min(1, onset * (rim * (1 - settle) + value * settle)) * MASK_MAX;
  }
  return map;
}

/**
 * Coverage of one stroke, kept separate from the layer. Stroke opacity is applied once from this
 * mask, so overlapping dabs inside a stroke never darken past the chosen opacity.
 */
export class Stroke {
  readonly settings: StrokeSettings;
  readonly mask = new Map<number, Uint16Array>();
  /** Set for a brush with a wet edge. Read a mask value as `map[value >> COVERAGE_MAP_SHIFT]`. */
  readonly coverageMap: Uint16Array | null;
  readonly #profile: BrushProfile;
  readonly #legacy: boolean;
  readonly #curve: Float32Array | null;
  readonly #texture: Float32Array | null;
  readonly #bristleCount: number;
  readonly #width: number;
  readonly #height: number;
  /**
   * The run of pixels in each document row whose coverage changed since `forgetChanges`, as a first
   * pixel and one past the last. A dab's square is mostly pixels it never reaches or leaves as they
   * were, and whoever puts the stroke on a layer only has to visit the ones in these runs.
   */
  readonly changedFrom: Int32Array;
  readonly changedTo: Int32Array;
  #dirty: Rect | null = null;
  #last: Sample | null = null;
  #previous: Sample | null = null;
  #midpoint: Sample | null = null;
  #penX = 0;
  #penY = 0;
  #penPressure = 0;
  #untilNextDab = 0;
  #tilt = 0;
  #azimuth = 0;
  /** Which way the stroke is heading, as a unit vector. */
  #headingX = 1;
  #headingY = 0;
  /** A tip that follows the stroke cannot place its first mark until the stroke has a direction. */
  #awaitingHeading = false;
  #bristleOffset = 0;
  readonly #stampOverride:
    | ((x: number, y: number, radius: number, pressure: number) => Rect | null)
    | null;
  /** Random dabs come out the same each time, so a painting and its tests are repeatable. */
  #random = 0x9e3779b9;

  /** With a `stamp`, the path is walked as usual, but each dab goes there instead of to the mask. */
  constructor(
    settings: StrokeSettings,
    documentWidth: number,
    documentHeight: number,
    stamp: ((x: number, y: number, radius: number, pressure: number) => Rect | null) | null = null,
  ) {
    this.#stampOverride = stamp;
    this.settings = settings;
    this.#legacy = settings.profile === undefined;
    const profile =
      settings.profile === undefined
        ? (LEGACY_PROFILES[settings.brush] ?? (LEGACY_PROFILES.ink as BrushProfile))
        : normalizeProfile(settings.profile);
    this.#profile = profile;
    this.#curve = profile.curve === null ? null : curveTable(profile.curve);
    this.#texture = textureMap(profile.texture);
    this.#bristleCount = Math.max(12, Math.min(BRISTLE_COUNT - 2, settings.size * 0.8));
    this.coverageMap = wetEdgeMap(profile);
    this.#width = documentWidth;
    this.#height = documentHeight;
    this.changedFrom = new Int32Array(documentHeight).fill(documentWidth);
    this.changedTo = new Int32Array(documentHeight);
  }

  /** Starts the changed runs afresh for these rows, once what they describe has been dealt with. */
  forgetChanges(top: number, bottom: number): void {
    this.changedFrom.fill(this.#width, top, bottom);
    this.changedTo.fill(0, top, bottom);
  }

  /** Rasterizes new samples and returns the document area whose coverage changed. */
  add(samples: readonly Sample[]): Rect | null {
    this.#dirty = null;
    for (const sample of samples) this.#addSample(sample);
    return this.#dirty;
  }

  /** Draws the part of the path held back while waiting for the next sample. */
  finish(): Rect | null {
    this.#dirty = null;
    if (this.#awaitingHeading && this.#last !== null) {
      this.#awaitingHeading = false;
      this.#dab(this.#last.x, this.#last.y, this.#last.pressure);
    }
    if (this.#last !== null && this.#previous !== null) this.#lineTo(this.#last);
    return this.#dirty;
  }

  #addSample(sample: Sample): void {
    const previous = this.#last;
    const tilt = Math.max(0, ((sample.tilt ?? 0) - RESTING_TILT) / (1 - RESTING_TILT));
    this.#tilt = previous === null ? tilt : this.#tilt + (tilt - this.#tilt) * TILT_RESPONSE;
    this.#azimuth = sample.azimuth ?? this.#azimuth;
    if (previous === null) {
      this.#last = sample;
      this.#penX = sample.x;
      this.#penY = sample.y;
      this.#penPressure = sample.pressure;
      this.#bristleOffset = (Math.floor(sample.x * 13 + sample.y * 7) >>> 0) % BRISTLE_COUNT;
      if (this.#profile.follow === "stroke") {
        this.#awaitingHeading = true;
        return;
      }
      this.#dab(sample.x, sample.y, sample.pressure);
      this.#untilNextDab = this.#spacingAt(sample.pressure);
      return;
    }
    if (previous.x === sample.x && previous.y === sample.y) {
      this.#last = { ...previous, pressure: Math.max(previous.pressure, sample.pressure) };
      return;
    }
    const midpoint: Sample = {
      x: (previous.x + sample.x) / 2,
      y: (previous.y + sample.y) / 2,
      pressure: (previous.pressure + sample.pressure) / 2,
    };
    if (this.#midpoint === null) this.#lineTo(midpoint);
    else this.#curveTo(previous, midpoint);
    this.#midpoint = midpoint;
    this.#previous = previous;
    this.#last = sample;
  }

  #curveTo(control: Sample, end: Sample): void {
    const startX = this.#penX;
    const startY = this.#penY;
    const startPressure = this.#penPressure;
    const reach =
      Math.hypot(control.x - startX, control.y - startY) +
      Math.hypot(end.x - control.x, end.y - control.y);
    const segments = Math.min(64, Math.max(1, Math.ceil(reach / 2)));
    for (let segment = 1; segment <= segments; segment += 1) {
      const t = segment / segments;
      const inverse = 1 - t;
      this.#lineTo({
        x: inverse * inverse * startX + 2 * inverse * t * control.x + t * t * end.x,
        y: inverse * inverse * startY + 2 * inverse * t * control.y + t * t * end.y,
        pressure: startPressure + (end.pressure - startPressure) * t,
      });
    }
  }

  #lineTo(target: Sample): void {
    const startX = this.#penX;
    const startY = this.#penY;
    const startPressure = this.#penPressure;
    const length = Math.hypot(target.x - startX, target.y - startY);
    if (length > 0) {
      if (this.#profile.follow === "stroke") {
        this.#turnToward((target.x - startX) / length, (target.y - startY) / length);
      }
      let travelled = this.#untilNextDab;
      while (travelled <= length) {
        const t = travelled / length;
        const pressure = startPressure + (target.pressure - startPressure) * t;
        this.#dab(startX + (target.x - startX) * t, startY + (target.y - startY) * t, pressure);
        travelled += this.#spacingAt(pressure);
      }
      this.#untilNextDab = travelled - length;
    }
    this.#penX = target.x;
    this.#penY = target.y;
    this.#penPressure = target.pressure;
  }

  #turnToward(x: number, y: number): void {
    if (this.#awaitingHeading) {
      this.#awaitingHeading = false;
      this.#headingX = x;
      this.#headingY = y;
      return;
    }
    const turnedX = this.#headingX + (x - this.#headingX) * TURN_RESPONSE;
    const turnedY = this.#headingY + (y - this.#headingY) * TURN_RESPONSE;
    const length = Math.hypot(turnedX, turnedY);
    // Doubling straight back passes through nothing at all, and the tip keeps the way it faced.
    if (length < 1e-4) return;
    this.#headingX = turnedX / length;
    this.#headingY = turnedY / length;
  }

  #radiusAt(pressure: number): number {
    const { minimumSize, tiltWidth } = this.#profile;
    return (
      (this.settings.size / 2) *
      (minimumSize + (1 - minimumSize) * curveValue(this.#curve, pressure)) *
      (1 + tiltWidth * this.#tilt)
    );
  }

  /** From 0 to 1, as a repeatable sequence. */
  #nextRandom(): number {
    let value = this.#random;
    value ^= value << 13;
    value ^= value >>> 17;
    value ^= value << 5;
    this.#random = value;
    return (value >>> 0) / 4294967296;
  }

  #spacingAt(pressure: number): number {
    return Math.max(MINIMUM_SPACING, this.#radiusAt(pressure) * 2 * this.#profile.spacing);
  }

  #dab(x: number, y: number, pressure: number): void {
    const profile = this.#profile;
    const radius = Math.max(0.5, this.#radiusAt(pressure));
    if (this.#stampOverride !== null) {
      this.#dirty = unionRect(this.#dirty, this.#stampOverride(x, y, radius, pressure));
      return;
    }
    const response = curveValue(this.#curve, pressure);
    const flow =
      (profile.flow[0] + (profile.flow[1] - profile.flow[0]) * response) *
      (1 - profile.tiltFlow * this.#tilt);
    const roundness = profile.roundness * (1 - profile.tiltFlatten * this.#tilt);
    const fill = 1 - profile.pressFill * response;
    const texturing = profile.textureStrength * fill;
    const bristling = profile.bristle * fill;
    let cos: number;
    let sin: number;
    if (profile.follow === "stroke") {
      // The tip lies across the way it travels, so its hairs each leave one line.
      cos = -this.#headingY;
      sin = this.#headingX;
    } else {
      const angle = profile.follow === "pen" && this.#tilt > 0 ? this.#azimuth : profile.angle;
      cos = Math.cos(angle);
      sin = Math.sin(angle);
    }
    if (
      profile.dabs === 1 &&
      profile.scatter === 0 &&
      profile.sizeJitter === 0 &&
      profile.flowJitter === 0
    ) {
      this.#stamp(x, y, radius, flow, roundness, cos, sin, texturing, bristling);
      return;
    }
    for (let dab = 0; dab < profile.dabs; dab += 1) {
      // A square root spreads marks evenly over the disk, rather than crowding its center.
      const distance = Math.sqrt(this.#nextRandom()) * radius * profile.scatter;
      const direction = this.#nextRandom() * Math.PI * 2;
      const size = 1 - profile.sizeJitter * this.#nextRandom();
      const strength =
        profile.flowJitter === 0 ? flow : flow * (1 - profile.flowJitter * this.#nextRandom());
      this.#stamp(
        x + Math.cos(direction) * distance,
        y + Math.sin(direction) * distance,
        Math.max(0.5, radius * profile.dabScale * size),
        strength,
        roundness,
        cos,
        sin,
        texturing,
        bristling,
      );
    }
  }

  #stamp(
    centerX: number,
    centerY: number,
    radius: number,
    flow: number,
    roundness: number,
    cos: number,
    sin: number,
    texturing: number,
    bristling: number,
  ): void {
    const profile = this.#profile;
    const square = profile.tip === "square";
    const reach = (square ? radius * Math.sqrt(1 + roundness * roundness) : radius) + 1;
    const left = Math.max(0, Math.floor(centerX - reach));
    const top = Math.max(0, Math.floor(centerY - reach));
    const right = Math.min(this.#width, Math.ceil(centerX + reach));
    const bottom = Math.min(this.#height, Math.ceil(centerY + reach));
    if (right <= left || bottom <= top) return;

    const { accumulate, hardness } = profile;
    const soft = hardness < 1;
    const plateau = this.#legacy
      ? hardness
      : Math.min(hardness, Math.max(0, 1 - MINIMUM_FADE_PIXELS / radius));
    const circular = roundness === 1 && !square;
    const texture = texturing === 0 ? null : this.#texture;
    const hairs = bristling === 0 ? null : BRISTLES;
    const hairScale = (0.5 * this.#bristleCount) / radius;
    const hairStart = this.#bristleOffset + 0.5 * this.#bristleCount;
    // Texture and hairs only ever take coverage away, so without them this is the most a pixel of
    // this mark can come to, and a pixel already there has nothing to gain from it.
    const plain = texture === null && hairs === null;
    const full = Math.trunc(flow * MASK_MAX);
    // A round tip reaches this far from its center, and is at full strength out to `core`. Rows are
    // cut to those two circles a pixel generously, so the arithmetic that decides is unchanged.
    const edge = soft ? radius : radius + 0.5;
    const core = !plain || !circular ? 0 : soft ? plateau * radius : radius - 0.5;
    const { changedFrom, changedTo } = this;
    const lastRow = Math.floor((bottom - 1) / TILE_SIZE);
    const lastColumn = Math.floor((right - 1) / TILE_SIZE);
    for (let row = Math.floor(top / TILE_SIZE); row <= lastRow; row += 1) {
      const rowTop = Math.max(top, row * TILE_SIZE);
      const rowBottom = Math.min(bottom, (row + 1) * TILE_SIZE);
      for (let column = Math.floor(left / TILE_SIZE); column <= lastColumn; column += 1) {
        const columnLeft = Math.max(left, column * TILE_SIZE);
        const columnRight = Math.min(right, (column + 1) * TILE_SIZE);
        const key = tileKey(column, row);
        let tile = this.mask.get(key);
        if (tile === undefined) {
          tile = new Uint16Array(TILE_PIXELS);
          this.mask.set(key, tile);
        }
        const tileStart = -row * TILE_SIZE * TILE_SIZE - column * TILE_SIZE;
        for (let y = rowTop; y < rowBottom; y += 1) {
          const dy = y + 0.5 - centerY;
          let spanLeft = columnLeft;
          let spanRight = columnRight;
          if (circular) {
            const half = Math.sqrt(Math.max(0, edge * edge - dy * dy));
            spanLeft = Math.max(spanLeft, Math.ceil(centerX - 0.5 - half) - 1);
            spanRight = Math.min(spanRight, Math.floor(centerX - 0.5 + half) + 2);
          } else {
            // A flat tip fills little of its square, so each row visits only the pixels it can reach.
            clipToStrip(spanLeft, spanRight, centerX, cos, dy * sin, radius + 0.5 / roundness + 1);
            clipToStrip(stripLeft, stripRight, centerX, -sin, dy * cos, radius * roundness + 1.5);
            spanLeft = stripLeft;
            spanRight = stripRight;
          }
          if (spanRight <= spanLeft) continue;
          const rowStart = tileStart + y * TILE_SIZE;
          let changed: number;
          if (!plain || !circular) {
            // Any other mark is worked out a step at a time, each one a loop simple enough to run fast.
            const width = spanRight - spanLeft;
            const start = rowStart + spanLeft;
            if (circular) {
              if (soft) coverSoftRound(ROW, spanLeft, width, centerX, dy, radius, plateau);
              else coverHardRound(ROW, spanLeft, width, centerX, dy, radius);
            } else if (square) {
              coverSquare(
                ROW,
                tile,
                start,
                spanLeft,
                width,
                centerX,
                dy,
                radius,
                roundness,
                cos,
                sin,
                soft,
                plateau,
                plain && !accumulate ? full : MASK_MAX + 1,
              );
            } else {
              coverEllipse(
                ROW,
                tile,
                start,
                spanLeft,
                width,
                centerX,
                dy,
                radius,
                roundness,
                cos,
                sin,
                soft,
                plateau,
                plain && !accumulate ? full : MASK_MAX + 1,
              );
            }
            if (texture !== null) {
              const grainStart = (y & GRAIN_MASK) * GRAIN_SIZE;
              roughen(ROW, spanLeft, width, texture, grainStart, texturing);
            }
            if (hairs !== null) {
              streak(
                ROW,
                spanLeft,
                width,
                centerX,
                dy * sin,
                cos,
                hairs,
                bristling,
                hairScale,
                hairStart,
              );
            }
            changed = deposit(tile, start, ROW, spanLeft, width, flow, accumulate);
          } else {
            // Everything inside the core is at full strength, and needs no distance worked out.
            let coreLeft = spanRight;
            let coreRight = spanRight;
            const inside = core * core - dy * dy;
            if (inside > 1) {
              const reach = Math.sqrt(inside) - 1;
              coreLeft = Math.min(spanRight, Math.max(spanLeft, Math.ceil(centerX - 0.5 - reach)));
              coreRight = Math.max(
                coreLeft,
                Math.min(spanRight, Math.floor(centerX - 0.5 + reach) + 1),
              );
            }
            changed = NOTHING;
            if (coreLeft > spanLeft) {
              changed = soft
                ? stampSoftRow(
                    tile,
                    rowStart,
                    spanLeft,
                    coreLeft,
                    centerX,
                    dy,
                    radius,
                    plateau,
                    flow,
                    accumulate,
                    full,
                  )
                : stampHardRow(
                    tile,
                    rowStart,
                    spanLeft,
                    coreLeft,
                    centerX,
                    dy,
                    radius,
                    flow,
                    accumulate,
                    full,
                  );
            }
            if (coreRight > coreLeft) {
              changed = joinRuns(
                changed,
                stampFullRow(tile, rowStart, coreLeft, coreRight, flow, accumulate, full),
              );
            }
            if (spanRight > coreRight) {
              changed = joinRuns(
                changed,
                soft
                  ? stampSoftRow(
                      tile,
                      rowStart,
                      coreRight,
                      spanRight,
                      centerX,
                      dy,
                      radius,
                      plateau,
                      flow,
                      accumulate,
                      full,
                    )
                  : stampHardRow(
                      tile,
                      rowStart,
                      coreRight,
                      spanRight,
                      centerX,
                      dy,
                      radius,
                      flow,
                      accumulate,
                      full,
                    ),
              );
            }
          }
          if (changed === NOTHING) continue;
          const first = changed >> RUN_SHIFT;
          const last = (changed & RUN_MASK) + 1;
          if (first < (changedFrom[y] as number)) changedFrom[y] = first;
          if (last > (changedTo[y] as number)) changedTo[y] = last;
        }
      }
    }
    this.#dirty = unionRect(this.#dirty, {
      x: left,
      y: top,
      width: right - left,
      height: bottom - top,
    });
  }
}

let stripLeft = 0;
let stripRight = 0;

/**
 * Narrows a run of pixels to those where `|(x + 0.5 - centerX) * slope + offset|` stays in `limit`,
 * leaving it in `stripLeft` and `stripRight`. It runs for every row of every mark, so it hands back
 * nothing that would have to be allocated.
 */
function clipToStrip(
  left: number,
  right: number,
  centerX: number,
  slope: number,
  offset: number,
  limit: number,
): void {
  stripLeft = left;
  if (Math.abs(slope) < 1e-9) {
    stripRight = Math.abs(offset) <= limit ? right : left;
    return;
  }
  const middle = centerX - 0.5 - offset / slope;
  const halfWidth = limit / Math.abs(slope);
  stripLeft = Math.max(left, Math.ceil(middle - halfWidth));
  stripRight = Math.min(right, Math.floor(middle + halfWidth) + 1);
}

/**
 * The pixels a row of a mark changed come back as one number: the first, shifted up, and the last.
 * A document is at most 8192 across, so both fit with room to spare.
 */
const RUN_SHIFT = 14;
const RUN_MASK = (1 << RUN_SHIFT) - 1;
const NOTHING = -1;

function joinRuns(a: number, b: number): number {
  if (a === NOTHING) return b;
  if (b === NOTHING) return a;
  return (
    (Math.min(a >> RUN_SHIFT, b >> RUN_SHIFT) << RUN_SHIFT) | Math.max(a & RUN_MASK, b & RUN_MASK)
  );
}

/**
 * One row of a soft round mark. Each of these row functions does exactly the arithmetic the general
 * one does, with the decisions that are the same for every pixel of a mark made once outside the loop.
 */
function stampSoftRow(
  tile: Uint16Array,
  rowStart: number,
  from: number,
  to: number,
  centerX: number,
  dy: number,
  radius: number,
  plateau: number,
  flow: number,
  accumulate: boolean,
  full: number,
): number {
  let first = -1;
  let last = -1;
  const dySquared = dy * dy;
  const fade = 1 - plateau;
  if (accumulate && plateau === 0 && flow >= 0 && flow <= 1) {
    // The softest tip squares the distance right after taking its square root. Working
    // directly in squared distances saves both that root and the division. Only a value
    // within a rounding error of a whole mask level needs the original order of operations.
    // Both paths use the same squared distance. Their unit falloffs differ by a handful
    // of double-precision rounding errors, well below 1e-7 even scaled by 65535.
    const radiusSquared = radius * radius;
    const scale = 1 / radiusSquared;
    for (let x = from; x < to; x += 1) {
      const dx = x + 0.5 - centerX;
      const square = dx * dx + dySquared;
      if (square >= radiusSquared) continue;
      const falloff = 1 - square * scale;
      const current = tile[rowStart + x] as number;
      const next = current + (MASK_MAX - current) * (falloff * falloff * flow);
      let stored = (next + 1e-7) | 0;
      if (stored !== ((next - 1e-7) | 0)) {
        const t = Math.sqrt(square) / radius;
        const exact = 1 - t * t;
        stored = (current + (MASK_MAX - current) * (exact * exact * flow)) | 0;
      }
      tile[rowStart + x] = stored;
      if (stored !== current) {
        if (first < 0) first = x;
        last = x;
      }
    }
  } else if (accumulate) {
    for (let x = from; x < to; x += 1) {
      const dx = x + 0.5 - centerX;
      const distance = Math.sqrt(dx * dx + dySquared);
      if (distance >= radius) continue;
      const t =
        plateau === 0 ? distance / radius : Math.max(0, (distance / radius - plateau) / fade);
      const falloff = 1 - t * t;
      const amount = falloff * falloff * flow;
      const current = tile[rowStart + x] as number;
      const next = current + (MASK_MAX - current) * amount;
      tile[rowStart + x] = next;
      if (next >= current + 1 || next < current) {
        if (first < 0) first = x;
        last = x;
      }
    }
  } else {
    for (let x = from; x < to; x += 1) {
      const current = tile[rowStart + x] as number;
      if (current >= full) continue;
      const dx = x + 0.5 - centerX;
      const distance = Math.sqrt(dx * dx + dySquared);
      if (distance >= radius) continue;
      const t =
        plateau === 0 ? distance / radius : Math.max(0, (distance / radius - plateau) / fade);
      const falloff = 1 - t * t;
      const next = falloff * falloff * flow * MASK_MAX;
      // Anything less would be stored as the number already there.
      if (next >= current + 1) {
        tile[rowStart + x] = next;
        if (first < 0) first = x;
        last = x;
      }
    }
  }
  return first < 0 ? NOTHING : (first << RUN_SHIFT) | last;
}

/** One row of a hard round mark, whose edge is a single pixel of fade. */
function stampHardRow(
  tile: Uint16Array,
  rowStart: number,
  from: number,
  to: number,
  centerX: number,
  dy: number,
  radius: number,
  flow: number,
  accumulate: boolean,
  full: number,
): number {
  let first = -1;
  let last = -1;
  const dySquared = dy * dy;
  for (let x = from; x < to; x += 1) {
    const current = tile[rowStart + x] as number;
    if (!accumulate && current >= full) continue;
    const dx = x + 0.5 - centerX;
    let coverage = (radius - Math.sqrt(dx * dx + dySquared)) * 1 + 0.5;
    if (coverage <= 0) continue;
    if (coverage > 1) coverage = 1;
    const amount = coverage * flow;
    if (accumulate) {
      const next = current + (MASK_MAX - current) * amount;
      tile[rowStart + x] = next;
      if (next >= current + 1 || next < current) {
        if (first < 0) first = x;
        last = x;
      }
    } else {
      const next = amount * MASK_MAX;
      if (next >= current + 1) {
        tile[rowStart + x] = next;
        if (first < 0) first = x;
        last = x;
      }
    }
  }
  return first < 0 ? NOTHING : (first << RUN_SHIFT) | last;
}

/** A run of pixels the mark covers completely. */
function stampFullRow(
  tile: Uint16Array,
  rowStart: number,
  from: number,
  to: number,
  flow: number,
  accumulate: boolean,
  full: number,
): number {
  let first = -1;
  let last = -1;
  if (accumulate) {
    for (let x = from; x < to; x += 1) {
      const current = tile[rowStart + x] as number;
      const next = current + (MASK_MAX - current) * flow;
      tile[rowStart + x] = next;
      if (next >= current + 1 || next < current) {
        if (first < 0) first = x;
        last = x;
      }
    }
  } else {
    for (let x = from; x < to; x += 1) {
      if ((tile[rowStart + x] as number) >= full) continue;
      tile[rowStart + x] = full;
      if (first < 0) first = x;
      last = x;
    }
  }
  return first < 0 ? NOTHING : (first << RUN_SHIFT) | last;
}

/** One row of coverage, between the steps that work it out. A row never leaves its tile. */
const ROW = new Float64Array(TILE_SIZE);

/** How much of each pixel a soft round tip covers, before any texture. Zero is a pixel left alone. */
function coverSoftRound(
  row: Float64Array,
  from: number,
  count: number,
  centerX: number,
  dy: number,
  radius: number,
  plateau: number,
): void {
  const dySquared = dy * dy;
  const fade = 1 - plateau;
  for (let at = 0; at < count; at += 1) {
    const dx = from + at + 0.5 - centerX;
    const distance = Math.sqrt(dx * dx + dySquared);
    if (distance >= radius) {
      row[at] = 0;
      continue;
    }
    const t = plateau === 0 ? distance / radius : Math.max(0, (distance / radius - plateau) / fade);
    const falloff = 1 - t * t;
    row[at] = falloff * falloff;
  }
}

function coverHardRound(
  row: Float64Array,
  from: number,
  count: number,
  centerX: number,
  dy: number,
  radius: number,
): void {
  const dySquared = dy * dy;
  for (let at = 0; at < count; at += 1) {
    const dx = from + at + 0.5 - centerX;
    const coverage = (radius - Math.sqrt(dx * dx + dySquared)) * 1 + 0.5;
    row[at] = coverage <= 0 ? 0 : coverage > 1 ? 1 : coverage;
  }
}

/** A flat round tip. Pixels already holding `full` are left alone, since nothing here can add to them. */
function coverEllipse(
  row: Float64Array,
  tile: Uint16Array,
  start: number,
  from: number,
  count: number,
  centerX: number,
  dy: number,
  radius: number,
  roundness: number,
  cos: number,
  sin: number,
  soft: boolean,
  plateau: number,
  full: number,
): void {
  const dySin = dy * sin;
  const dyCos = dy * cos;
  const fade = 1 - plateau;
  if (soft) {
    for (let at = 0; at < count; at += 1) {
      row[at] = 0;
      if ((tile[start + at] as number) >= full) continue;
      const dx = from + at + 0.5 - centerX;
      const along = dx * cos + dySin;
      const across = (dyCos - dx * sin) / roundness;
      const distance = Math.sqrt(along * along + across * across);
      if (distance >= radius) continue;
      const t =
        plateau === 0 ? distance / radius : Math.max(0, (distance / radius - plateau) / fade);
      const falloff = 1 - t * t;
      row[at] = falloff * falloff;
    }
    return;
  }
  for (let at = 0; at < count; at += 1) {
    row[at] = 0;
    if ((tile[start + at] as number) >= full) continue;
    const dx = from + at + 0.5 - centerX;
    const along = dx * cos + dySin;
    const across = (dyCos - dx * sin) / roundness;
    // Distance is stretched across a flat tip, and the edge should stay one pixel soft.
    const coverage = (radius - Math.sqrt(along * along + across * across)) * roundness + 0.5;
    if (coverage > 0) row[at] = coverage > 1 ? 1 : coverage;
  }
}

function coverSquare(
  row: Float64Array,
  tile: Uint16Array,
  start: number,
  from: number,
  count: number,
  centerX: number,
  dy: number,
  radius: number,
  roundness: number,
  cos: number,
  sin: number,
  soft: boolean,
  plateau: number,
  full: number,
): void {
  const dySin = dy * sin;
  const dyCos = dy * cos;
  const fade = 1 - plateau;
  if (soft) {
    for (let at = 0; at < count; at += 1) {
      row[at] = 0;
      if ((tile[start + at] as number) >= full) continue;
      const dx = from + at + 0.5 - centerX;
      const along = dx * cos + dySin;
      const across = (dyCos - dx * sin) / roundness;
      const distance = Math.max(Math.abs(along), Math.abs(across));
      if (distance >= radius) continue;
      const t =
        plateau === 0 ? distance / radius : Math.max(0, (distance / radius - plateau) / fade);
      const falloff = 1 - t * t;
      row[at] = falloff * falloff;
    }
    return;
  }
  for (let at = 0; at < count; at += 1) {
    row[at] = 0;
    if ((tile[start + at] as number) >= full) continue;
    const dx = from + at + 0.5 - centerX;
    const along = dx * cos + dySin;
    const across = (dyCos - dx * sin) / roundness;
    const coverage =
      Math.min(radius - Math.abs(along), (radius - Math.abs(across)) * roundness) + 0.5;
    if (coverage > 0) row[at] = coverage > 1 ? 1 : coverage;
  }
}

/** Paper fixed to the document takes paint off wherever it dips. */
function roughen(
  row: Float64Array,
  from: number,
  count: number,
  texture: Float32Array,
  grainStart: number,
  texturing: number,
): void {
  if (texturing === 1) {
    for (let at = 0; at < count; at += 1) {
      row[at] = (row[at] as number) * (texture[grainStart + ((from + at) & GRAIN_MASK)] as number);
    }
    return;
  }
  const bare = 1 - texturing;
  for (let at = 0; at < count; at += 1) {
    const grain = texture[grainStart + ((from + at) & GRAIN_MASK)] as number;
    row[at] = (row[at] as number) * (bare + texturing * grain);
  }
}

/** Each hair of a dry brush leaves its own line, some carrying almost no paint. */
function streak(
  row: Float64Array,
  from: number,
  count: number,
  centerX: number,
  dySin: number,
  cos: number,
  hairs: Float32Array,
  bristling: number,
  hairScale: number,
  hairStart: number,
): void {
  const bare = 1 - bristling;
  for (let at = 0; at < count; at += 1) {
    const coverage = row[at] as number;
    if (coverage === 0) continue;
    const along = (from + at + 0.5 - centerX) * cos + dySin;
    const hair = along * hairScale + hairStart;
    const whole = Math.floor(hair);
    const start = hairs[whole & BRISTLE_MASK] as number;
    const strand = start + ((hairs[(whole + 1) & BRISTLE_MASK] as number) - start) * (hair - whole);
    row[at] = coverage * (bare + bristling * strand);
  }
}

/** Adds a row of coverage to the stroke, and says which pixels came out different. */
function deposit(
  tile: Uint16Array,
  start: number,
  row: Float64Array,
  from: number,
  count: number,
  flow: number,
  accumulate: boolean,
): number {
  let first = -1;
  let last = -1;
  if (accumulate) {
    for (let at = 0; at < count; at += 1) {
      const coverage = row[at] as number;
      if (coverage === 0) continue;
      const current = tile[start + at] as number;
      const next = current + (MASK_MAX - current) * (coverage * flow);
      tile[start + at] = next;
      if (next >= current + 1 || next < current) {
        if (first < 0) first = at;
        last = at;
      }
    }
  } else {
    for (let at = 0; at < count; at += 1) {
      const coverage = row[at] as number;
      if (coverage === 0) continue;
      const current = tile[start + at] as number;
      const next = coverage * flow * MASK_MAX;
      // Anything less would be stored as the number already there.
      if (next >= current + 1) {
        tile[start + at] = next;
        if (first < 0) first = at;
        last = at;
      }
    }
  }
  return first < 0 ? NOTHING : ((from + first) << RUN_SHIFT) | (from + last);
}

/** What a mask value means on screen, for anything that draws a stroke outside of a painting. */
export function coverageAt(stroke: Stroke, value: number): number {
  return stroke.coverageMap === null
    ? value
    : (stroke.coverageMap[value >> COVERAGE_MAP_SHIFT] as number);
}

export { COVERAGE_MAP_SHIFT };
