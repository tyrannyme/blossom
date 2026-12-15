import { describe, expect, it } from "vitest";

import { BRUSH_LIBRARY } from "../engine/brush";
import { readCollection, readPreferences, resolveBrush, uniqueBrushName } from "./brushes";
import {
  drawStroke,
  fitStroke,
  pressureHistogram,
  PREVIEW_HEIGHT,
  PREVIEW_WIDTH,
  sampleStroke,
} from "./brush-preview";

const profile = BRUSH_LIBRARY[0]?.profile;

describe("the personal collection", () => {
  it("survives whatever has been left in storage", () => {
    expect(readCollection(null)).toEqual([]);
    expect(readCollection("not json")).toEqual([]);
    expect(readCollection('{"a":1}')).toEqual([]);
    const kept = readCollection(
      JSON.stringify([
        { id: "my-1", name: "Mine", profile },
        { id: "ink", name: "Spoof", profile },
        { id: "my-1", name: "Twice", profile },
        { id: "my-2", name: "No settings" },
        "nonsense",
      ]),
    );
    expect(kept.map(({ id }) => id)).toEqual(["my-1"]);
  });

  it("falls back to ink for a brush that has been deleted", () => {
    expect(resolveBrush([], "my-gone").name).toBe("Ink");
  });

  it("gives a copy a name of its own", () => {
    const custom = [{ id: "a", name: "Ink copy", profile: profile as never }];
    expect(uniqueBrushName("Ink copy", custom)).toBe("Ink copy 2");
    expect(uniqueBrushName("Ink", [])).toBe("Ink 2");
    expect(uniqueBrushName("Fresh", custom)).toBe("Fresh");
  });

  it("remembers a size for each tool and rejects nonsense", () => {
    const fallback = {
      brush: "ink",
      eraserBrush: "ink",
      sizes: { paint: 24, erase: 24, smudge: 24 },
    };
    expect(readPreferences(null, fallback)).toEqual(fallback);
    expect(
      readPreferences(
        JSON.stringify({ brush: "soft", sizes: { paint: 80, erase: -5, smudge: "a" } }),
        fallback,
      ),
    ).toEqual({ brush: "soft", eraserBrush: "ink", sizes: { paint: 80, erase: 1, smudge: 24 } });
  });
});

describe("the editor's preview", () => {
  it("fits any stroke inside the preview", () => {
    const long = Array.from({ length: 3000 }, (_, index) => ({
      x: 100 + index,
      y: 900 + Math.sin(index / 50) * 400,
      pressure: 1,
    }));
    const fitted = fitStroke(long, 40);
    for (const { x, y } of fitted.samples) {
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x).toBeLessThanOrEqual(PREVIEW_WIDTH);
      expect(y).toBeGreaterThanOrEqual(0);
      expect(y).toBeLessThanOrEqual(PREVIEW_HEIGHT);
    }
    expect(fitted.samples.length).toBeLessThan(1300);
  });

  it("paints the stroke with the settings given", () => {
    const fitted = fitStroke(sampleStroke(), 32);
    const pixels = drawStroke(fitted, profile as never, [0, 0, 0], 1);
    expect(pixels.some((value, index) => index % 4 === 3 && value > 0)).toBe(true);
  });

  it("shows where pressure actually went", () => {
    const bins = pressureHistogram([
      { x: 0, y: 0, pressure: 0.9 },
      { x: 0, y: 0, pressure: 0.95 },
    ]);
    expect(Math.max(...bins)).toBe(1);
    expect(bins[0]).toBe(0);
  });
});
