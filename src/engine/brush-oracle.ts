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

import type { Sample, StrokeSettings } from "./brush";

/**
 * The brush engine as it was first written: one loop that works out every pixel of every mark's
 * square. It is the definition of what a stroke paints. The engine that ships visits far fewer
 * pixels, and `brush-oracle.test.ts` holds it to exactly what this one produces.
 */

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
export class OracleStroke {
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
        for (let y = rowTop; y < rowBottom; y += 1) {
          const dy = y + 0.5 - centerY;
          let spanLeft = columnLeft;
          let spanRight = columnRight;
          if (!circular) {
            // A flat tip fills little of its square, so each row visits only the pixels it can reach.
            [spanLeft, spanRight] = clipToStrip(
              spanLeft,
              spanRight,
              centerX,
              cos,
              dy * sin,
              radius + 0.5 / roundness + 1,
            );
            [spanLeft, spanRight] = clipToStrip(
              spanLeft,
              spanRight,
              centerX,
              -sin,
              dy * cos,
              radius * roundness + 1.5,
            );
          }
          if (spanRight <= spanLeft) continue;
          let index = (y - row * TILE_SIZE) * TILE_SIZE + (spanLeft - column * TILE_SIZE);
          for (let x = spanLeft; x < spanRight; x += 1, index += 1) {
            const dx = x + 0.5 - centerX;
            let distance: number;
            let along = 0;
            let across = 0;
            if (circular) distance = Math.sqrt(dx * dx + dy * dy);
            else {
              along = dx * cos + dy * sin;
              across = (dy * cos - dx * sin) / roundness;
              distance = square
                ? Math.max(Math.abs(along), Math.abs(across))
                : Math.sqrt(along * along + across * across);
            }
            let coverage: number;
            if (soft) {
              if (distance >= radius) continue;
              const t =
                plateau === 0
                  ? distance / radius
                  : Math.max(0, (distance / radius - plateau) / (1 - plateau));
              const falloff = 1 - t * t;
              coverage = falloff * falloff;
            } else {
              // Distance is stretched across a flat tip, and the edge should stay one pixel soft.
              coverage = square
                ? Math.min(radius - Math.abs(along), (radius - Math.abs(across)) * roundness) + 0.5
                : (radius - distance) * roundness + 0.5;
              if (coverage <= 0) continue;
              if (coverage > 1) coverage = 1;
            }
            const current = tile[index] as number;
            if (texture !== null) {
              const grain = texture[(y & GRAIN_MASK) * GRAIN_SIZE + (x & GRAIN_MASK)] as number;
              coverage *= texturing === 1 ? grain : 1 - texturing + texturing * grain;
            }
            if (hairs !== null) {
              if (circular) along = dx * cos + dy * sin;
              const hair = along * hairScale + hairStart;
              const whole = Math.floor(hair);
              const first = hairs[whole & BRISTLE_MASK] as number;
              const strand =
                first + ((hairs[(whole + 1) & BRISTLE_MASK] as number) - first) * (hair - whole);
              coverage *= 1 - bristling + bristling * strand;
            }
            const amount = coverage * flow;
            tile[index] = accumulate
              ? current + (MASK_MAX - current) * amount
              : Math.max(current, amount * MASK_MAX);
          }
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

/** Narrows a run of pixels to those where `|(x + 0.5 - centerX) * slope + offset|` stays in `limit`. */
function clipToStrip(
  left: number,
  right: number,
  centerX: number,
  slope: number,
  offset: number,
  limit: number,
): [number, number] {
  if (Math.abs(slope) < 1e-9) return Math.abs(offset) <= limit ? [left, right] : [left, left];
  const middle = centerX - 0.5 - offset / slope;
  const halfWidth = limit / Math.abs(slope);
  return [
    Math.max(left, Math.ceil(middle - halfWidth)),
    Math.min(right, Math.floor(middle + halfWidth) + 1),
  ];
}
