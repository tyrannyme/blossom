/**
 * How a layer combines with what is below it. The GPU has a matching shader in the presenter, and the
 * order here is what its `mode` uniform counts.
 */
export const BLEND_MODES = [
  { id: "normal", label: "Normal" },
  { id: "multiply", label: "Multiply" },
  { id: "screen", label: "Screen" },
  { id: "overlay", label: "Overlay" },
  { id: "soft-light", label: "Soft light" },
  { id: "hard-light", label: "Hard light" },
  { id: "color-dodge", label: "Color dodge" },
  { id: "color-burn", label: "Color burn" },
  { id: "add", label: "Add" },
  { id: "darken", label: "Darken" },
  { id: "lighten", label: "Lighten" },
  { id: "color", label: "Color" },
  { id: "luminosity", label: "Luminosity" },
] as const;

export type BlendMode = (typeof BLEND_MODES)[number]["id"];

export function isBlendMode(value: unknown): value is BlendMode {
  return BLEND_MODES.some(({ id }) => id === value);
}

export function blendIndex(mode: BlendMode): number {
  return BLEND_MODES.findIndex(({ id }) => id === mode);
}

function softLight(b: number, s: number): number {
  if (s <= 0.5) return b - (1 - 2 * s) * b * (1 - b);
  const d = b <= 0.25 ? ((16 * b - 12) * b + 4) * b : Math.sqrt(b);
  return b + (2 * s - 1) * (d - b);
}

function hardLight(b: number, s: number): number {
  return s <= 0.5 ? b * 2 * s : 1 - (1 - b) * (2 - 2 * s);
}

function separable(mode: BlendMode, b: number, s: number): number {
  switch (mode) {
    case "multiply":
      return b * s;
    case "screen":
      return b + s - b * s;
    case "overlay":
      return hardLight(s, b);
    case "soft-light":
      return softLight(b, s);
    case "hard-light":
      return hardLight(b, s);
    case "color-dodge":
      if (b === 0) return 0;
      return s >= 1 ? 1 : Math.min(1, b / (1 - s));
    case "color-burn":
      if (b >= 1) return 1;
      return s <= 0 ? 0 : 1 - Math.min(1, (1 - b) / s);
    case "add":
      return Math.min(1, b + s);
    case "darken":
      return Math.min(b, s);
    case "lighten":
      return Math.max(b, s);
    default:
      return s;
  }
}

function luminance(r: number, g: number, b: number): number {
  return 0.3 * r + 0.59 * g + 0.11 * b;
}

const OUTPUT = new Float64Array(3);

/** Gives colors the wanted luminance, pulling any channel that overshoots back into range. */
function setLuminance(r: number, g: number, b: number, target: number): Float64Array {
  const shift = target - luminance(r, g, b);
  const red = r + shift;
  const green = g + shift;
  const blue = b + shift;
  const low = Math.min(red, green, blue);
  const high = Math.max(red, green, blue);
  let scale = 1;
  if (low < 0) scale = target / (target - low);
  if (high > 1) scale = Math.min(scale, (1 - target) / (high - target));
  OUTPUT[0] = target + (red - target) * scale;
  OUTPUT[1] = target + (green - target) * scale;
  OUTPUT[2] = target + (blue - target) * scale;
  return OUTPUT;
}

/**
 * The blended color of opaque values from 0 to 1. Returns a shared array, which is called for every
 * pixel of a composite and so allocates nothing.
 */
export function blendColor(
  mode: BlendMode,
  backdropRed: number,
  backdropGreen: number,
  backdropBlue: number,
  sourceRed: number,
  sourceGreen: number,
  sourceBlue: number,
): Float64Array {
  if (mode === "color") {
    return setLuminance(
      sourceRed,
      sourceGreen,
      sourceBlue,
      luminance(backdropRed, backdropGreen, backdropBlue),
    );
  }
  if (mode === "luminosity") {
    return setLuminance(
      backdropRed,
      backdropGreen,
      backdropBlue,
      luminance(sourceRed, sourceGreen, sourceBlue),
    );
  }
  OUTPUT[0] = separable(mode, backdropRed, sourceRed);
  OUTPUT[1] = separable(mode, backdropGreen, sourceGreen);
  OUTPUT[2] = separable(mode, backdropBlue, sourceBlue);
  return OUTPUT;
}

/**
 * The same blend as `blendColor`, for a run of opaque colors at once: three values to a pixel, in
 * `backdrop` and `source`, with the result left in `out`. Choosing the mode once for the whole run,
 * rather than once for every channel of every pixel, is most of what makes a composite quick.
 */
export function blendRun(
  mode: BlendMode,
  backdrop: Float64Array,
  source: Float64Array,
  out: Float64Array,
  pixels: number,
): void {
  const count = pixels * 3;
  switch (mode) {
    case "multiply":
      for (let at = 0; at < count; at += 1)
        out[at] = (backdrop[at] as number) * (source[at] as number);
      return;
    case "screen":
      for (let at = 0; at < count; at += 1) {
        const b = backdrop[at] as number;
        const s = source[at] as number;
        out[at] = b + s - b * s;
      }
      return;
    case "overlay":
      for (let at = 0; at < count; at += 1) {
        out[at] = hardLight(source[at] as number, backdrop[at] as number);
      }
      return;
    case "soft-light":
      for (let at = 0; at < count; at += 1) {
        out[at] = softLight(backdrop[at] as number, source[at] as number);
      }
      return;
    case "hard-light":
      for (let at = 0; at < count; at += 1) {
        out[at] = hardLight(backdrop[at] as number, source[at] as number);
      }
      return;
    case "color-dodge":
      for (let at = 0; at < count; at += 1) {
        const b = backdrop[at] as number;
        const s = source[at] as number;
        out[at] = b === 0 ? 0 : s >= 1 ? 1 : Math.min(1, b / (1 - s));
      }
      return;
    case "color-burn":
      for (let at = 0; at < count; at += 1) {
        const b = backdrop[at] as number;
        const s = source[at] as number;
        out[at] = b >= 1 ? 1 : s <= 0 ? 0 : 1 - Math.min(1, (1 - b) / s);
      }
      return;
    case "add":
      for (let at = 0; at < count; at += 1) {
        out[at] = Math.min(1, (backdrop[at] as number) + (source[at] as number));
      }
      return;
    case "darken":
      for (let at = 0; at < count; at += 1) {
        out[at] = Math.min(backdrop[at] as number, source[at] as number);
      }
      return;
    case "lighten":
      for (let at = 0; at < count; at += 1) {
        out[at] = Math.max(backdrop[at] as number, source[at] as number);
      }
      return;
    case "color":
      for (let at = 0; at < count; at += 3) {
        const result = setLuminance(
          source[at] as number,
          source[at + 1] as number,
          source[at + 2] as number,
          luminance(backdrop[at] as number, backdrop[at + 1] as number, backdrop[at + 2] as number),
        );
        out[at] = result[0] as number;
        out[at + 1] = result[1] as number;
        out[at + 2] = result[2] as number;
      }
      return;
    case "luminosity":
      for (let at = 0; at < count; at += 3) {
        const result = setLuminance(
          backdrop[at] as number,
          backdrop[at + 1] as number,
          backdrop[at + 2] as number,
          luminance(source[at] as number, source[at + 1] as number, source[at + 2] as number),
        );
        out[at] = result[0] as number;
        out[at + 1] = result[1] as number;
        out[at + 2] = result[2] as number;
      }
      return;
    default:
      out.set(source.subarray(0, count));
  }
}
