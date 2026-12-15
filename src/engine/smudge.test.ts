import { describe, expect, it } from "vitest";

import { Painting } from "./painting";
import { selectionFromPolygon, type Selection } from "./selection";

const SIZE = 512;
const WHITE = [255, 255, 255];

function block(painting: Painting) {
  painting.beginStroke({
    tool: "paint",
    brush: "ink",
    color: [200, 30, 30],
    size: 100,
    opacity: 1,
  });
  painting.addSamples([
    { x: 150, y: 250, pressure: 1 },
    { x: 200, y: 250, pressure: 1 },
  ]);
  painting.endStroke();
}

function smudge(painting: Painting, strength = 1, y = 250) {
  painting.beginStroke({
    tool: "smudge",
    brush: "soft",
    color: [0, 0, 0],
    size: 60,
    opacity: strength,
  });
  painting.addSamples([
    { x: 180, y, pressure: 1 },
    { x: 260, y, pressure: 1 },
    { x: 340, y, pressure: 1 },
  ]);
  painting.endStroke();
}

function pixelAt(painting: Painting, x: number, y: number) {
  const output = new Uint8ClampedArray(4);
  painting.composite({ x, y, width: 1, height: 1 }, output);
  return [output[0], output[1], output[2]];
}

function everything(painting: Painting) {
  const output = new Uint8ClampedArray(SIZE * SIZE * 4);
  painting.composite(painting.bounds, output);
  return output;
}

function same(a: Uint8ClampedArray, b: Uint8ClampedArray): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}

function expectSame(a: Uint8ClampedArray, b: Uint8ClampedArray): void {
  expect(same(a, b)).toBe(true);
}

describe("smudging", () => {
  it("drags paint along the stroke, thinning as it goes", () => {
    const painting = new Painting(SIZE, SIZE);
    block(painting);
    expect(pixelAt(painting, 280, 250)).toEqual(WHITE);
    smudge(painting);
    const near = pixelAt(painting, 270, 250);
    const far = pixelAt(painting, 330, 250);
    expect(near[1]).toBeLessThan(200);
    expect(near[0]).toBeGreaterThan(near[1] as number);
    expect(far[1]).toBeGreaterThan(near[1] as number);
  });

  it("tapers away instead of running on as a solid tube", () => {
    const painting = new Painting(SIZE, SIZE);
    block(painting);
    painting.beginStroke({ tool: "smudge", brush: "soft", color: [0, 0, 0], size: 60, opacity: 1 });
    painting.addSamples([
      { x: 180, y: 250, pressure: 1 },
      { x: 300, y: 250, pressure: 1 },
      { x: 500, y: 250, pressure: 1 },
    ]);
    painting.endStroke();
    const near = pixelAt(painting, 270, 250)[1] as number;
    const far = pixelAt(painting, 440, 250)[1] as number;
    expect(near).toBeLessThan(160);
    expect(far).toBeGreaterThan(near + 60);
    expect(pixelAt(painting, 495, 250)[1]).toBeGreaterThan(240);
  });

  it("never thins solid paint enough to show the paper through", () => {
    const painting = new Painting(SIZE, SIZE);
    painting.beginStroke({
      tool: "paint",
      brush: "ink",
      color: [30, 60, 200],
      size: 200,
      opacity: 1,
    });
    painting.addSamples([
      { x: 120, y: 250, pressure: 1 },
      { x: 400, y: 250, pressure: 1 },
    ]);
    painting.endStroke();
    painting.beginStroke({ tool: "smudge", brush: "soft", color: [0, 0, 0], size: 60, opacity: 1 });
    painting.addSamples([
      { x: 150, y: 250, pressure: 1 },
      { x: 250, y: 250, pressure: 1 },
      { x: 370, y: 250, pressure: 1 },
    ]);
    painting.endStroke();
    expect(pixelAt(painting, 300, 250)).toEqual([30, 60, 200]);
  });

  it("moves no color but what was there, so bare paper gains no fringe", () => {
    const painting = new Painting(SIZE, SIZE);
    block(painting);
    smudge(painting);
    const [red, green, blue] = pixelAt(painting, 290, 250) as [number, number, number];
    // Red paint thinning over white stays on the line between the two.
    expect(Math.abs(green - blue)).toBeLessThanOrEqual(2);
    expect(red).toBeGreaterThanOrEqual(green);
  });

  it("does more at greater strength", () => {
    const light = new Painting(SIZE, SIZE);
    const strong = new Painting(SIZE, SIZE);
    block(light);
    block(strong);
    smudge(light, 0.2);
    smudge(strong, 1);
    expect(pixelAt(strong, 270, 250)[1]).toBeLessThan(pixelAt(light, 270, 250)[1] as number);
  });

  it("changes nothing with a tap", () => {
    const painting = new Painting(SIZE, SIZE);
    block(painting);
    const before = everything(painting);
    painting.beginStroke({ tool: "smudge", brush: "soft", color: [0, 0, 0], size: 60, opacity: 1 });
    painting.addSamples([{ x: 200, y: 250, pressure: 1 }]);
    painting.endStroke();
    expectSame(everything(painting), before);
  });

  it("stays inside a selection", () => {
    const painting = new Painting(SIZE, SIZE);
    block(painting);
    painting.setSelection(
      selectionFromPolygon([0, 0, 280, 0, 280, SIZE, 0, SIZE], SIZE, SIZE) as Selection,
    );
    smudge(painting);
    expect(pixelAt(painting, 270, 250)).not.toEqual(WHITE);
    expect(pixelAt(painting, 300, 250)).toEqual(WHITE);
  });

  it("undoes in one step, and cancelling leaves no trace", () => {
    const painting = new Painting(SIZE, SIZE);
    block(painting);
    const before = everything(painting);
    smudge(painting);
    expect(same(everything(painting), before)).toBe(false);
    painting.undo();
    expectSame(everything(painting), before);
    painting.beginStroke({ tool: "smudge", brush: "soft", color: [0, 0, 0], size: 60, opacity: 1 });
    painting.addSamples([
      { x: 180, y: 250, pressure: 1 },
      { x: 340, y: 250, pressure: 1 },
    ]);
    painting.cancelStroke();
    expectSame(everything(painting), before);
  });

  it("over bare canvas does nothing at all, and keeps no history", () => {
    const painting = new Painting(SIZE, SIZE);
    block(painting);
    const before = everything(painting);
    smudge(painting, 1, 450);
    expectSame(everything(painting), before);
    painting.undo();
    expect(pixelAt(painting, 180, 250)).toEqual(WHITE);
  });

  it("works across tile edges and at the edge of the painting", () => {
    const painting = new Painting(SIZE, SIZE);
    painting.beginStroke({ tool: "paint", brush: "ink", color: [0, 0, 0], size: 80, opacity: 1 });
    painting.addSamples([
      { x: 480, y: 250, pressure: 1 },
      { x: 500, y: 250, pressure: 1 },
    ]);
    painting.endStroke();
    painting.beginStroke({ tool: "smudge", brush: "soft", color: [0, 0, 0], size: 80, opacity: 1 });
    painting.addSamples([
      { x: 511, y: 256, pressure: 1 },
      { x: 400, y: 256, pressure: 1 },
      { x: 300, y: 256, pressure: 1 },
    ]);
    painting.endStroke();
    expect(pixelAt(painting, 420, 256)[0]).toBeLessThan(250);
    expect(pixelAt(painting, 256, 255)[0]).toBeLessThanOrEqual(255);
  });
});
