import { describe, expect, it } from "vitest";

import type { Rect } from "../engine/geometry";
import * as fast from "./guides";
import { GUIDE_COLORS, type GuideColor, type GuideStroke } from "./guides";

/**
 * Drawing marks into the image a model sees was made quicker. What follows is how they were drawn
 * before, kept word for word as the thing to compare against, so the image sent stays the same to
 * the last level.
 */

const CLOSE = 90;
const SAMPLE_STEP = 7;
/** Under one pixel in this many counts as barely used. */
const BARELY_USED = 200;

/** Picks from opaque RGBA pixels. If every color is in use, the least used one. */
function chooseGuideColor(pixels: Uint8ClampedArray): GuideColor {
  const counts = GUIDE_COLORS.map(() => 0);
  let total = 0;
  for (let at = 0; at < pixels.length; at += 4 * SAMPLE_STEP) {
    total += 1;
    GUIDE_COLORS.forEach(({ rgb }, index) => {
      const distance =
        Math.abs((pixels[at] as number) - rgb[0]) +
        Math.abs((pixels[at + 1] as number) - rgb[1]) +
        Math.abs((pixels[at + 2] as number) - rgb[2]);
      if (distance < CLOSE) counts[index] = (counts[index] as number) + 1;
    });
  }
  const free = counts.findIndex((count) => count * BARELY_USED <= total);
  if (free >= 0) return GUIDE_COLORS[free] as GuideColor;
  const least = counts.indexOf(Math.min(...counts));
  return GUIDE_COLORS[least] as GuideColor;
}

/** Draws antialiased marks into opaque RGBA pixels covering `area`. */
function drawGuides(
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
  const dx = x1 - x0;
  const dy = y1 - y0;
  const lengthSquared = dx * dx + dy * dy;
  for (let y = top; y <= bottom; y += 1) {
    for (let x = left; x <= right; x += 1) {
      const px = x + 0.5 - x0;
      const py = y + 0.5 - y0;
      const along =
        lengthSquared === 0 ? 0 : Math.max(0, Math.min(1, (px * dx + py * dy) / lengthSquared));
      const distance = Math.hypot(px - along * dx, py - along * dy);
      const coverage = Math.max(0, Math.min(1, radius + 0.5 - distance));
      if (coverage === 0) continue;
      const at = ((y - area.y) * area.width + x - area.x) * 4;
      for (let channel = 0; channel < 3; channel += 1) {
        const before = pixels[at + channel] as number;
        pixels[at + channel] = before + ((rgb[channel] as number) - before) * coverage;
      }
    }
  }
}

function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("marks match the ones drawn before", () => {
  it("draws the same marks of any width, at any place, on and off the image", () => {
    const next = random(1);
    for (let round = 0; round < 60; round += 1) {
      const area = {
        x: Math.floor(next() * 300),
        y: Math.floor(next() * 300),
        width: 1 + Math.floor(next() * 220),
        height: 1 + Math.floor(next() * 160),
      };
      const strokes: GuideStroke[] = [];
      for (let stroke = 0; stroke < 4; stroke += 1) {
        const points: number[] = [];
        // A single point is a dot, two the same a dot as well, and halves land between pixels.
        const count = stroke === 0 ? 1 : 2 + Math.floor(next() * 5);
        for (let point = 0; point < count; point += 1) {
          const x = area.x - 40 + next() * (area.width + 80);
          const y = area.y - 40 + next() * (area.height + 80);
          points.push(
            round % 3 === 0 ? Math.round(x) + 0.5 : x,
            round % 3 === 0 ? Math.round(y) : y,
          );
        }
        if (stroke === 1)
          points.push(points[points.length - 2] as number, points[points.length - 1] as number);
        strokes.push({ points, width: [0.3, 1, 2, 7.5, 12, 41][Math.floor(next() * 6)] as number });
      }
      const got = new Uint8ClampedArray(area.width * area.height * 4);
      for (let at = 0; at < got.length; at += 1) got[at] = next() * 255;
      const wanted = got.slice();
      const color = GUIDE_COLORS[round % GUIDE_COLORS.length] as GuideColor;
      fast.drawGuides(got, area, strokes, color);
      drawGuides(wanted, area, strokes, color);
      // Byte by byte, which is far quicker than asking the test runner to compare whole images.
      let differs = -1;
      for (let at = 0; at < wanted.length && differs < 0; at += 1) {
        if (got[at] !== wanted[at]) differs = at;
      }
      expect(differs).toBe(-1);
    }
  });

  it("picks the same color to draw them in", () => {
    const next = random(2);
    for (let round = 0; round < 40; round += 1) {
      const pixels = new Uint8ClampedArray(4 * (1 + Math.floor(next() * 4000)));
      // Some rounds fill the image with the guide colors themselves, so none is free.
      for (let at = 0; at < pixels.length; at += 4) {
        const { rgb } = GUIDE_COLORS[Math.floor(next() * (round % 4 === 0 ? 4 : 2))] as GuideColor;
        const drift = round % 2 === 0 ? 60 : 300;
        pixels[at] = rgb[0] + (next() - 0.5) * drift;
        pixels[at + 1] = rgb[1] + (next() - 0.5) * drift;
        pixels[at + 2] = rgb[2] + (next() - 0.5) * drift;
        pixels[at + 3] = 255;
      }
      expect(fast.chooseGuideColor(pixels)).toBe(chooseGuideColor(pixels));
    }
    expect(fast.chooseGuideColor(new Uint8ClampedArray(0))).toBe(
      chooseGuideColor(new Uint8ClampedArray(0)),
    );
  });
});
