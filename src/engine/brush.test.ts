import { describe, expect, it } from "vitest";

import { BRUSH_LIBRARY, Stroke, builtInBrush, type BrushId, type Sample } from "./brush";
import { TILE_SIZE, tileKey } from "./tiles";

const SIDE = 240;

function draw(brush: BrushId, samples: readonly Sample[], size = 40) {
  const stroke = new Stroke(
    {
      tool: "paint",
      brush,
      color: [0, 0, 0],
      size,
      opacity: 1,
      profile: builtInBrush(brush)?.profile,
    },
    SIDE,
    SIDE,
  );
  stroke.add(samples);
  stroke.finish();
  return stroke.mask.get(tileKey(0, 0)) ?? new Uint16Array(TILE_SIZE * TILE_SIZE);
}

function extent(mask: Uint16Array) {
  let left = SIDE;
  let right = -1;
  let top = SIDE;
  let bottom = -1;
  let total = 0;
  for (let y = 0; y < SIDE; y += 1) {
    for (let x = 0; x < SIDE; x += 1) {
      const value = mask[y * TILE_SIZE + x] as number;
      if (value === 0) continue;
      total += value;
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
    }
  }
  return { width: right - left + 1, height: bottom - top + 1, total };
}

const line = (extra: Partial<Sample> = {}): Sample[] => [
  { x: 60, y: 120, pressure: 1, ...extra },
  { x: 180, y: 120, pressure: 1, ...extra },
];
const dot = (extra: Partial<Sample> = {}): Sample[] => [{ x: 120, y: 120, pressure: 1, ...extra }];

describe("the brush library", () => {
  it("draws something with every brush, within the document", () => {
    for (const { id } of BRUSH_LIBRARY) {
      const { total } = extent(draw(id, line()));
      expect(total, id).toBeGreaterThan(0);
    }
  });

  it("draws an upright pen exactly like no tilt at all", () => {
    for (const { id } of BRUSH_LIBRARY) {
      expect(draw(id, line({ tilt: 0.2, azimuth: 1 })), id).toEqual(draw(id, line()));
    }
  });

  it("widens and lightens a pencil laid on its side", () => {
    const upright = extent(draw("pencil", line()));
    const leaning = extent(draw("pencil", line({ tilt: 0.9, azimuth: 0 })));
    expect(leaning.height).toBeLessThan(upright.height * 3);
    const side = extent(draw("pencil", line({ tilt: 0.9, azimuth: Math.PI / 2 })));
    expect(side.height).toBeGreaterThan(upright.height * 2);
    const uprightMask = draw("pencil", dot());
    const sideMask = draw("pencil", dot({ tilt: 0.9, azimuth: 0 }));
    expect(Math.max(...sideMask)).toBeLessThan(Math.max(...uprightMask));
  });

  it("never widens ink, whatever the pen does", () => {
    expect(extent(draw("ink", dot({ tilt: 1, azimuth: 0 }))).width).toBe(
      extent(draw("ink", dot())).width,
    );
  });

  it("gives a flat tip a long side and a short side", () => {
    const { width, height } = extent(draw("calligraphy", dot({ tilt: 1, azimuth: 0 })));
    expect(width).toBeGreaterThan(height * 3);
    const turned = extent(draw("calligraphy", dot({ tilt: 1, azimuth: Math.PI / 2 })));
    expect(turned.height).toBeGreaterThan(turned.width * 3);
  });

  it("gives a nib thick and thin strokes by direction", () => {
    const across = extent(
      draw("calligraphy", [
        { x: 80, y: 160, pressure: 1 },
        { x: 160, y: 80, pressure: 1 },
      ]),
    );
    const along = extent(
      draw("calligraphy", [
        { x: 80, y: 80, pressure: 1 },
        { x: 160, y: 160, pressure: 1 },
      ]),
    );
    expect(along.total).toBeGreaterThan(across.total * 2);
  });

  it("scatters a spray within its radius, the same way every time", () => {
    const first = draw("spray", dot());
    expect(first).toEqual(draw("spray", dot()));
    const { width, height } = extent(first);
    expect(width).toBeLessThanOrEqual(40);
    expect(height).toBeLessThanOrEqual(40);
    let empty = 0;
    for (let y = 105; y < 135; y += 1) {
      for (let x = 105; x < 135; x += 1) {
        if (first[y * TILE_SIZE + x] === 0) empty += 1;
      }
    }
    expect(empty).toBeGreaterThan(100);
  });

  it("keeps a wash at one flat strength where it crosses itself", () => {
    const once = draw("wash", line());
    const twice = draw("wash", [
      ...line(),
      { x: 60, y: 120, pressure: 1 },
      { x: 180, y: 120, pressure: 1 },
    ]);
    expect(twice[120 * TILE_SIZE + 120]).toBe(once[120 * TILE_SIZE + 120]);
  });

  it("builds a chalk stroke up where it crosses itself", () => {
    const once = draw("grain", line());
    const twice = draw("grain", [
      ...line(),
      { x: 60, y: 120, pressure: 1 },
      { x: 180, y: 120, pressure: 1 },
    ]);
    const sum = (mask: Uint16Array) => mask.reduce((total, value) => total + value, 0);
    expect(sum(twice)).toBeGreaterThan(sum(once));
  });
});
