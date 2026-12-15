import { describe, expect, it } from "vitest";

import { GRAIN, GRAIN_SIZE } from "./grain";
import { Painting } from "./painting";

describe("grain brush", () => {
  it("has real texture to catch", () => {
    let low = 0;
    let high = 0;
    for (const value of GRAIN) {
      if (value < 0.1) low += 1;
      if (value > 0.9) high += 1;
    }
    expect(low / GRAIN.length).toBeGreaterThan(0.1);
    expect(high / GRAIN.length).toBeGreaterThan(0.1);
  });

  it("wraps without a hard edge", () => {
    let jump = 0;
    let across = 0;
    for (let y = 0; y < GRAIN_SIZE; y += 1) {
      jump += Math.abs(
        (GRAIN[y * GRAIN_SIZE] as number) - (GRAIN[y * GRAIN_SIZE + GRAIN_SIZE - 1] as number),
      );
      across += Math.abs(
        (GRAIN[y * GRAIN_SIZE + 100] as number) - (GRAIN[y * GRAIN_SIZE + 99] as number),
      );
    }
    expect(jump).toBeLessThan(across * 1.6);
  });

  function paint() {
    const painting = new Painting(512, 512);
    painting.beginStroke({
      tool: "paint",
      brush: "grain",
      color: [0, 0, 0],
      size: 120,
      opacity: 1,
    });
    painting.addSamples([
      { x: 60, y: 256, pressure: 1 },
      { x: 450, y: 256, pressure: 1 },
    ]);
    painting.endStroke();
    const pixels = new Uint8ClampedArray(512 * 512 * 4);
    painting.composite(painting.bounds, pixels);
    return pixels;
  }

  it("leaves texture in the paint, unlike a smooth brush", () => {
    const pixels = paint();
    let dark = 0;
    let light = 0;
    for (let x = 150; x < 350; x += 1) {
      const value = pixels[(256 * 512 + x) * 4] as number;
      if (value < 120) dark += 1;
      if (value > 200) light += 1;
    }
    expect(dark).toBeGreaterThan(5);
    expect(light).toBeGreaterThan(5);
  });

  it("is deterministic", () => {
    expect(Buffer.compare(Buffer.from(paint().buffer), Buffer.from(paint().buffer))).toBe(0);
  });
});
