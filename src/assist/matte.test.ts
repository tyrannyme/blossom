import { describe, expect, it } from "vitest";

import { inkAlpha } from "../engine/image";
import { buildMatte } from "./matte";

const SIZE = 64;

function image(paint: (x: number, y: number) => readonly [number, number, number]) {
  const pixels = new Uint8ClampedArray(SIZE * SIZE * 4);
  for (let y = 0; y < SIZE; y += 1) {
    for (let x = 0; x < SIZE; x += 1) {
      pixels.set([...paint(x, y), 255], (y * SIZE + x) * 4);
    }
  }
  return pixels;
}

const WHITE = [255, 255, 255] as const;
const SKIN = [245, 215, 200] as const;
const INK = [20, 20, 20] as const;
const at = (x: number, y: number) => y * SIZE + x;

describe("buildMatte", () => {
  it("takes thin ink for line art, leaving the inside of shapes open", () => {
    const outline = (x: number, y: number) =>
      ((x === 10 || x === 50) && y >= 10 && y <= 50) ||
      ((y === 10 || y === 50) && x >= 10 && x <= 50);
    const { lineArt, inside } = buildMatte(
      image((x, y) => (outline(x, y) ? INK : WHITE)),
      SIZE,
      SIZE,
    );
    expect(lineArt).toBe(true);
    expect(inside[at(30, 30)]).toBe(0);
  });

  it("keeps a painted subject solid, and removes the paper around it", () => {
    const circle = (x: number, y: number) => Math.hypot(x - 32, y - 32) < 22;
    const { lineArt, inside } = buildMatte(
      image((x, y) => (circle(x, y) ? SKIN : WHITE)),
      SIZE,
      SIZE,
    );
    expect(lineArt).toBe(false);
    expect(inside[at(32, 32)]).toBe(255);
    expect(inside[at(2, 2)]).toBe(0);
  });

  it("keeps a white shape that is walled in by paint", () => {
    const ring = (x: number, y: number) => {
      const distance = Math.hypot(x - 32, y - 32);
      return distance < 26 && distance >= 8;
    };
    const { inside } = buildMatte(
      image((x, y) =>
        ring(x, y) ? SKIN : Math.hypot(x - 32, y - 32) < 8 ? [242, 242, 242] : WHITE,
      ),
      SIZE,
      SIZE,
    );
    expect(inside[at(32, 32)]).toBe(255);
  });
});

describe("inkAlpha", () => {
  it("is nothing on paper and everything for black", () => {
    expect(inkAlpha(255, 255, 255)).toBe(0);
    expect(inkAlpha(252, 251, 253)).toBe(0);
    expect(inkAlpha(0, 0, 0)).toBe(1);
  });
});
