import { describe, expect, it } from "vitest";

import { rgbToHex, rgbToPicker } from "./color";

describe("colors sampled from the painting", () => {
  it("writes hex", () => {
    expect(rgbToHex(31, 41, 51)).toBe("#1f2933");
    expect(rgbToHex(0, 0, 255)).toBe("#0000ff");
  });

  it("converts to the picker's terms", () => {
    const value = rgbToPicker(31, 41, 51);
    expect(value.hue).toBeCloseTo(210, 0);
    expect(value.saturation).toBeCloseTo(24, 0);
    expect(value.lightness).toBeCloseTo(16, 0);
  });

  it("handles neutrals and each hue range", () => {
    expect(rgbToPicker(128, 128, 128).saturation).toBe(0);
    expect(rgbToPicker(255, 255, 255).lightness).toBe(100);
    expect(rgbToPicker(255, 0, 0).hue).toBeCloseTo(0, 5);
    expect(rgbToPicker(0, 255, 0).hue).toBeCloseTo(120, 5);
    expect(rgbToPicker(0, 0, 255).hue).toBeCloseTo(240, 5);
    expect(rgbToPicker(255, 0, 128).hue).toBeGreaterThan(300);
  });
});
