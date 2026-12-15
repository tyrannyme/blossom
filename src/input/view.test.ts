import { describe, expect, it } from "vitest";

import { clipMatrix, documentToScreen, fitView, screenToDocument, transformAbout } from "./view";

const VIEWS = [
  { x: 0, y: 0, zoom: 1, rotation: 0 },
  { x: 40, y: -300, zoom: 2.5, rotation: 0.7 },
  { x: 900, y: 120, zoom: 0.31, rotation: -2.2 },
  { x: -50, y: 20, zoom: 8, rotation: Math.PI },
];

describe("view", () => {
  it("maps a pen position back to the same document point under every transform", () => {
    for (const view of VIEWS) {
      const point = { x: 123.5, y: 987.25 };
      const screen = documentToScreen(view, point);
      const back = screenToDocument(view, screen);
      expect(back.x).toBeCloseTo(point.x, 6);
      expect(back.y).toBeCloseTo(point.y, 6);
    }
  });

  it("agrees with the matrix the GPU draws with", () => {
    for (const view of VIEWS) {
      const point = { x: 311, y: 77 };
      const screen = documentToScreen(view, point);
      const m = clipMatrix(view, 1600, 900);
      const clipX = (m[0] as number) * point.x + (m[3] as number) * point.y + (m[6] as number);
      const clipY = (m[1] as number) * point.x + (m[4] as number) * point.y + (m[7] as number);
      expect(((clipX + 1) / 2) * 1600).toBeCloseTo(screen.x, 3);
      expect(((1 - clipY) / 2) * 900).toBeCloseTo(screen.y, 3);
    }
  });

  it("keeps the anchor fixed while zooming and rotating", () => {
    for (const view of VIEWS) {
      const anchor = { x: 500, y: 400 };
      const held = screenToDocument(view, anchor);
      const next = transformAbout(view, anchor, 1.7, 0.4);
      const landed = documentToScreen(next, held);
      expect(landed.x).toBeCloseTo(anchor.x, 4);
      expect(landed.y).toBeCloseTo(anchor.y, 4);
    }
  });

  it("fits and centers the document", () => {
    const view = fitView(2048, 2048, 1000, 800);
    const center = documentToScreen(view, { x: 1024, y: 1024 });
    expect(center.x).toBeCloseTo(500);
    expect(center.y).toBeCloseTo(400);
    expect(view.zoom * 2048).toBeLessThan(800);
  });

  it("round-trips a mirrored view, and shows it flipped", () => {
    const view = { x: 900, y: 40, zoom: 0.7, rotation: 0.3, mirrored: true };
    const point = { x: 120, y: 340 };
    const back = screenToDocument(view, documentToScreen(view, point));
    expect(back.x).toBeCloseTo(point.x, 8);
    expect(back.y).toBeCloseTo(point.y, 8);
    const flat = { x: 900, y: 0, zoom: 1, rotation: 0, mirrored: true };
    expect(documentToScreen(flat, { x: 100, y: 0 }).x).toBe(800);
  });
});
