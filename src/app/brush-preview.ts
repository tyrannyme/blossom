import { Stroke, coverageAt, type BrushProfile, type Rgb, type Sample } from "../engine/brush";
import { TILE_SIZE, tileKey } from "../engine/tiles";

export const PREVIEW_WIDTH = 640;
export const PREVIEW_HEIGHT = 200;
const MARGIN = 28;
const LARGEST_PREVIEW_SIZE = 72;
const SMALLEST_PREVIEW_SIZE = 5;
/** Hundreds of samples are plenty to show a stroke, and redrawing stays instant. */
const MOST_SAMPLES = 1200;

/** Pressure swelling and fading along a gentle curve, for when the artist has not painted yet. */
export function sampleStroke(): Sample[] {
  const samples: Sample[] = [];
  const count = 80;
  for (let step = 0; step < count; step += 1) {
    const t = step / (count - 1);
    samples.push({
      x: MARGIN * 2 + t * (PREVIEW_WIDTH - MARGIN * 4),
      y: PREVIEW_HEIGHT / 2 + Math.sin(t * Math.PI * 2) * (PREVIEW_HEIGHT / 3.4),
      pressure: 0.12 + Math.sin(t * Math.PI) * 0.82,
    });
  }
  return samples;
}

export function thin(samples: readonly Sample[]): readonly Sample[] {
  if (samples.length <= MOST_SAMPLES) return samples;
  const step = samples.length / MOST_SAMPLES;
  const kept: Sample[] = [];
  for (let at = 0; at < MOST_SAMPLES; at += 1) kept.push(samples[Math.floor(at * step)] as Sample);
  kept.push(samples.at(-1) as Sample);
  return kept;
}

export interface FittedStroke {
  readonly samples: readonly Sample[];
  readonly size: number;
}

/** Places a stroke in the preview at the size it was painted, or smaller if it would not fit. */
export function fitStroke(samples: readonly Sample[], size: number): FittedStroke {
  let left = Infinity;
  let right = -Infinity;
  let top = Infinity;
  let bottom = -Infinity;
  for (const { x, y } of samples) {
    left = Math.min(left, x);
    right = Math.max(right, x);
    top = Math.min(top, y);
    bottom = Math.max(bottom, y);
  }
  const roomX = PREVIEW_WIDTH - MARGIN * 2;
  const roomY = PREVIEW_HEIGHT - MARGIN * 2;
  const scale = Math.min(1.5, roomX / Math.max(1, right - left), roomY / Math.max(1, bottom - top));
  const offsetX = (PREVIEW_WIDTH - (right - left) * scale) / 2 - left * scale;
  const offsetY = (PREVIEW_HEIGHT - (bottom - top) * scale) / 2 - top * scale;
  return {
    samples: thin(samples).map((sample) => ({
      ...sample,
      x: sample.x * scale + offsetX,
      y: sample.y * scale + offsetY,
    })),
    size: Math.min(LARGEST_PREVIEW_SIZE, Math.max(SMALLEST_PREVIEW_SIZE, size * scale)),
  };
}

/** A mark's strength, painted into straight RGBA over a clear background. */
export function drawStroke(
  fitted: FittedStroke,
  profile: BrushProfile,
  color: Rgb,
  opacity: number,
): Uint8ClampedArray<ArrayBuffer> {
  const stroke = new Stroke(
    { tool: "paint", brush: "preview", color, size: fitted.size, opacity, profile },
    PREVIEW_WIDTH,
    PREVIEW_HEIGHT,
  );
  stroke.add(fitted.samples);
  stroke.finish();
  const pixels = new Uint8ClampedArray(PREVIEW_WIDTH * PREVIEW_HEIGHT * 4);
  for (let y = 0; y < PREVIEW_HEIGHT; y += 1) {
    const row = Math.floor(y / TILE_SIZE);
    for (let x = 0; x < PREVIEW_WIDTH; x += 1) {
      const mask = stroke.mask.get(tileKey(Math.floor(x / TILE_SIZE), row));
      if (mask === undefined) continue;
      const value = mask[(y - row * TILE_SIZE) * TILE_SIZE + (x % TILE_SIZE)] as number;
      if (value === 0) continue;
      const at = (y * PREVIEW_WIDTH + x) * 4;
      pixels[at] = color[0];
      pixels[at + 1] = color[1];
      pixels[at + 2] = color[2];
      pixels[at + 3] = (coverageAt(stroke, value) / 65535) * opacity * 255;
    }
  }
  return pixels;
}

const HISTOGRAM_BINS = 24;

/** Where this hand actually spends its pressure, drawn behind the curve that reshapes it. */
export function pressureHistogram(samples: readonly Sample[]): readonly number[] {
  const bins = Array.from({ length: HISTOGRAM_BINS }, () => 0);
  for (const { pressure } of samples) {
    const bin = Math.min(HISTOGRAM_BINS - 1, Math.floor(pressure * HISTOGRAM_BINS));
    bins[bin] = (bins[bin] as number) + 1;
  }
  const most = Math.max(1, ...bins);
  return bins.map((count) => count / most);
}
