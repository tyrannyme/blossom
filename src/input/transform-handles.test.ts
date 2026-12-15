import { describe, expect, it } from "vitest";

import {
  boxFromFrame,
  boxMatrix,
  dragBox,
  handleAt,
  handleCursor,
  screenHandles,
  type TransformBox,
} from "./transform-handles";
import { documentToScreen, type View } from "./view";

const FRAME = { x: 100, y: 200, width: 100, height: 50 };
const VIEW: View = { x: 0, y: 0, zoom: 1, rotation: 0 };
const box = boxFromFrame(FRAME);
const RADIUS = 14;

function apply(target: TransformBox, x: number, y: number) {
  const { a, b, c, d, e, f } = boxMatrix(target);
  return { x: a * x + c * y + e, y: b * x + d * y + f };
}

function expectPoint(actual: { x: number; y: number }, x: number, y: number) {
  expect(actual.x).toBeCloseTo(x, 6);
  expect(actual.y).toBeCloseTo(y, 6);
}

describe("boxMatrix", () => {
  it("starts as nothing at all", () => {
    expectPoint(apply(box, 100, 200), 100, 200);
    expectPoint(apply(box, 200, 250), 200, 250);
  });

  it("flips about the center and lands on whole pixels", () => {
    const flipped = { ...box, scaleX: -1 };
    expectPoint(apply(flipped, 100, 200), 200, 200);
    expectPoint(apply(flipped, 200, 200), 100, 200);
  });
});

describe("handleAt", () => {
  const at = (x: number, y: number, target = box, view = VIEW, radius = RADIUS) =>
    handleAt(target, view, { x, y }, radius);

  it("finds corners, edges, the inside, and the rotate handle", () => {
    expect(at(100, 200)).toBe("nw");
    expect(at(200, 250)).toBe("se");
    expect(at(150, 200)).toBe("n");
    expect(at(120, 250)).toBe("s");
    expect(at(150, 225)).toBe("body");
    expect(at(150, 168)).toBe("rotate");
  });

  it("finds nothing outside", () => {
    expect(at(300, 400)).toBeNull();
  });

  it("works however the view and the frame are turned", () => {
    const view: View = { x: 40, y: -30, zoom: 2, rotation: 0.7 };
    const turned = { ...box, rotation: 1.1, scaleX: 1.5 };
    for (const [name, point] of Object.entries(screenHandles(turned, view).resize)) {
      expect(handleAt(turned, view, point, RADIUS)).toBe(name);
    }
    const center = documentToScreen(view, { x: turned.x, y: turned.y });
    expect(handleAt(turned, view, center, RADIUS)).toBe("body");
    expect(handleAt(turned, view, screenHandles(turned, view).rotate, RADIUS)).toBe("rotate");
  });

  it("keeps a tiny frame movable from inside", () => {
    const tiny = boxFromFrame({ x: 100, y: 100, width: 20, height: 20 });
    expect(at(110, 110, tiny)).toBe("body");
    expect(at(95, 95, tiny)).toBe("nw");
  });

  it("gives a larger target when asked, as for a finger", () => {
    expect(at(80, 180, box, VIEW, RADIUS)).toBeNull();
    expect(at(84, 184, box, VIEW, 24)).toBe("nw");
  });
});

describe("handleCursor", () => {
  it("follows the frame around", () => {
    expect(handleCursor(box, VIEW, "e")).toBe("ew-resize");
    expect(handleCursor(box, VIEW, "n")).toBe("ns-resize");
    expect(handleCursor(box, VIEW, "se")).toBe(handleCursor(box, VIEW, "nw"));
    expect(handleCursor(box, VIEW, "ne")).toBe(handleCursor(box, VIEW, "sw"));
    expect(handleCursor(box, VIEW, "se")).not.toBe(handleCursor(box, VIEW, "ne"));
    expect(handleCursor({ ...box, rotation: Math.PI / 2 }, VIEW, "e")).toBe("ns-resize");
    expect(handleCursor(box, VIEW, "body")).toBe("move");
    expect(handleCursor(box, VIEW, null)).toBe("default");
  });
});

describe("dragBox", () => {
  const free = { shift: false };

  it("moves", () => {
    const moved = dragBox(box, "body", { x: 150, y: 225 }, { x: 160, y: 215 }, free);
    expectPoint(moved, 160, 215);
    expect(moved.scaleX).toBe(1);
  });

  it("keeps proportions from a corner, pinning the opposite one", () => {
    const large = dragBox(box, "se", { x: 200, y: 250 }, { x: 300, y: 300 }, free);
    expect(large.scaleX).toBeCloseTo(large.scaleY, 6);
    expect(large.scaleX).toBeGreaterThan(1.5);
    expectPoint(apply(large, 100, 200), 100, 200);
  });

  it("lets Shift resize a corner freely", () => {
    const free2 = dragBox(box, "se", { x: 200, y: 250 }, { x: 300, y: 250 }, { shift: true });
    expect(free2.scaleX).toBeCloseTo(2, 6);
    expect(free2.scaleY).toBeCloseTo(1, 6);
    expectPoint(apply(free2, 100, 200), 100, 200);
  });

  it("resizes an edge along one axis, pinning the opposite edge", () => {
    const wider = dragBox(box, "w", { x: 100, y: 225 }, { x: 50, y: 225 }, free);
    expect(wider.scaleX).toBeCloseTo(1.5, 6);
    expect(wider.scaleY).toBe(1);
    expectPoint(apply(wider, 200, 225), 200, 225);
    expectPoint(apply(wider, 100, 225), 50, 225);
  });

  it("resizes along the frame's own axes when it is turned", () => {
    const turned = { ...box, rotation: Math.PI / 2 };
    const anchor = apply(turned, 100, 225);
    // Turned a quarter, the frame's right edge points down the screen.
    const grabbed = apply(turned, 200, 225);
    const longer = dragBox(turned, "e", grabbed, { x: grabbed.x, y: grabbed.y + 100 }, free);
    expect(longer.scaleX).toBeCloseTo(2, 6);
    expectPoint(apply(longer, 100, 225), anchor.x, anchor.y);
  });

  it("does not jump when the press misses the handle's center", () => {
    const same = dragBox(box, "se", { x: 195, y: 245 }, { x: 195, y: 245 }, free);
    expect(same.scaleX).toBeCloseTo(1, 6);
    expectPoint(same, box.x, box.y);
  });

  it("never collapses or passes through the anchor", () => {
    const small = dragBox(box, "e", { x: 200, y: 225 }, { x: -500, y: 225 }, free);
    expect(small.scaleX * FRAME.width).toBeCloseTo(1, 6);
    const corner = dragBox(box, "se", { x: 200, y: 250 }, { x: -500, y: -500 }, free);
    expect(corner.scaleX * FRAME.width).toBeGreaterThanOrEqual(1);
    expect(corner.scaleY * FRAME.height).toBeGreaterThanOrEqual(1 - 1e-9);
  });

  it("stays flipped while resizing", () => {
    const flipped = { ...box, scaleX: -1 };
    const start = apply(flipped, 200, 225);
    // Flipped, the frame's right edge is now at the screen's left.
    expectPoint(start, 100, 225);
    const wider = dragBox(flipped, "e", start, { x: 50, y: 225 }, free);
    expect(wider.scaleX).toBeCloseTo(-1.5, 6);
    expectPoint(apply(wider, 100, 225), 200, 225);
  });

  it("rotates about the center, and snaps with Shift", () => {
    const turned = dragBox(box, "rotate", { x: 150, y: 100 }, { x: 275, y: 225 }, free);
    expect(turned.rotation).toBeCloseTo(Math.PI / 2, 6);
    expectPoint(turned, box.x, box.y);
    const snapped = dragBox(box, "rotate", { x: 150, y: 100 }, { x: 185, y: 110 }, { shift: true });
    const steps = snapped.rotation / (Math.PI / 12);
    expect(steps).toBeCloseTo(Math.round(steps), 6);
  });
});
