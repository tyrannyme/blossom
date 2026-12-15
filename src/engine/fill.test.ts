import { describe, expect, it } from "vitest";

import { finishFill, floodRegion } from "./fill";

const SIZE = 32;

function image(wall: (x: number, y: number) => boolean): Uint8ClampedArray {
  const pixels = new Uint8ClampedArray(SIZE * SIZE * 4).fill(255);
  for (let y = 0; y < SIZE; y += 1) {
    for (let x = 0; x < SIZE; x += 1) {
      if (wall(x, y)) pixels.set([0, 0, 0, 255], (y * SIZE + x) * 4);
    }
  }
  return pixels;
}

describe("floodRegion", () => {
  it("stops at a line", () => {
    const region = floodRegion(
      image((x) => x === 16),
      SIZE,
      SIZE,
      4,
      4,
      10,
    ) as Uint8Array;
    expect(region[4 * SIZE + 15]).toBe(255);
    expect(region[4 * SIZE + 16]).toBe(0);
    expect(region[4 * SIZE + 20]).toBe(0);
  });

  it("flows around corners, through every row of a winding shape", () => {
    const wall = (x: number, y: number) => (y === 10 && x < 28) || (y === 20 && x > 4);
    const region = floodRegion(image(wall), SIZE, SIZE, 1, 1, 10) as Uint8Array;
    expect(region[28 * SIZE + 1]).toBe(255);
  });

  it("refuses a point off the painting", () => {
    expect(
      floodRegion(
        image(() => false),
        SIZE,
        SIZE,
        -1,
        4,
        10,
      ),
    ).toBeNull();
  });
});

describe("finishFill", () => {
  it("grows under the edge of a line", () => {
    const region = new Uint8Array(SIZE * SIZE);
    for (let y = 8; y < 16; y += 1) region.fill(255, y * SIZE + 8, y * SIZE + 16);
    const { bounds, mask } = finishFill(region, SIZE, SIZE, 2) as NonNullable<
      ReturnType<typeof finishFill>
    >;
    expect(bounds.x).toBeLessThanOrEqual(5);
    const outside = (12 - bounds.y) * bounds.width + (6 - bounds.x);
    expect(mask[outside]).toBeGreaterThan(0);
  });

  it("is nothing for an empty region", () => {
    expect(finishFill(new Uint8Array(SIZE * SIZE), SIZE, SIZE, 2)).toBeNull();
  });
});
