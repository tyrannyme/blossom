import { describe, expect, it } from "vitest";

import { Stabilizer } from "./stabilizer";

describe("Stabilizer", () => {
  it("passes points through at radius zero", () => {
    const stabilizer = new Stabilizer(0);
    for (const point of [
      { x: 0, y: 0 },
      { x: 13, y: 7 },
      { x: -4, y: 90 },
    ]) {
      expect(stabilizer.follow(point)).toEqual(point);
    }
  });

  it("starts exactly at the first point", () => {
    expect(new Stabilizer(30).follow({ x: 5, y: 9 })).toEqual({ x: 5, y: 9 });
  });

  it("removes hand shake smaller than the radius", () => {
    const stabilizer = new Stabilizer(20);
    stabilizer.follow({ x: 100, y: 100 });
    for (let step = 0; step < 50; step += 1) {
      const output = stabilizer.follow({ x: 100 + (step % 2) * 10, y: 100 - (step % 3) * 8 });
      expect(output).toEqual({ x: 100, y: 100 });
    }
  });

  it("trails the pen by the radius on a long pull", () => {
    const stabilizer = new Stabilizer(20);
    stabilizer.follow({ x: 0, y: 0 });
    const output = stabilizer.follow({ x: 200, y: 0 });
    expect(output.x).toBeCloseTo(180);
    expect(output.y).toBeCloseTo(0);
  });

  it("does not depend on how many events describe the same motion", () => {
    const run = (steps: number) => {
      const stabilizer = new Stabilizer(25);
      stabilizer.follow({ x: 0, y: 0 });
      let output = { x: 0, y: 0 };
      for (let step = 1; step <= steps; step += 1) {
        output = stabilizer.follow({ x: (step / steps) * 300, y: 0 });
      }
      return output.x;
    };
    expect(run(3)).toBeCloseTo(run(300));
  });
});
