import type { Rect } from "../engine/geometry";

/**
 * A mark telling the model where to work. Marks are not paint: they exist only in the image sent to
 * the model and on screen, and never in the painting, an export, or the undo history.
 */
export interface GuideStroke {
  /** x and y in document pixels, alternating. */
  readonly points: readonly number[];
  readonly width: number;
}

export interface GuideColor {
  readonly name: string;
  readonly rgb: readonly [number, number, number];
}

/** The first of these that the painting barely uses, so the model cannot mistake marks for paint. */
export const GUIDE_COLORS: readonly GuideColor[] = [
  { name: "red", rgb: [255, 40, 40] },
  { name: "magenta", rgb: [255, 0, 212] },
  { name: "bright green", rgb: [0, 214, 57] },
  { name: "cyan", rgb: [0, 200, 255] },
];

const CLOSE = 90;
const SAMPLE_STEP = 7;
/** Under one pixel in this many counts as barely used. */
const BARELY_USED = 200;

/** Picks from opaque RGBA pixels. If every color is in use, the least used one. */
export function chooseGuideColor(pixels: Uint8ClampedArray): GuideColor {
  const counts = GUIDE_COLORS.map(() => 0);
  let total = 0;
  for (let at = 0; at < pixels.length; at += 4 * SAMPLE_STEP) {
    total += 1;
    const red = pixels[at] as number;
    const green = pixels[at + 1] as number;
    const blue = pixels[at + 2] as number;
    for (let index = 0; index < GUIDE_COLORS.length; index += 1) {
      const { rgb } = GUIDE_COLORS[index] as GuideColor;
      const distance = Math.abs(red - rgb[0]) + Math.abs(green - rgb[1]) + Math.abs(blue - rgb[2]);
      if (distance < CLOSE) counts[index] = (counts[index] as number) + 1;
    }
  }
  const free = counts.findIndex((count) => count * BARELY_USED <= total);
  if (free >= 0) return GUIDE_COLORS[free] as GuideColor;
  const least = counts.indexOf(Math.min(...counts));
  return GUIDE_COLORS[least] as GuideColor;
}

export function guideBounds(strokes: readonly GuideStroke[]): Rect | null {
  let left = Number.POSITIVE_INFINITY;
  let top = Number.POSITIVE_INFINITY;
  let right = Number.NEGATIVE_INFINITY;
  let bottom = Number.NEGATIVE_INFINITY;
  for (const { points, width } of strokes) {
    for (let index = 0; index + 1 < points.length; index += 2) {
      const x = points[index] as number;
      const y = points[index + 1] as number;
      left = Math.min(left, x - width / 2);
      top = Math.min(top, y - width / 2);
      right = Math.max(right, x + width / 2);
      bottom = Math.max(bottom, y + width / 2);
    }
  }
  return right < left ? null : { x: left, y: top, width: right - left, height: bottom - top };
}

/** Draws antialiased marks into opaque RGBA pixels covering `area`. */
export function drawGuides(
  pixels: Uint8ClampedArray,
  area: Rect,
  strokes: readonly GuideStroke[],
  { rgb }: GuideColor,
): void {
  for (const { points, width } of strokes) {
    const radius = width / 2;
    if (points.length === 2) {
      const x = points[0] as number;
      const y = points[1] as number;
      drawSegment(pixels, area, x, y, x, y, radius, rgb);
    }
    for (let index = 0; index + 3 < points.length; index += 2) {
      drawSegment(
        pixels,
        area,
        points[index] as number,
        points[index + 1] as number,
        points[index + 2] as number,
        points[index + 3] as number,
        radius,
        rgb,
      );
    }
  }
}

/** How far inside or outside a mark's edge a pixel has to be before its distance need not be exact. */
const SURE = 1e-6;

/**
 * One row of a mark. Only pixels on the mark's soft edge need their distance from it worked out
 * exactly. Squares tell the rest apart for far less: a pixel clearly outside is left alone, and one
 * clearly inside takes the mark's color whole.
 */
function drawSegmentRow(
  pixels: Uint8ClampedArray,
  at: number,
  py: number,
  first: number,
  x0: number,
  count: number,
  dx: number,
  dy: number,
  lengthSquared: number,
  radius: number,
  rgb: GuideColor["rgb"],
): void {
  const outside = radius + 0.5 + SURE * (radius + 1);
  const inside = radius - 0.5 - SURE * (radius + 1);
  const outsideSquared = outside * outside;
  const insideSquared = inside > 0 ? inside * inside : -1;
  for (let step = 0; step < count; step += 1, at += 4) {
    // Worked out from the pixel's own place each time, since a running total would drift.
    const x = first + step + 0.5 - x0;
    const along =
      lengthSquared === 0 ? 0 : Math.max(0, Math.min(1, (x * dx + py * dy) / lengthSquared));
    const offX = x - along * dx;
    const offY = py - along * dy;
    const squared = offX * offX + offY * offY;
    if (squared > outsideSquared) continue;
    if (squared < insideSquared) {
      pixels[at] = rgb[0];
      pixels[at + 1] = rgb[1];
      pixels[at + 2] = rgb[2];
      continue;
    }
    const distance = Math.hypot(offX, offY);
    const coverage = Math.max(0, Math.min(1, radius + 0.5 - distance));
    if (coverage === 0) continue;
    for (let channel = 0; channel < 3; channel += 1) {
      const before = pixels[at + channel] as number;
      pixels[at + channel] = before + ((rgb[channel] as number) - before) * coverage;
    }
  }
}

function drawSegment(
  pixels: Uint8ClampedArray,
  area: Rect,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  radius: number,
  rgb: GuideColor["rgb"],
): void {
  const reach = radius + 1;
  const left = Math.max(area.x, Math.floor(Math.min(x0, x1) - reach));
  const right = Math.min(area.x + area.width - 1, Math.ceil(Math.max(x0, x1) + reach));
  const top = Math.max(area.y, Math.floor(Math.min(y0, y1) - reach));
  const bottom = Math.min(area.y + area.height - 1, Math.ceil(Math.max(y0, y1) + reach));
  if (right < left) return;
  const dx = x1 - x0;
  const dy = y1 - y0;
  const lengthSquared = dx * dx + dy * dy;
  for (let y = top; y <= bottom; y += 1) {
    drawSegmentRow(
      pixels,
      ((y - area.y) * area.width + left - area.x) * 4,
      y + 0.5 - y0,
      left,
      x0,
      right - left + 1,
      dx,
      dy,
      lengthSquared,
      radius,
      rgb,
    );
  }
}
