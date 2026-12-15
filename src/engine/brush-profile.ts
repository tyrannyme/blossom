/** Everything that makes a brush the brush it is. Plain data, so it can be logged and shared. */

export type TipShape = "round" | "square";
export type TipFollow = "none" | "pen" | "stroke";
export type TextureId = "none" | "fine" | "paper" | "rough" | "canvas";
/** From 0 to 1 along both axes, left to right. */
export type PressureCurve = readonly (readonly [number, number])[];

export interface BrushProfile {
  readonly tip: TipShape;
  /** Tip height as a fraction of its width. */
  readonly roundness: number;
  /** Which way a flat tip's long side lies, in radians. */
  readonly angle: number;
  /** How much of the tip's radius stays at full strength before fading. One is a crisp edge. */
  readonly hardness: number;
  /** A tip can stay where it is set, turn to lie along a leaning pen, or follow the stroke. */
  readonly follow: TipFollow;
  /** Separation of the marks as a fraction of their diameter. */
  readonly spacing: number;
  /** Mark strength at the lightest and firmest touch. */
  readonly flow: readonly [number, number];
  /** Marks build up where a stroke crosses itself. Otherwise the stroke has one flat strength. */
  readonly accumulate: boolean;
  /** Pigment gathering at the edge of a stroke, as it does in a drying wash. */
  readonly wetEdge: number;
  /** Fraction of the size reached at the lightest touch. */
  readonly minimumSize: number;
  /** How the pen's pressure is reshaped first. Null leaves it as it is. */
  readonly curve: PressureCurve | null;
  /** Tilting all the way adds this many sizes, as the side of a lead meets the paper. */
  readonly tiltWidth: number;
  /** Tilting all the way lightens by this fraction. */
  readonly tiltFlow: number;
  /** Tilting all the way flattens the tip by this fraction. */
  readonly tiltFlatten: number;
  /** How far marks stray from the path, as a fraction of the radius. */
  readonly scatter: number;
  /** Separate marks at each step along the path. */
  readonly dabs: number;
  /** Each mark's radius as a fraction of the brush's. */
  readonly dabScale: number;
  /** How much each mark's size varies at random. */
  readonly sizeJitter: number;
  /** How much each mark's strength varies at random. */
  readonly flowJitter: number;
  /** Paper fixed to the document, so a stroke drags across it. */
  readonly texture: TextureId;
  readonly textureStrength: number;
  /** How far a firm press fills in the texture and the streaks. */
  readonly pressFill: number;
  /** Streaks along the stroke, as from the separate hairs of a dry brush. */
  readonly bristle: number;
}

/** What each number may be, so a slider, a shared file, and a replay all agree. */
export const BRUSH_LIMITS = {
  roundness: [0.05, 1],
  angle: [-Math.PI, Math.PI],
  hardness: [0, 1],
  spacing: [0.02, 1.5],
  flow: [0, 1],
  wetEdge: [0, 1],
  minimumSize: [0, 1],
  tiltWidth: [0, 4],
  tiltFlow: [0, 1],
  tiltFlatten: [0, 1],
  scatter: [0, 4],
  dabs: [1, 32],
  dabScale: [0.02, 1],
  sizeJitter: [0, 1],
  flowJitter: [0, 1],
  textureStrength: [0, 1],
  pressFill: [0, 1],
  bristle: [0, 1],
} as const;

/** Big marks in big numbers would freeze the painting, so together they have to stay affordable. */
const MARK_AREA_BUDGET = 6;

export function dabLimit(dabScale: number): number {
  return Math.max(1, Math.min(BRUSH_LIMITS.dabs[1], Math.floor(MARK_AREA_BUDGET / dabScale ** 2)));
}

const MAXIMUM_CURVE_POINTS = 8;
const MINIMUM_POINT_GAP = 0.02;

const clampTo = ([low, high]: readonly [number, number], value: number) =>
  Math.min(high, Math.max(low, value));

function isCurveLinear(points: PressureCurve): boolean {
  return (
    points.length === 2 &&
    points[0]?.[0] === 0 &&
    points[0]?.[1] === 0 &&
    points[1]?.[0] === 1 &&
    points[1]?.[1] === 1
  );
}

/** The curve as it will actually be used: ends pinned, in order, and not too many points. */
export function normalizeCurve(raw: unknown): PressureCurve | null {
  if (!Array.isArray(raw) || raw.length < 2) return null;
  const finite = raw
    .filter(
      (point): point is [number, number] =>
        Array.isArray(point) && Number.isFinite(point[0]) && Number.isFinite(point[1]),
    )
    .map(([x, y]): [number, number] => [clampTo([0, 1], x), clampTo([0, 1], y)])
    .sort((a, b) => a[0] - b[0]);
  const first = finite[0];
  const last = finite.at(-1);
  if (first === undefined || last === undefined) return null;
  const points: [number, number][] = [[0, first[1]]];
  for (const point of finite.slice(1, -1)) {
    const previous = points.at(-1) as [number, number];
    if (point[0] - previous[0] >= MINIMUM_POINT_GAP && 1 - point[0] >= MINIMUM_POINT_GAP) {
      points.push(point);
    }
  }
  points.push([1, last[1]]);
  if (points.length > MAXIMUM_CURVE_POINTS) {
    points.splice(MAXIMUM_CURVE_POINTS - 1, points.length - MAXIMUM_CURVE_POINTS);
  }
  return isCurveLinear(points) ? null : points;
}

export const CURVE_STEPS = 1024;

/**
 * The curve sampled finely enough to read without calculating, as a smooth line through the points
 * that never overshoots them. Only arithmetic, so it comes out the same in every browser.
 */
export function curveTable(points: PressureCurve): Float32Array {
  const count = points.length;
  const xs = points.map(([x]) => x);
  const ys = points.map(([, y]) => y);
  const slopes: number[] = [];
  for (let index = 0; index < count - 1; index += 1) {
    slopes.push(
      ((ys[index + 1] as number) - (ys[index] as number)) /
        ((xs[index + 1] as number) - (xs[index] as number)),
    );
  }
  const tangents: number[] = [slopes[0] as number];
  for (let index = 1; index < count - 1; index += 1) {
    const before = slopes[index - 1] as number;
    const after = slopes[index] as number;
    if (before * after <= 0) tangents.push(0);
    else {
      const spanBefore = (xs[index] as number) - (xs[index - 1] as number);
      const spanAfter = (xs[index + 1] as number) - (xs[index] as number);
      const total = spanBefore + spanAfter;
      tangents.push((3 * total) / ((total + spanAfter) / before + (total + spanBefore) / after));
    }
  }
  tangents.push(slopes[count - 2] as number);

  const table = new Float32Array(CURVE_STEPS + 1);
  let segment = 0;
  for (let step = 0; step <= CURVE_STEPS; step += 1) {
    const x = step / CURVE_STEPS;
    while (segment < count - 2 && x > (xs[segment + 1] as number)) segment += 1;
    const x0 = xs[segment] as number;
    const span = (xs[segment + 1] as number) - x0;
    const t = (x - x0) / span;
    const y0 = ys[segment] as number;
    const y1 = ys[segment + 1] as number;
    const m0 = (tangents[segment] as number) * span;
    const m1 = (tangents[segment + 1] as number) * span;
    const t2 = t * t;
    const t3 = t2 * t;
    const value =
      (2 * t3 - 3 * t2 + 1) * y0 +
      (t3 - 2 * t2 + t) * m0 +
      (-2 * t3 + 3 * t2) * y1 +
      (t3 - t2) * m1;
    table[step] = clampTo([0, 1], value);
  }
  return table;
}

export function curveValue(table: Float32Array | null, pressure: number): number {
  if (table === null) return pressure;
  const at = clampTo([0, 1], pressure) * CURVE_STEPS;
  const index = Math.floor(at);
  const value = table[index] as number;
  return index >= CURVE_STEPS
    ? value
    : value + ((table[index + 1] as number) - value) * (at - index);
}

const BASE: BrushProfile = {
  tip: "round",
  roundness: 1,
  angle: 0,
  hardness: 1,
  follow: "none",
  spacing: 0.08,
  flow: [1, 1],
  accumulate: false,
  wetEdge: 0,
  minimumSize: 1,
  curve: null,
  tiltWidth: 0,
  tiltFlow: 0,
  tiltFlatten: 0,
  scatter: 0,
  dabs: 1,
  dabScale: 1,
  sizeJitter: 0,
  flowJitter: 0,
  texture: "none",
  textureStrength: 1,
  pressFill: 0,
  bristle: 0,
};

const isTip = (value: unknown): value is TipShape => value === "round" || value === "square";
const isFollow = (value: unknown): value is TipFollow =>
  value === "none" || value === "pen" || value === "stroke";
const isTexture = (value: unknown): value is TextureId =>
  value === "none" ||
  value === "fine" ||
  value === "paper" ||
  value === "rough" ||
  value === "canvas";

/**
 * Makes any settings safe to paint with. Files and logs can come from anywhere, so this runs on
 * every brush that arrives, and it changes nothing about settings that are already within limits.
 */
export function normalizeProfile(raw: unknown): BrushProfile {
  const source = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const number = (key: keyof typeof BRUSH_LIMITS & keyof BrushProfile) => {
    const value = source[key];
    return typeof value === "number" && Number.isFinite(value)
      ? clampTo(BRUSH_LIMITS[key], value)
      : (BASE[key] as number);
  };
  const flow = Array.isArray(source.flow) ? source.flow : [];
  const flowAt = (index: 0 | 1) => {
    const value: unknown = flow[index];
    return typeof value === "number" && Number.isFinite(value)
      ? clampTo(BRUSH_LIMITS.flow, value)
      : BASE.flow[index];
  };
  const dabScale = number("dabScale");
  return {
    tip: isTip(source.tip) ? source.tip : BASE.tip,
    roundness: number("roundness"),
    angle: number("angle"),
    hardness: number("hardness"),
    follow: isFollow(source.follow) ? source.follow : BASE.follow,
    spacing: number("spacing"),
    flow: [flowAt(0), flowAt(1)],
    accumulate: source.accumulate === true,
    wetEdge: number("wetEdge"),
    minimumSize: number("minimumSize"),
    curve: normalizeCurve(source.curve),
    tiltWidth: number("tiltWidth"),
    tiltFlow: number("tiltFlow"),
    tiltFlatten: number("tiltFlatten"),
    scatter: number("scatter"),
    dabs: Math.min(Math.round(number("dabs")), dabLimit(dabScale)),
    dabScale,
    sizeJitter: number("sizeJitter"),
    flowJitter: number("flowJitter"),
    texture: isTexture(source.texture) ? source.texture : BASE.texture,
    textureStrength: number("textureStrength"),
    pressFill: number("pressFill"),
    bristle: number("bristle"),
  };
}

const SETTLED = (profile: Partial<BrushProfile>): BrushProfile =>
  normalizeProfile({ ...BASE, ...profile });

/** A light touch stays light for longer, so a firm press is what opens a line up. */
const SOFT_IN: PressureCurve = [
  [0, 0],
  [0.5, 0.32],
  [1, 1],
];
/** A light touch already lays down most of the paint. */
const FIRM_IN: PressureCurve = [
  [0, 0],
  [0.4, 0.62],
  [1, 1],
];

export type BuiltInBrushId =
  | "ink"
  | "pencil"
  | "calligraphy"
  | "marker"
  | "soft"
  | "grain"
  | "wash"
  | "spray"
  | "bristle";

export interface BrushDefinition {
  readonly id: string;
  readonly label: string;
  readonly profile: BrushProfile;
}

/** The library, in the order the interface offers it. */
export const BRUSH_LIBRARY: readonly BrushDefinition[] = [
  {
    id: "ink",
    label: "Ink",
    profile: SETTLED({ minimumSize: 0.08, spacing: 0.08, curve: SOFT_IN }),
  },
  {
    id: "pencil",
    label: "Pencil",
    profile: SETTLED({
      hardness: 0.6,
      minimumSize: 0.8,
      spacing: 0.07,
      flow: [0.014, 0.18],
      accumulate: true,
      texture: "fine",
      textureStrength: 0.9,
      pressFill: 0.2,
      follow: "pen",
      tiltWidth: 3,
      tiltFlow: 0.7,
      tiltFlatten: 0.6,
      curve: FIRM_IN,
    }),
  },
  {
    id: "calligraphy",
    label: "Nib",
    profile: SETTLED({
      roundness: 0.14,
      angle: -Math.PI / 4,
      minimumSize: 0.55,
      spacing: 0.04,
      follow: "pen",
    }),
  },
  {
    id: "marker",
    label: "Marker",
    profile: SETTLED({
      tip: "square",
      roundness: 0.42,
      angle: -Math.PI / 6,
      spacing: 0.03,
      flow: [0.68, 0.68],
    }),
  },
  {
    id: "soft",
    label: "Soft",
    profile: SETTLED({
      hardness: 0,
      minimumSize: 0.7,
      flow: [0.015, 0.14],
      accumulate: true,
      tiltWidth: 0.5,
    }),
  },
  {
    id: "grain",
    label: "Chalk",
    profile: SETTLED({
      hardness: 0.3,
      minimumSize: 0.8,
      spacing: 0.08,
      flow: [0.05, 0.34],
      accumulate: true,
      texture: "rough",
      pressFill: 0.4,
      tiltWidth: 1.5,
      tiltFlow: 0.4,
      scatter: 0.06,
    }),
  },
  {
    id: "wash",
    label: "Watercolor",
    profile: SETTLED({
      hardness: 0.42,
      minimumSize: 0.72,
      spacing: 0.05,
      flow: [0.28, 0.44],
      wetEdge: 0.5,
    }),
  },
  {
    id: "spray",
    label: "Spray",
    profile: SETTLED({
      minimumSize: 0.7,
      flow: [0.35, 1],
      spacing: 0.08,
      accumulate: true,
      scatter: 1,
      dabs: 32,
      dabScale: 0.05,
      sizeJitter: 0.7,
      flowJitter: 0.5,
    }),
  },
  {
    id: "bristle",
    label: "Dry Brush",
    profile: SETTLED({
      roundness: 0.42,
      hardness: 0.85,
      follow: "stroke",
      spacing: 0.04,
      minimumSize: 0.7,
      flow: [0.7, 1],
      bristle: 0.95,
      pressFill: 0.2,
      texture: "rough",
      textureStrength: 0.22,
      curve: FIRM_IN,
    }),
  },
];

/** How wide the tip is at a full press, as a fraction of the brush size. */
export function fullPressWidth(profile: BrushProfile): number {
  const table = profile.curve === null ? null : curveTable(profile.curve);
  const response = curveValue(table, 1);
  return profile.minimumSize + (1 - profile.minimumSize) * response;
}

export function builtInBrush(id: string): BrushDefinition | undefined {
  return BRUSH_LIBRARY.find((brush) => brush.id === id);
}

/**
 * The eight brushes as they were when a stroke named its brush and carried no settings. A log or
 * file from then still names these, so they can never change.
 */
export const LEGACY_PROFILES: Readonly<Record<string, BrushProfile>> = {
  ink: { ...BASE, minimumSize: 0.12, flow: [1, 1], spacing: 0.08, hardness: 1 },
  pencil: {
    ...BASE,
    minimumSize: 0.55,
    flow: [0.2, 0.9],
    spacing: 0.08,
    hardness: 1,
    texture: "paper",
    follow: "pen",
    tiltWidth: 3,
    tiltFlow: 0.7,
    tiltFlatten: 0.6,
  },
  calligraphy: {
    ...BASE,
    minimumSize: 0.25,
    flow: [1, 1],
    spacing: 0.04,
    hardness: 1,
    roundness: 0.18,
    angle: -Math.PI / 4,
    follow: "pen",
  },
  marker: {
    ...BASE,
    minimumSize: 0.9,
    flow: [0.55, 0.85],
    spacing: 0.05,
    hardness: 1,
    roundness: 0.35,
    angle: -Math.PI / 4,
  },
  soft: {
    ...BASE,
    minimumSize: 0.7,
    flow: [0.02, 0.14],
    spacing: 0.08,
    hardness: 0,
    accumulate: true,
    tiltWidth: 0.5,
  },
  grain: {
    ...BASE,
    minimumSize: 0.5,
    flow: [0.08, 0.5],
    spacing: 0.06,
    hardness: 0,
    accumulate: true,
    texture: "paper",
    tiltWidth: 1.5,
    tiltFlow: 0.4,
  },
  wash: {
    ...BASE,
    minimumSize: 0.8,
    flow: [0.3, 0.55],
    spacing: 0.05,
    hardness: 0.6,
  },
  spray: {
    ...BASE,
    minimumSize: 0.7,
    flow: [0.3, 0.9],
    spacing: 0.12,
    hardness: 1,
    accumulate: true,
    scatter: 1,
    dabs: 18,
    dabScale: 0.05,
    sizeJitter: 0.6,
  },
};

export const LEGACY_BRUSHES: readonly string[] = Object.keys(LEGACY_PROFILES);

// Sharing

export const BRUSH_FILE_EXTENSION = ".blossombrush";
const BRUSH_FILE_FORMAT = "blossom-brush";
const BRUSH_FILE_VERSION = 1;
/** Far more than a brush needs, and short of anything that could tie up the page. */
export const BRUSH_FILE_MAXIMUM_BYTES = 64 * 1024;
export const BRUSH_NAME_LENGTH = 40;

export function cleanBrushName(name: unknown): string {
  if (typeof name !== "string") return "Brush";
  const cleaned = name.replace(/\p{Cc}/gu, " ").trim();
  return cleaned === "" ? "Brush" : cleaned.slice(0, BRUSH_NAME_LENGTH);
}

export function encodeBrushFile(name: string, profile: BrushProfile): string {
  return JSON.stringify(
    { format: BRUSH_FILE_FORMAT, version: BRUSH_FILE_VERSION, name, profile },
    null,
    1,
  );
}

/** Null if this is not a brush, or one too new to understand. */
export function decodeBrushFile(
  text: string,
): { readonly name: string; readonly profile: BrushProfile } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const { format, version, name, profile } = parsed as Record<string, unknown>;
  if (format !== BRUSH_FILE_FORMAT) return null;
  if (typeof version !== "number" || version > BRUSH_FILE_VERSION) return null;
  if (typeof profile !== "object" || profile === null) return null;
  return { name: cleanBrushName(name), profile: normalizeProfile(profile) };
}

export function sameProfile(a: BrushProfile, b: BrushProfile): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
