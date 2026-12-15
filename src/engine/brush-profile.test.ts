import { describe, expect, it } from "vitest";

import { BRUSH_LIBRARY, Stroke, coverageAt, normalizeProfile, type Sample } from "./brush";
import {
  BRUSH_LIMITS,
  curveTable,
  curveValue,
  CURVE_STEPS,
  dabLimit,
  decodeBrushFile,
  encodeBrushFile,
  normalizeCurve,
  sameProfile,
  type BrushProfile,
} from "./brush-profile";
import {
  decodeChunk,
  emptyPainting,
  encodeChunk,
  packStroke,
  quantizeSamples,
  replayEdit,
  type LoggedEdit,
} from "./edit-log";
import { WHITE_PAPER } from "./painting";
import { TILE_SIZE, tileKey } from "./tiles";

const SIDE = 240;
const base = BRUSH_LIBRARY[0]?.profile as BrushProfile;

const dot = (pressure = 1): Sample[] => [{ x: 120, y: 120, pressure }];
const line = (pressure = 1): Sample[] => [
  { x: 40, y: 120, pressure },
  { x: 200, y: 120, pressure },
];

function draw(profile: BrushProfile, samples: readonly Sample[], size = 40) {
  const stroke = new Stroke(
    { tool: "paint", brush: "test", color: [0, 0, 0], size, opacity: 1, profile },
    SIDE,
    SIDE,
  );
  stroke.add(samples);
  stroke.finish();
  return { stroke, mask: stroke.mask.get(tileKey(0, 0)) ?? new Uint16Array(TILE_SIZE * TILE_SIZE) };
}

const at = (mask: Uint16Array, x: number, y: number) => mask[y * TILE_SIZE + x] as number;

function extent(mask: Uint16Array) {
  let left = SIDE;
  let right = -1;
  let top = SIDE;
  let bottom = -1;
  for (let y = 0; y < SIDE; y += 1) {
    for (let x = 0; x < SIDE; x += 1) {
      if (at(mask, x, y) === 0) continue;
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
    }
  }
  return { width: right - left + 1, height: bottom - top + 1 };
}

describe("the shipped brushes", () => {
  it("are all different from one another", () => {
    const stroke = (profile: BrushProfile) => {
      const { stroke: painted, mask } = draw(
        profile,
        [
          { x: 30, y: 160, pressure: 0.2 },
          { x: 120, y: 60, pressure: 1 },
          { x: 210, y: 160, pressure: 0.4 },
        ],
        36,
      );
      return Array.from(mask, (value) => coverageAt(painted, value) / 65535);
    };
    const shapes = BRUSH_LIBRARY.map(({ profile }) => stroke(profile));
    const mean = (values: readonly number[]) => values.reduce((sum, value) => sum + value, 0);
    for (let first = 0; first < shapes.length; first += 1) {
      for (let second = first + 1; second < shapes.length; second += 1) {
        const a = shapes[first] as number[];
        const b = shapes[second] as number[];
        // How much of the two strokes' combined paint does not overlap, whatever their strength.
        const difference = a.reduce(
          (sum, value, index) => sum + Math.abs(value - (b[index] as number)),
          0,
        );
        const ratio = difference / Math.max(mean(a), mean(b));
        expect(
          ratio,
          `${BRUSH_LIBRARY[first]?.id} and ${BRUSH_LIBRARY[second]?.id}`,
        ).toBeGreaterThan(0.3);
      }
    }
  });

  it("are already within their own limits", () => {
    for (const { id, profile } of BRUSH_LIBRARY) {
      expect(sameProfile(normalizeProfile(profile), profile), id).toBe(true);
    }
  });
});

describe("what a brush can do", () => {
  it("cuts a square tip with corners a round one lacks", () => {
    const square = draw({ ...base, tip: "square", minimumSize: 1, curve: null }, dot()).mask;
    const round = draw({ ...base, minimumSize: 1, curve: null }, dot()).mask;
    expect(at(square, 120 + 17, 120 + 17)).toBeGreaterThan(0);
    expect(at(round, 120 + 17, 120 + 17)).toBe(0);
  });

  it("fades from the edge in by how hard the tip is", () => {
    const soft = draw({ ...base, hardness: 0, minimumSize: 1, curve: null }, dot()).mask;
    const hard = draw({ ...base, hardness: 1, minimumSize: 1, curve: null }, dot()).mask;
    expect(at(hard, 120, 104)).toBeGreaterThan(at(soft, 120, 104) * 2);
  });

  it("reads the pressure curve for size and strength", () => {
    const profile = { ...base, minimumSize: 0, flow: [0, 1], curve: null } as BrushProfile;
    const firm = {
      ...profile,
      curve: normalizeCurve([
        [0, 0],
        [0.5, 0.9],
        [1, 1],
      ]),
    };
    expect(extent(draw(firm, dot(0.5)).mask).width).toBeGreaterThan(
      extent(draw(profile, dot(0.5)).mask).width * 1.3,
    );
    expect(Math.max(...draw(firm, dot(0.5)).mask)).toBeGreaterThan(
      Math.max(...draw(profile, dot(0.5)).mask),
    );
  });

  it("gathers a wash at its edge, darker than its body", () => {
    const { profile } = BRUSH_LIBRARY.find(
      ({ id }) => id === "wash",
    ) as (typeof BRUSH_LIBRARY)[number];
    const { stroke, mask } = draw(profile, line(), 60);
    const across: number[] = [];
    for (let y = 90; y < 150; y += 1) across.push(coverageAt(stroke, at(mask, 120, y)));
    const body = across[30] as number;
    expect(Math.max(...across)).toBeGreaterThan(body * 1.1);
  });

  it("leaves a dry brush streaked along the stroke, and solid where a press fills it in", () => {
    const { profile } = BRUSH_LIBRARY.find(
      ({ id }) => id === "bristle",
    ) as (typeof BRUSH_LIBRARY)[number];
    const lengthwise = (mask: Uint16Array) => {
      let variation = 0;
      for (let y = 110; y < 130; y += 1) {
        variation += Math.abs(at(mask, 100, y) - at(mask, 140, y));
      }
      return variation;
    };
    const across = (mask: Uint16Array) => {
      let variation = 0;
      for (let y = 110; y < 130; y += 1)
        variation += Math.abs(at(mask, 120, y) - at(mask, 120, y + 1));
      return variation;
    };
    const { mask } = draw(profile, line(), 40);
    expect(across(mask)).toBeGreaterThan(lengthwise(mask));
  });

  it("still lays down a tap of a tip that follows the stroke", () => {
    const { profile } = BRUSH_LIBRARY.find(
      ({ id }) => id === "bristle",
    ) as (typeof BRUSH_LIBRARY)[number];
    expect(Math.max(...draw(profile, dot()).mask)).toBeGreaterThan(0);
  });

  it("repeats random marks exactly", () => {
    const profile = {
      ...base,
      scatter: 1.5,
      dabs: 6,
      dabScale: 0.3,
      flowJitter: 0.6,
      sizeJitter: 0.4,
    };
    expect(draw(profile, line()).mask).toEqual(draw(profile, line()).mask);
  });
});

describe("a pressure curve", () => {
  it("is smooth and never overshoots its points", () => {
    const table = curveTable([
      [0, 0],
      [0.3, 0.8],
      [0.6, 0.82],
      [1, 1],
    ]);
    for (let step = 1; step <= CURVE_STEPS; step += 1) {
      expect(table[step] as number).toBeGreaterThanOrEqual((table[step - 1] as number) - 1e-6);
    }
    expect(curveValue(table, 0)).toBe(0);
    expect(curveValue(table, 1)).toBe(1);
    expect(table[Math.round(0.3 * CURVE_STEPS)]).toBeCloseTo(0.8, 2);
  });

  it("collapses the straight line, pins its ends, and limits its points", () => {
    expect(
      normalizeCurve([
        [0, 0],
        [1, 1],
      ]),
    ).toBeNull();
    const pinned = normalizeCurve([
      [0.2, 0.3],
      [0.9, 0.7],
    ]);
    expect(pinned).toEqual([
      [0, 0.3],
      [1, 0.7],
    ]);
    const many = Array.from({ length: 30 }, (_, index) => [index / 29, index / 29]);
    expect(normalizeCurve(many)?.length).toBeLessThanOrEqual(8);
    expect(normalizeCurve("nonsense")).toBeNull();
  });
});

describe("settings from anywhere", () => {
  it("are held to their limits", () => {
    const hostile = {
      tip: "explode",
      roundness: -5,
      spacing: 0,
      hardness: Number.NaN,
      dabs: 1e9,
      dabScale: 1,
      flow: ["a", 9],
      scatter: 9999,
      curve: { points: 3 },
      texture: "../../etc/passwd",
    };
    const safe = normalizeProfile(hostile);
    expect(safe.tip).toBe("round");
    expect(safe.roundness).toBe(BRUSH_LIMITS.roundness[0]);
    expect(safe.spacing).toBe(BRUSH_LIMITS.spacing[0]);
    expect(safe.hardness).toBe(1);
    expect(safe.dabs).toBeLessThanOrEqual(dabLimit(1));
    expect(safe.flow).toEqual([1, 1]);
    expect(safe.scatter).toBe(BRUSH_LIMITS.scatter[1]);
    expect(safe.curve).toBeNull();
    expect(safe.texture).toBe("none");
  });

  it("are unchanged by being held to their limits twice", () => {
    for (const { profile } of BRUSH_LIBRARY) {
      expect(normalizeProfile(normalizeProfile(profile))).toEqual(profile);
    }
  });

  it("can be shared as a small file", () => {
    const { profile } = BRUSH_LIBRARY[3] as (typeof BRUSH_LIBRARY)[number];
    const text = encodeBrushFile("My marker", profile);
    expect(text.length).toBeLessThan(1000);
    const decoded = decodeBrushFile(text);
    expect(decoded?.name).toBe("My marker");
    expect(sameProfile(decoded?.profile as BrushProfile, profile)).toBe(true);
  });

  it("are refused when they are not a brush, or from a newer Blossom", () => {
    expect(decodeBrushFile("{")).toBeNull();
    expect(decodeBrushFile("{}")).toBeNull();
    expect(decodeBrushFile('{"format":"something-else","version":1,"profile":{}}')).toBeNull();
    expect(decodeBrushFile('{"format":"blossom-brush","version":99,"profile":{}}')).toBeNull();
  });
});

describe("a logged stroke", () => {
  const settings = (profile: BrushProfile) => ({
    tool: "paint" as const,
    brush: "my-brush",
    color: [10, 20, 30] as const,
    size: 40,
    opacity: 0.9,
    profile,
  });
  const logged = (edit: object): LoggedEdit[] => [
    {
      type: "stroke",
      samples: packStroke([line(0.7)]),
      sampleCount: 2,
      ...edit,
    } as LoggedEdit,
  ];
  const hash = (tiles: Map<number, Uint8ClampedArray>) => {
    let value = 0x811c9dc5;
    for (const tile of tiles.values()) {
      for (const byte of tile) value = Math.imul(value ^ byte, 0x01000193);
    }
    return value >>> 0;
  };

  it("carries its settings, so it repaints the same after the brush is gone", () => {
    const { profile } = BRUSH_LIBRARY[1] as (typeof BRUSH_LIBRARY)[number];
    const [restored] = decodeChunk(encodeChunk(logged({ settings: settings(profile) })));
    const direct = emptyPainting(SIDE, SIDE, WHITE_PAPER);
    direct.beginStroke(settings(profile));
    direct.addSamples(quantizeSamples(line(0.7)));
    direct.endStroke();

    const painting = emptyPainting(SIDE, SIDE, WHITE_PAPER);
    replayEdit(painting, restored as LoggedEdit, null);
    expect(hash(painting.layers[0]?.tiles as never)).toBe(hash(direct.layers[0]?.tiles as never));
  });

  it("from before brushes could be edited repaints the old brush, not today's", () => {
    const old = logged({
      settings: { tool: "paint", brush: "wash", color: [10, 20, 30], size: 40, opacity: 1 },
    })[0] as LoggedEdit;
    const today = logged({
      settings: {
        tool: "paint",
        brush: "wash",
        color: [10, 20, 30],
        size: 40,
        opacity: 1,
        profile: BRUSH_LIBRARY.find(({ id }) => id === "wash")?.profile,
      },
    })[0] as LoggedEdit;
    const paint = (edit: LoggedEdit) => {
      const painting = emptyPainting(SIDE, SIDE, WHITE_PAPER);
      replayEdit(painting, edit, null);
      return hash(painting.layers[0]?.tiles as never);
    };
    expect(paint(old)).not.toBe(paint(today));
  });

  it("costs next to nothing to log, even with its settings in every stroke", () => {
    const { profile } = BRUSH_LIBRARY[0] as (typeof BRUSH_LIBRARY)[number];
    const bare = encodeChunk(
      Array.from(
        { length: 250 },
        () =>
          logged({
            settings: { tool: "paint", brush: "ink", color: [0, 0, 0], size: 4, opacity: 1 },
          })[0] as LoggedEdit,
      ),
    );
    const withSettings = encodeChunk(
      Array.from({ length: 250 }, () => logged({ settings: settings(profile) })[0] as LoggedEdit),
    );
    expect(withSettings.length - bare.length).toBeLessThan(1500);
  });
});
