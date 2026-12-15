import { describe, expect, it } from "vitest";

import {
  combineSelections,
  ellipsePolygon,
  coverageAt,
  featherSelection,
  growSelection,
  invertSelection,
  outlineContains,
  parseOutline,
  selectAll,
  selectionFromAlpha,
  selectionFromColor,
  selectionFromPolygon,
  selectionOutline,
  translateSelection,
  type Selection,
} from "./selection";

const square = (x: number, y: number, size: number) =>
  selectionFromPolygon([x, y, x + size, y, x + size, y + size, x, y + size], 512, 512) as Selection;

describe("selectionFromPolygon", () => {
  it("fills a shape, with crisp whole-pixel edges", () => {
    const selection = square(10, 20, 30);
    expect(selection.bounds).toEqual({ x: 10, y: 20, width: 30, height: 30 });
    expect(coverageAt(selection, 10, 20)).toBe(255);
    expect(coverageAt(selection, 39, 49)).toBe(255);
    expect(coverageAt(selection, 40, 49)).toBe(0);
  });

  it("has soft edges where a shape falls between pixels", () => {
    const selection = square(10.5, 20, 30);
    expect(coverageAt(selection, 10, 25)).toBeGreaterThan(120);
    expect(coverageAt(selection, 10, 25)).toBeLessThan(135);
    expect(coverageAt(selection, 20, 25)).toBe(255);
  });

  it("stays filled where a lasso crosses itself", () => {
    const bow = [100, 100, 200, 200, 200, 100, 100, 200];
    const selection = selectionFromPolygon(bow, 512, 512) as Selection;
    expect(coverageAt(selection, 110, 150)).toBe(255);
    expect(coverageAt(selection, 190, 150)).toBe(255);
    expect(coverageAt(selection, 150, 110)).toBe(0);
  });

  it("is clipped to the document, and is nothing if entirely outside", () => {
    expect(square(-10, -10, 30).bounds).toEqual({ x: 0, y: 0, width: 20, height: 20 });
    expect(selectionFromPolygon([600, 600, 700, 600, 700, 700], 512, 512)).toBeNull();
    expect(selectionFromPolygon([10, 10, 20, 20], 512, 512)).toBeNull();
  });
});

describe("combining selections", () => {
  it("adds and subtracts", () => {
    const a = square(0, 0, 20);
    const b = square(10, 0, 20);
    const added = combineSelections(a, b, "add") as Selection;
    expect(added.bounds.width).toBe(30);
    expect(coverageAt(added, 25, 5)).toBe(255);
    const removed = combineSelections(a, b, "subtract") as Selection;
    expect(removed.bounds.width).toBe(10);
    expect(coverageAt(removed, 15, 5)).toBe(0);
  });

  it("treats no selection sensibly", () => {
    const a = square(0, 0, 20);
    expect(combineSelections(null, a, "add")).toBe(a);
    expect(combineSelections(null, a, "subtract")).toBeNull();
    expect(combineSelections(a, null, "new")).toBeNull();
    expect(combineSelections(a, a, "subtract")).toBeNull();
  });

  it("inverts, and selecting everything then inverting leaves nothing", () => {
    const inverted = invertSelection(square(0, 0, 20), 512, 512) as Selection;
    expect(coverageAt(inverted, 5, 5)).toBe(0);
    expect(coverageAt(inverted, 300, 300)).toBe(255);
    expect(invertSelection(selectAll(64, 64), 64, 64)).toBeNull();
    expect(coverageAt(invertSelection(null, 64, 64) as Selection, 1, 1)).toBe(255);
  });
});

describe("selectionOutline", () => {
  it("traces a rectangle by its corners", () => {
    const path = selectionOutline(square(10, 20, 30));
    expect(path).toContain("10 20");
    expect(path).toContain("40 50");
    expect(path.match(/[ML]/g)).toHaveLength(4);
  });

  it("gives a hole its own loop", () => {
    const ring = combineSelections(square(0, 0, 30), square(10, 10, 10), "subtract") as Selection;
    expect(selectionOutline(ring).match(/M/g)).toHaveLength(2);
  });
});

describe("ellipse marquee", () => {
  it("selects the center, excludes corners, and is independent of drag direction", () => {
    const forward = selectionFromPolygon(ellipsePolygon(10, 20, 110, 80), 200, 200)!;
    const backward = selectionFromPolygon(ellipsePolygon(110, 80, 10, 20), 200, 200)!;
    expect(backward).toEqual(forward);
    expect(coverageAt(forward, 60, 50)).toBe(255);
    expect(coverageAt(forward, 10, 20)).toBe(0);
    expect([...forward.mask].some((value) => value > 0 && value < 255)).toBe(true);
  });
  it("ignores a collapsed or incomplete drag", () => {
    expect(ellipsePolygon(0, 0, 0, 50)).toEqual([]);
    expect(ellipsePolygon(0, 0, NaN, 50)).toEqual([]);
  });
});

const box = (x: number, y: number, size: number) =>
  selectionFromPolygon([x, y, x + size, y, x + size, y + size, x, y + size], 200, 200) as Selection;

/** A 200 pixel square with a red block on white, premultiplied, plus a pale antialiased edge. */
function painted(): Uint8ClampedArray {
  const pixels = new Uint8ClampedArray(200 * 200 * 4).fill(255);
  const paint = (x: number, y: number, [r, g, b]: readonly number[]) => {
    const at = (y * 200 + x) * 4;
    pixels[at] = r as number;
    pixels[at + 1] = g as number;
    pixels[at + 2] = b as number;
  };
  for (let y = 20; y < 60; y += 1) {
    for (let x = 20; x < 60; x += 1) paint(x, y, [200, 30, 30]);
  }
  // A second block of the same color elsewhere, not touching the first.
  for (let y = 120; y < 140; y += 1) {
    for (let x = 120; x < 140; x += 1) paint(x, y, [200, 30, 30]);
  }
  // A halfway column just right of the first block.
  for (let y = 20; y < 60; y += 1) paint(60, y, [228, 142, 142]);
  return pixels;
}

describe("color selection", () => {
  it("takes only the connected area when contiguous", () => {
    const selection = selectionFromColor(painted(), 200, 200, 30, 30, 10, true) as Selection;
    expect(coverageAt(selection, 30, 30)).toBe(255);
    expect(coverageAt(selection, 125, 125)).toBe(0);
    expect(coverageAt(selection, 10, 10)).toBe(0);
  });

  it("takes every matching pixel when not contiguous", () => {
    const selection = selectionFromColor(painted(), 200, 200, 30, 30, 10, false) as Selection;
    expect(coverageAt(selection, 125, 125)).toBe(255);
  });

  it("partly selects an in-between edge beside the region, but not paper", () => {
    const selection = selectionFromColor(painted(), 200, 200, 30, 30, 10, true) as Selection;
    const edge = coverageAt(selection, 60, 30);
    expect(edge).toBeGreaterThan(0);
    expect(edge).toBeLessThan(255);
    expect(coverageAt(selection, 61, 30)).toBe(0);
  });

  it("is exact at tolerance zero", () => {
    const selection = selectionFromColor(painted(), 200, 200, 30, 30, 0, true) as Selection;
    expect(coverageAt(selection, 60, 30)).toBe(0);
    expect(selection.bounds).toEqual({ x: 20, y: 20, width: 40, height: 40 });
  });

  it("is nothing outside the painting", () => {
    expect(selectionFromColor(painted(), 200, 200, -1, 0, 10, true)).toBeNull();
    expect(selectionFromColor(painted(), 200, 200, 200, 0, 10, true)).toBeNull();
  });
});

describe("selecting a layer's paint", () => {
  it("copies alpha, including soft edges", () => {
    const pixels = new Uint8ClampedArray(64 * 64 * 4);
    pixels[(10 * 64 + 12) * 4 + 3] = 128;
    pixels[(11 * 64 + 12) * 4 + 3] = 255;
    const selection = selectionFromAlpha(pixels, 64, 64) as Selection;
    expect(selection.bounds).toEqual({ x: 12, y: 10, width: 1, height: 2 });
    expect(coverageAt(selection, 12, 10)).toBe(128);
    expect(coverageAt(selection, 12, 11)).toBe(255);
  });

  it("is nothing when the layer is empty", () => {
    expect(selectionFromAlpha(new Uint8ClampedArray(64 * 64 * 4), 64, 64)).toBeNull();
  });
});

describe("moving a selection", () => {
  it("moves the mask exactly, keeping soft values", () => {
    const soft = selectionFromPolygon([10.5, 10, 20, 10, 20, 20, 10.5, 20], 64, 64) as Selection;
    const moved = translateSelection(soft, 7, -3, 64, 64) as Selection;
    expect(moved.bounds).toEqual({
      x: soft.bounds.x + 7,
      y: soft.bounds.y - 3,
      width: soft.bounds.width,
      height: soft.bounds.height,
    });
    expect([...moved.mask]).toEqual([...soft.mask]);
  });

  it("returns the same selection for a zero move", () => {
    const selection = box(10, 10, 20);
    expect(translateSelection(selection, 0, 0, 200, 200)).toBe(selection);
  });

  it("clips what leaves the painting, and is nothing when all of it does", () => {
    const selection = box(10, 10, 20);
    const clipped = translateSelection(selection, -15, 0, 200, 200) as Selection;
    expect(clipped.bounds).toEqual({ x: 0, y: 10, width: 15, height: 20 });
    expect(translateSelection(selection, -40, 0, 200, 200)).toBeNull();
  });
});

describe("feathering", () => {
  it("softens an edge symmetrically and leaves the middle alone", () => {
    const selection = box(50, 50, 100);
    const soft = featherSelection(selection, 8, 200, 200) as Selection;
    expect(coverageAt(soft, 100, 100)).toBe(255);
    expect(coverageAt(soft, 49, 100)).toBeGreaterThan(90);
    expect(coverageAt(soft, 49, 100)).toBeLessThan(135);
    expect(coverageAt(soft, 50, 100)).toBeGreaterThan(120);
    expect(coverageAt(soft, 30, 100)).toBe(0);
    for (let x = 30; x < 50; x += 1) {
      expect(coverageAt(soft, x + 1, 100)).toBeGreaterThanOrEqual(coverageAt(soft, x, 100));
    }
  });

  it("does something at the smallest radius", () => {
    const soft = featherSelection(box(50, 50, 40), 1, 200, 200) as Selection;
    expect([...soft.mask].some((value) => value > 0 && value < 255)).toBe(true);
  });

  it("stays solid against the edge of the painting", () => {
    const all = selectAll(100, 100);
    expect(featherSelection(all, 8, 100, 100)).toEqual(all);
    const left = selectionFromPolygon([0, 40, 30, 40, 30, 60, 0, 60], 100, 100) as Selection;
    const soft = featherSelection(left, 4, 100, 100) as Selection;
    expect(coverageAt(soft, 0, 50)).toBe(255);
    expect(coverageAt(soft, 1, 50)).toBe(255);
  });
});

describe("growing and shrinking", () => {
  it("grows crisp straight edges by exactly the amount, and rounds corners", () => {
    const selection = growSelection(box(50, 50, 40), 5, 200, 200) as Selection;
    expect(coverageAt(selection, 45, 70)).toBe(255);
    expect(coverageAt(selection, 44, 70)).toBe(0);
    expect(coverageAt(selection, 94, 70)).toBe(255);
    expect(coverageAt(selection, 95, 70)).toBe(0);
    expect(coverageAt(selection, 45, 45)).toBe(0);
    expect(coverageAt(selection, 50, 50)).toBe(255);
  });

  it("shrinks by exactly the amount, keeping square corners", () => {
    const selection = growSelection(box(50, 50, 40), -5, 200, 200) as Selection;
    expect(selection.bounds).toEqual({ x: 55, y: 55, width: 30, height: 30 });
    expect(coverageAt(selection, 55, 55)).toBe(255);
    expect(coverageAt(selection, 54, 55)).toBe(0);
  });

  it("is nothing when shrunk past its middle", () => {
    expect(growSelection(box(50, 50, 8), -5, 200, 200)).toBeNull();
  });

  it("does not eat along the edge of the painting", () => {
    expect(growSelection(selectAll(64, 64), -10, 64, 64)).toEqual(selectAll(64, 64));
    const left = selectionFromPolygon([0, 20, 40, 20, 40, 44, 0, 44], 64, 64) as Selection;
    const shrunk = growSelection(left, -5, 64, 64) as Selection;
    expect(coverageAt(shrunk, 0, 32)).toBe(255);
    expect(coverageAt(shrunk, 34, 32)).toBe(255);
    expect(coverageAt(shrunk, 35, 32)).toBe(0);
  });

  it("keeps a feathered edge as soft as it was", () => {
    const soft = featherSelection(box(60, 60, 80), 8, 200, 200) as Selection;
    const grown = growSelection(soft, 10, 200, 200) as Selection;
    // The half-way point moved out by the amount, and it did not get any crisper.
    expect(coverageAt(soft, 59, 100)).toBeGreaterThan(80);
    expect(coverageAt(grown, 49, 100)).toBeGreaterThan(80);
    expect(coverageAt(grown, 49, 100)).toBeLessThan(170);
    expect(coverageAt(grown, 44, 100)).toBeGreaterThan(0);
    expect(coverageAt(grown, 44, 100)).toBeLessThan(128);
  });
});

describe("outline for a very soft selection", () => {
  it("still draws when nothing is half selected", () => {
    const faint = featherSelection(box(60, 60, 4), 12, 200, 200) as Selection;
    expect(Math.max(...faint.mask)).toBeLessThan(128);
    expect(selectionOutline(faint)).not.toBe("");
  });
});

describe("hit testing the outline", () => {
  it("is inside a shape and outside its hole", () => {
    const ring = combineSelections(box(0, 0, 30), box(10, 10, 10), "subtract") as Selection;
    const edges = parseOutline(selectionOutline(ring));
    expect(outlineContains(edges, 5, 5)).toBe(true);
    expect(outlineContains(edges, 15, 15)).toBe(false);
    expect(outlineContains(edges, 40, 5)).toBe(false);
  });
});
