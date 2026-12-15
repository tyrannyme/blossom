import { describe, expect, it } from "vitest";

import { Painting } from "./painting";
import { buildThumbnail } from "./thumbnail";

describe("buildThumbnail", () => {
  function paintedLayer() {
    const painting = new Painting(1024, 512);
    painting.beginStroke({
      tool: "paint",
      brush: "ink",
      color: [200, 40, 20],
      size: 200,
      opacity: 1,
    });
    painting.addSamples([
      { x: 100, y: 100, pressure: 1 },
      { x: 300, y: 100, pressure: 1 },
    ]);
    painting.endStroke();
    return painting.layers[0]?.tiles as NonNullable<(typeof painting.layers)[0]>["tiles"];
  }

  it("keeps the document's shape inside the box", () => {
    const { width, height } = buildThumbnail(new Map(), 1024, 512, 96);
    expect([width, height]).toEqual([96, 48]);
  });

  it("is transparent where nothing is painted", () => {
    const { pixels } = buildThumbnail(paintedLayer(), 1024, 512, 96);
    expect(pixels[(40 * 96 + 90) * 4 + 3]).toBe(0);
  });

  it("shows paint in its true color, not darkened by premultiplication", () => {
    const { pixels } = buildThumbnail(paintedLayer(), 1024, 512, 96);
    const at = (9 * 96 + 18) * 4;
    expect(pixels[at + 3]).toBe(255);
    expect(Math.abs((pixels[at] as number) - 200)).toBeLessThan(3);
    expect(Math.abs((pixels[at + 1] as number) - 40)).toBeLessThan(3);
  });
});
