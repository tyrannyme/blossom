import { describe, expect, it } from "vitest";

import { cropHandleAt, dragCrop, fitCropToRatio, MINIMUM_CROP, ratioValue } from "./crop";

const view = { x: 0, y: 0, zoom: 1, rotation: 0 };

describe("cropHandleAt", () => {
  const rect = { x: 100, y: 100, width: 200, height: 100 };
  it("finds corners, edges, the inside, and outside", () => {
    expect(cropHandleAt(rect, view, { x: 100, y: 100 }, 14)).toBe("nw");
    expect(cropHandleAt(rect, view, { x: 200, y: 100 }, 14)).toBe("n");
    expect(cropHandleAt(rect, view, { x: 300, y: 150 }, 14)).toBe("e");
    expect(cropHandleAt(rect, view, { x: 200, y: 150 }, 14)).toBe("body");
    expect(cropHandleAt(rect, view, { x: 10, y: 10 }, 14)).toBe("new");
  });
});

describe("dragCrop", () => {
  const rect = { x: 100, y: 100, width: 200, height: 100 };
  const drag = (
    handle: Parameters<typeof dragCrop>[1],
    dx: number,
    dy: number,
    ratio: number | null = null,
  ) => dragCrop(rect, handle, { x: 0, y: 0 }, { x: dx, y: dy }, 1000, 800, ratio);

  it("moves one edge and stays whole", () => {
    expect(drag("e", 37, 0)).toEqual({ x: 100, y: 100, width: 237, height: 100 });
    expect(drag("n", 0, -30)).toEqual({ x: 100, y: 70, width: 200, height: 130 });
  });

  it("will not go smaller than allowed or off the painting", () => {
    expect(drag("e", -500, 0).width).toBe(MINIMUM_CROP);
    expect(drag("w", -500, 0).x).toBe(0);
    expect(drag("se", 5000, 5000)).toEqual({ x: 100, y: 100, width: 900, height: 700 });
  });

  it("moves the whole frame without changing its size, stopping at the edge", () => {
    expect(drag("body", 30, 40)).toEqual({ x: 130, y: 140, width: 200, height: 100 });
    expect(drag("body", 2000, 0).x).toBe(800);
  });

  it("keeps a chosen shape while dragging a corner", () => {
    const next = drag("se", 80, 300, 1);
    expect(next.width).toBe(next.height);
    expect(next.x).toBe(100);
  });

  it("starts a new frame from a drag outside", () => {
    const next = dragCrop(rect, "new", { x: 500, y: 500 }, { x: 400, y: 300 }, 1000, 800, null);
    expect(next).toEqual({ x: 400, y: 300, width: 100, height: 200 });
  });
});

describe("ratios", () => {
  it("maps names to values", () => {
    expect(ratioValue("free", 800, 600)).toBeNull();
    expect(ratioValue("square", 800, 600)).toBe(1);
    expect(ratioValue("original", 800, 600)).toBeCloseTo(800 / 600);
  });

  it("reshapes a crop around its middle", () => {
    const fitted = fitCropToRatio({ x: 100, y: 100, width: 400, height: 200 }, 1, 1000, 1000);
    expect(fitted).toEqual({ x: 200, y: 100, width: 200, height: 200 });
  });
});
