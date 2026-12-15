import { describe, expect, it } from "vitest";

import { chooseGuideColor, drawGuides, GUIDE_COLORS, guideBounds } from "./guides";

function paper(width: number, height: number): Uint8ClampedArray {
  return new Uint8ClampedArray(width * height * 4).fill(255);
}

describe("guides", () => {
  it("draws only where the mark is, in the color it was given", () => {
    const pixels = paper(20, 20);
    const color = GUIDE_COLORS[0] as (typeof GUIDE_COLORS)[number];
    drawGuides(
      pixels,
      { x: 0, y: 0, width: 20, height: 20 },
      [{ points: [2, 10, 18, 10], width: 4 }],
      color,
    );
    expect([...pixels.subarray((10 * 20 + 10) * 4, (10 * 20 + 10) * 4 + 3)]).toEqual([
      ...color.rgb,
    ]);
    expect([...pixels.subarray((1 * 20 + 10) * 4, (1 * 20 + 10) * 4 + 3)]).toEqual([255, 255, 255]);
  });

  it("places marks relative to the area being drawn", () => {
    const pixels = paper(10, 10);
    const color = GUIDE_COLORS[0] as (typeof GUIDE_COLORS)[number];
    drawGuides(
      pixels,
      { x: 100, y: 200, width: 10, height: 10 },
      [{ points: [105, 205], width: 4 }],
      color,
    );
    expect(pixels[(5 * 10 + 5) * 4 + 1]).toBe(color.rgb[1]);
  });

  it("survives a mark entirely outside the area", () => {
    const pixels = paper(4, 4);
    const before = pixels.slice();
    drawGuides(
      pixels,
      { x: 0, y: 0, width: 4, height: 4 },
      [{ points: [90, 90, 95, 95], width: 2 }],
      GUIDE_COLORS[0] as (typeof GUIDE_COLORS)[number],
    );
    expect(pixels).toEqual(before);
  });

  it("avoids a color the painting already uses", () => {
    const pixels = paper(50, 50);
    for (let at = 0; at < pixels.length; at += 4) {
      pixels[at] = 255;
      pixels[at + 1] = 40;
      pixels[at + 2] = 40;
    }
    expect(chooseGuideColor(pixels).name).not.toBe("red");
  });

  it("uses red on an ordinary picture", () => {
    expect(chooseGuideColor(paper(50, 50)).name).toBe("red");
  });

  it("has no bounds without marks, and includes the width of a mark", () => {
    expect(guideBounds([])).toBeNull();
    expect(guideBounds([{ points: [10, 20, 30, 20], width: 4 }])).toEqual({
      x: 8,
      y: 18,
      width: 24,
      height: 4,
    });
  });
});
