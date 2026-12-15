import { describe, expect, it } from "vitest";

import type { Rect } from "./geometry";
import { Painting } from "./painting";
import { selectionFromPolygon, type Selection } from "./selection";
import type { Affine } from "./transform";
import { IDENTITY } from "./transform";

const SIZE = 512;
const WHITE = [255, 255, 255];

function paintBlock(painting: Painting, x: number, y: number, size = 40) {
  painting.beginStroke({
    tool: "paint",
    brush: "ink",
    color: [200, 30, 30],
    size,
    opacity: 1,
  });
  painting.addSamples([
    { x, y, pressure: 1 },
    { x: x + 1, y, pressure: 1 },
  ]);
  painting.endStroke();
}

function pixelAt(painting: Painting, x: number, y: number) {
  const output = new Uint8ClampedArray(4);
  painting.composite({ x, y, width: 1, height: 1 }, output);
  return [output[0], output[1], output[2]];
}

function everything(painting: Painting): Uint8ClampedArray {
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

const rectangle = (x: number, y: number, width: number, height: number) =>
  selectionFromPolygon(
    [x, y, x + width, y, x + width, y + height, x, y + height],
    SIZE,
    SIZE,
  ) as Selection;

const move = (e: number, f: number): Affine => ({ ...IDENTITY, e, f });

describe("painting inside a selection", () => {
  it("only reaches selected pixels", () => {
    const painting = new Painting(SIZE, SIZE);
    painting.setSelection(rectangle(100, 0, 100, SIZE));
    painting.beginStroke({ tool: "paint", brush: "ink", color: [0, 0, 0], size: 30, opacity: 1 });
    painting.addSamples([
      { x: 50, y: 200, pressure: 1 },
      { x: 300, y: 200, pressure: 1 },
    ]);
    painting.endStroke();
    expect(pixelAt(painting, 150, 200)).toEqual([0, 0, 0]);
    expect(pixelAt(painting, 80, 200)).toEqual(WHITE);
    expect(pixelAt(painting, 250, 200)).toEqual(WHITE);
  });

  it("leaves no history entry when a stroke misses the selection entirely", () => {
    const painting = new Painting(SIZE, SIZE);
    painting.setSelection(rectangle(400, 400, 50, 50));
    const clean = everything(painting);
    paintBlock(painting, 100, 100);
    expect(everything(painting)).toEqual(clean);
    painting.undo();
    expect(painting.selection).toBeNull();
  });

  it("erases only inside it too", () => {
    const painting = new Painting(SIZE, SIZE);
    paintBlock(painting, 200, 200, 100);
    painting.setSelection(rectangle(150, 150, 50, 100));
    painting.beginStroke({ tool: "erase", brush: "ink", color: [0, 0, 0], size: 300, opacity: 1 });
    painting.addSamples([{ x: 200, y: 200, pressure: 1 }]);
    painting.endStroke();
    expect(pixelAt(painting, 170, 200)).toEqual(WHITE);
    expect(pixelAt(painting, 220, 200)).toEqual([200, 30, 30]);
  });

  it("undoes a selection like any other edit", () => {
    const painting = new Painting(SIZE, SIZE);
    const selection = rectangle(10, 10, 20, 20);
    painting.setSelection(selection);
    painting.undo();
    expect(painting.selection).toBeNull();
    painting.redo();
    expect(painting.selection).toBe(selection);
  });

  it("clears what is selected, as one undoable edit", () => {
    const painting = new Painting(SIZE, SIZE);
    paintBlock(painting, 200, 200, 100);
    const before = everything(painting);
    painting.setSelection(rectangle(150, 150, 50, 100));
    painting.clearSelected();
    expect(pixelAt(painting, 170, 200)).toEqual(WHITE);
    expect(pixelAt(painting, 220, 200)).toEqual([200, 30, 30]);
    painting.undo();
    expectSame(everything(painting), before);
  });
});

describe("transforming", () => {
  it("frames just the painted pixels", () => {
    const painting = new Painting(SIZE, SIZE);
    paintBlock(painting, 200, 200);
    const frame = painting.beginTransform();
    expect(frame?.width).toBeLessThan(50);
    expect(frame?.x).toBeGreaterThan(170);
  });

  it("refuses when there is nothing to lift, or the layer is hidden", () => {
    const painting = new Painting(SIZE, SIZE);
    expect(painting.beginTransform()).toBeNull();
    paintBlock(painting, 200, 200);
    painting.setSelection(rectangle(400, 400, 20, 20));
    expect(painting.beginTransform()).toBeNull();
    painting.setSelection(null);
    painting.setLayerField(painting.activeLayerId, "visible", false);
    expect(painting.beginTransform()).toBeNull();
  });

  it("moves a whole layer exactly, without softening a pixel", () => {
    const painting = new Painting(SIZE, SIZE);
    paintBlock(painting, 200, 200);
    const before = everything(painting);
    painting.beginTransform();
    painting.commitTransform(move(37, -11));
    const after = everything(painting);
    for (let y = 150; y < 250; y += 1) {
      for (let x = 150; x < 250; x += 1) {
        for (let channel = 0; channel < 3; channel += 1) {
          expect(after[((y - 11) * SIZE + x + 37) * 4 + channel]).toBe(
            before[(y * SIZE + x) * 4 + channel],
          );
        }
      }
    }
  });

  it("rounds a move to whole pixels", () => {
    const painting = new Painting(SIZE, SIZE);
    paintBlock(painting, 200, 200);
    const before = everything(painting);
    painting.beginTransform();
    painting.commitTransform(move(10.4, 0));
    painting.undo();
    expectSame(everything(painting), before);
    painting.beginTransform();
    painting.commitTransform(move(10.4, 0));
    const fractional = everything(painting);
    painting.undo();
    painting.beginTransform();
    painting.commitTransform(move(10, 0));
    expectSame(fractional, everything(painting));
  });

  it("undoes and redoes in one step, selection included", () => {
    const painting = new Painting(SIZE, SIZE);
    paintBlock(painting, 200, 200, 80);
    const selection = rectangle(170, 170, 60, 60);
    painting.setSelection(selection);
    const before = everything(painting);
    painting.beginTransform();
    painting.commitTransform(move(100, 0));
    const after = everything(painting);
    expect(painting.selection?.bounds.x).toBe(270);

    painting.undo();
    expectSame(everything(painting), before);
    expect(painting.selection).toBe(selection);
    painting.redo();
    expectSame(everything(painting), after);
    expect(painting.selection?.bounds.x).toBe(270);
  });

  it("lifts only what is selected, leaving a hole behind", () => {
    const painting = new Painting(SIZE, SIZE);
    paintBlock(painting, 200, 200, 100);
    painting.setSelection(rectangle(150, 150, 50, 100));
    painting.beginTransform();
    painting.commitTransform(move(200, 0));
    expect(pixelAt(painting, 170, 200)).toEqual(WHITE);
    expect(pixelAt(painting, 220, 200)).toEqual([200, 30, 30]);
    expect(pixelAt(painting, 370, 200)).toEqual([200, 30, 30]);
  });

  it("shows while dragging exactly what committing produces", () => {
    const painting = new Painting(SIZE, SIZE);
    paintBlock(painting, 200, 200, 100);
    painting.setLayerField(painting.activeLayerId, "opacity", 0.5);
    painting.setSelection(rectangle(150, 150, 50, 100));
    const matrix: Affine = { a: 0.8, b: 0.3, c: -0.3, d: 0.8, e: 120, f: -10 };
    painting.beginTransform();
    painting.setTransform(move(50, 50));
    painting.setTransform(matrix);
    const preview = everything(painting);
    painting.commitTransform(matrix);
    expectSame(everything(painting), preview);
  });

  it("keeps the saved painting as it was until committed", () => {
    const painting = new Painting(SIZE, SIZE);
    paintBlock(painting, 200, 200);
    const saved = painting.snapshot().layers[0]?.tiles;
    painting.beginTransform();
    painting.setTransform(move(100, 100));
    expect(painting.snapshot().layers[0]?.tiles).toEqual(saved);
  });

  it("cancels back to exactly where it started", () => {
    const painting = new Painting(SIZE, SIZE);
    paintBlock(painting, 200, 200);
    painting.setSelection(rectangle(150, 150, 100, 100));
    const before = everything(painting);
    painting.beginTransform();
    painting.setTransform(move(50, 0));
    painting.cancelTransform();
    expectSame(everything(painting), before);
    expect(painting.transformActive).toBe(false);
  });

  it("leaves no trace when nothing moved", () => {
    const painting = new Painting(SIZE, SIZE);
    paintBlock(painting, 200, 200);
    const before = everything(painting);
    painting.beginTransform();
    painting.setTransform(move(50, 0));
    painting.commitTransform(move(0.2, 0));
    expectSame(everything(painting), before);
    painting.undo();
    expect(pixelAt(painting, 200, 200)).toEqual(WHITE);
  });

  it("blocks other edits while lifted", () => {
    const painting = new Painting(SIZE, SIZE);
    paintBlock(painting, 200, 200);
    painting.beginTransform();
    expect(
      painting.beginStroke({ tool: "paint", brush: "ink", color: [0, 0, 0], size: 9, opacity: 1 }),
    ).toBe(false);
    expect(painting.undo()).toBeNull();
    painting.addLayer();
    expect(painting.layers).toHaveLength(1);
  });

  it("scales up and rotates with smooth edges and no holes", () => {
    const painting = new Painting(SIZE, SIZE);
    paintBlock(painting, 100, 100, 40);
    painting.beginTransform();
    const angle = Math.PI / 4;
    const scale = 3;
    const cos = Math.cos(angle) * scale;
    const sin = Math.sin(angle) * scale;
    // Rotates about the block's center, then carries it to (250, 250).
    painting.commitTransform({
      a: cos,
      b: sin,
      c: -sin,
      d: cos,
      e: 250 - (cos * 100 - sin * 100),
      f: 250 - (sin * 100 + cos * 100),
    });
    expect(pixelAt(painting, 250, 250)).toEqual([200, 30, 30]);
    expect(pixelAt(painting, 285, 250)).toEqual([200, 30, 30]);
    expect(pixelAt(painting, 100, 100)).toEqual(WHITE);
  });

  it("shrinks a lot without losing thin lines to aliasing", () => {
    const painting = new Painting(SIZE, SIZE);
    for (let x = 100; x < 400; x += 4) {
      painting.beginStroke({ tool: "paint", brush: "ink", color: [0, 0, 0], size: 2, opacity: 1 });
      painting.addSamples([
        { x, y: 100, pressure: 1 },
        { x, y: 400, pressure: 1 },
      ]);
      painting.endStroke();
    }
    painting.beginTransform();
    painting.commitTransform({ a: 0.1, b: 0, c: 0, d: 0.1, e: 200, f: 200 });
    // The lines end up spanning x from 210 to 240. This stays clear of both ends.
    const row = new Uint8ClampedArray(20 * 4);
    painting.composite({ x: 215, y: 225, width: 20, height: 1 }, row);
    const values = [...row].filter((_, index) => index % 4 === 0);
    // Evenly grey, rather than a shimmer of black and white.
    expect(Math.max(...values) - Math.min(...values)).toBeLessThan(60);
  });

  it("mirrors exactly, soft edges and all", () => {
    const painting = new Painting(SIZE, SIZE);
    painting.beginStroke({
      tool: "paint",
      brush: "soft",
      color: [20, 90, 200],
      size: 60,
      opacity: 1,
    });
    painting.addSamples([
      { x: 100, y: 200, pressure: 1 },
      { x: 180, y: 240, pressure: 1 },
    ]);
    painting.endStroke();
    const before = everything(painting);
    const frame = painting.beginTransform() as Rect;
    const flip: Affine = { a: -1, b: 0, c: 0, d: 1, e: frame.x * 2 + frame.width, f: 0 };
    painting.commitTransform(flip);
    const after = everything(painting);
    for (let y = frame.y; y < frame.y + frame.height; y += 1) {
      for (let x = frame.x; x < frame.x + frame.width; x += 1) {
        const mirrored = frame.x * 2 + frame.width - 1 - x;
        for (let channel = 0; channel < 3; channel += 1) {
          expect(after[(y * SIZE + mirrored) * 4 + channel]).toBe(
            before[(y * SIZE + x) * 4 + channel],
          );
        }
      }
    }
  });

  it("carries a selection with it, and loses it if moved off the painting", () => {
    const painting = new Painting(SIZE, SIZE);
    paintBlock(painting, 200, 200, 100);
    painting.setSelection(rectangle(150, 150, 100, 100));
    painting.beginTransform();
    painting.commitTransform(move(2000, 0));
    expect(painting.selection).toBeNull();
    expect(pixelAt(painting, 200, 200)).toEqual(WHITE);
    painting.undo();
    expect(pixelAt(painting, 200, 200)).toEqual([200, 30, 30]);
    expect(painting.selection).not.toBeNull();
  });
});
