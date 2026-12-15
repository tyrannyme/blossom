import { describe, expect, it } from "vitest";

import { BLEND_MODES, blendColor, isBlendMode, type BlendMode } from "./blend";

const one = (mode: BlendMode, b: number, s: number) => blendColor(mode, b, b, b, s, s, s)[0];

describe("blend modes", () => {
  it("match their definitions", () => {
    expect(one("normal", 0.2, 0.6)).toBeCloseTo(0.6);
    expect(one("multiply", 0.5, 0.5)).toBeCloseTo(0.25);
    expect(one("screen", 0.5, 0.5)).toBeCloseTo(0.75);
    expect(one("overlay", 0.25, 0.5)).toBeCloseTo(0.25);
    expect(one("overlay", 0.75, 0.5)).toBeCloseTo(0.75);
    expect(one("hard-light", 0.5, 0.25)).toBeCloseTo(0.25);
    expect(one("add", 0.75, 0.5)).toBe(1);
    expect(one("darken", 0.2, 0.6)).toBeCloseTo(0.2);
    expect(one("lighten", 0.2, 0.6)).toBeCloseTo(0.6);
    expect(one("color-dodge", 0.25, 0.5)).toBeCloseTo(0.5);
    expect(one("color-burn", 0.75, 0.5)).toBeCloseTo(0.5);
  });

  it("leave the backdrop alone with a neutral source", () => {
    expect(one("multiply", 0.4, 1)).toBeCloseTo(0.4);
    expect(one("screen", 0.4, 0)).toBeCloseTo(0.4);
    expect(one("soft-light", 0.4, 0.5)).toBeCloseTo(0.4);
    expect(one("overlay", 0.4, 0.5)).toBeCloseTo(0.4);
  });

  it("handle the edge cases of dodge and burn", () => {
    expect(one("color-dodge", 0, 1)).toBe(0);
    expect(one("color-dodge", 0.5, 1)).toBe(1);
    expect(one("color-burn", 1, 0)).toBe(1);
    expect(one("color-burn", 0.5, 0)).toBe(0);
  });

  it("stay in range for every mode and input", () => {
    const values = [0, 0.1, 0.25, 0.5, 0.75, 1];
    for (const { id } of BLEND_MODES) {
      for (const b of values) {
        for (const s of values) {
          const [red, green, blue] = blendColor(id, b, 0.3, 1 - b, s, 1 - s, 0.6);
          for (const channel of [red, green, blue] as number[]) {
            expect(channel, id).toBeGreaterThanOrEqual(-1e-9);
            expect(channel, id).toBeLessThanOrEqual(1 + 1e-9);
          }
        }
      }
    }
  });

  it("paints a hue over the shading with Color", () => {
    const [red, green, blue] = blendColor("color", 0.5, 0.5, 0.5, 1, 0, 0);
    expect(red).toBeGreaterThan((green as number) + 0.2);
    expect(0.3 * (red as number) + 0.59 * (green as number) + 0.11 * (blue as number)).toBeCloseTo(
      0.5,
    );
  });

  it("recognizes its own names", () => {
    expect(isBlendMode("multiply")).toBe(true);
    expect(isBlendMode("hologram")).toBe(false);
    expect(isBlendMode(undefined)).toBe(false);
  });
});
