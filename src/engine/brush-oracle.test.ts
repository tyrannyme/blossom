import { describe, expect, it } from "vitest";

import { BLEND_MODES, blendColor, blendRun } from "./blend";
import { BRUSH_LIBRARY, Stroke, type Sample, type StrokeSettings } from "./brush";
import { OracleStroke } from "./brush-oracle";
import { normalizeProfile, type BrushProfile } from "./brush-profile";
import { applyEdit, type Edit } from "./edit-log";
import { maskValue } from "./mask";
import { Painting } from "./painting";
import { coverageAt, type Selection } from "./selection";
import { TILE_BYTES, TILE_SIZE } from "./tiles";

/** The same numbers every run, so a failure can be found again. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

const SIDE = 700;

/** Comparing millions of bytes through `expect` takes minutes, so this stops at the first that differs. */
function same(actual: ArrayLike<number>, expected: ArrayLike<number>, what: string): void {
  if (actual.length !== expected.length) throw new Error(`${what}: lengths differ.`);
  for (let index = 0; index < expected.length; index += 1) {
    if (actual[index] !== expected[index]) {
      throw new Error(
        `${what}: byte ${index} is ${actual[index]}, and should be ${expected[index]}.`,
      );
    }
  }
}

function randomProfile(next: () => number): BrushProfile {
  const pick = <Value>(values: readonly Value[]) =>
    values[Math.floor(next() * values.length)] as Value;
  const low = next() * 0.6;
  return normalizeProfile({
    tip: pick(["round", "round", "square"]),
    roundness: pick([1, 1, 0.05 + next() * 0.95]),
    angle: (next() - 0.5) * Math.PI * 2,
    hardness: pick([0, 1, 1, next()]),
    follow: pick(["none", "pen", "stroke"]),
    spacing: 0.03 + next() * 0.4,
    flow: [low, low + next() * (1 - low)],
    accumulate: next() < 0.5,
    wetEdge: pick([0, 0, next()]),
    minimumSize: next(),
    curve: pick([
      null,
      [
        [0, 0],
        [0.5, next()],
        [1, 1],
      ],
    ]),
    tiltWidth: pick([0, next() * 3]),
    tiltFlow: pick([0, next()]),
    tiltFlatten: pick([0, next()]),
    scatter: pick([0, 0, next() * 2]),
    dabs: pick([1, 1, 1 + Math.floor(next() * 6)]),
    dabScale: pick([1, 0.1 + next() * 0.9]),
    sizeJitter: pick([0, next()]),
    flowJitter: pick([0, next()]),
    texture: pick(["none", "none", "fine", "paper", "rough", "canvas"]),
    textureStrength: pick([1, next()]),
    pressFill: pick([0, next()]),
    bristle: pick([0, 0, next()]),
  });
}

/** A path that wanders off every edge of the sheet and doubles back on itself. */
function randomSamples(next: () => number, count: number): Sample[] {
  const tilted = next() < 0.5;
  const samples: Sample[] = [];
  let x = next() * SIDE;
  let y = next() * SIDE;
  for (let index = 0; index < count; index += 1) {
    x += (next() - 0.45) * 90;
    y += (next() - 0.5) * 90;
    if (next() < 0.1) x = next() * (SIDE + 200) - 100;
    samples.push({
      x,
      y,
      pressure: next() < 0.1 ? 1 : next(),
      ...(tilted ? { tilt: next(), azimuth: next() * 6 } : {}),
    });
  }
  return samples;
}

function sameMasks(actual: Stroke, expected: OracleStroke): void {
  // The oracle makes a tile wherever a mark's square reaches, and so does the engine.
  expect([...actual.mask.keys()].sort()).toEqual([...expected.mask.keys()].sort());
  for (const [key, tile] of expected.mask) {
    const mine = actual.mask.get(key) as Uint16Array;
    for (let index = 0; index < tile.length; index += 1) {
      if (mine[index] !== tile[index]) {
        throw new Error(`Tile ${key} differs at ${index}: ${mine[index]} against ${tile[index]}.`);
      }
    }
  }
}

describe("the brush engine against the loop it replaced", () => {
  it("keeps the original airbrush rounding at a whole mask level", () => {
    // At offset (1, 26) the squared-distance shortcut gives 1024. Taking the root
    // first gives just under 1024, which the 16-bit mask truncates to 1023.
    const flow = 0.13607163919486712;
    const settings: StrokeSettings = {
      tool: "paint",
      brush: "soft",
      color: [0, 0, 0],
      size: 64,
      opacity: 1,
      profile: normalizeProfile({ hardness: 0, accumulate: true, flow: [flow, flow] }),
    };
    const actual = new Stroke(settings, SIDE, SIDE);
    const expected = new OracleStroke(settings, SIDE, SIDE);
    const samples = [{ x: 100.5, y: 100.5, pressure: 1 }];
    actual.add(samples);
    expected.add(samples);
    expect(actual.mask.get(0)?.[126 * TILE_SIZE + 101]).toBe(1023);
    sameMasks(actual, expected);
  });

  it("lays down the same coverage for every built-in brush at many sizes", () => {
    const next = random(11);
    for (const { id, profile } of BRUSH_LIBRARY) {
      for (const size of [1, 7, 60, 330]) {
        const settings: StrokeSettings = {
          tool: "paint",
          brush: id,
          color: [0, 0, 0],
          size,
          opacity: 1,
          profile,
        };
        const samples = randomSamples(next, 40);
        const actual = new Stroke(settings, SIDE, SIDE);
        const expected = new OracleStroke(settings, SIDE, SIDE);
        for (let at = 0; at < samples.length; at += 5) {
          actual.add(samples.slice(at, at + 5));
          expected.add(samples.slice(at, at + 5));
        }
        actual.finish();
        expected.finish();
        sameMasks(actual, expected);
      }
    }
  });

  it("lays down the same coverage for brushes nobody has thought of", () => {
    const next = random(2024);
    for (let trial = 0; trial < 90; trial += 1) {
      const settings: StrokeSettings = {
        tool: "paint",
        brush: "custom",
        color: [0, 0, 0],
        size: 1 + next() ** 2 * 400,
        opacity: 1,
        profile: randomProfile(next),
      };
      const samples = randomSamples(next, 24);
      const actual = new Stroke(settings, SIDE, SIDE);
      const expected = new OracleStroke(settings, SIDE, SIDE);
      const batch = 1 + Math.floor(next() * 6);
      for (let at = 0; at < samples.length; at += batch) {
        actual.add(samples.slice(at, at + batch));
        expected.add(samples.slice(at, at + batch));
      }
      actual.finish();
      expected.finish();
      sameMasks(actual, expected);
    }
  });

  it("names every pixel it changed, so nothing else needs visiting", () => {
    const next = random(77);
    for (let trial = 0; trial < 24; trial += 1) {
      const settings: StrokeSettings = {
        tool: "paint",
        brush: "custom",
        color: [0, 0, 0],
        size: 2 + next() * 300,
        opacity: 1,
        profile: randomProfile(next),
      };
      const stroke = new Stroke(settings, SIDE, SIDE);
      const before = new Map<number, Uint16Array>();
      for (const sample of randomSamples(next, 16)) {
        for (const [key, tile] of stroke.mask) before.set(key, tile.slice());
        const dirty = stroke.add([sample]);
        for (const [key, tile] of stroke.mask) {
          const was = before.get(key);
          const column = key % 65536;
          const row = Math.floor(key / 65536);
          for (let index = 0; index < tile.length; index += 1) {
            if (tile[index] === (was?.[index] ?? 0)) continue;
            const x = column * TILE_SIZE + (index % TILE_SIZE);
            const y = row * TILE_SIZE + Math.floor(index / TILE_SIZE);
            const named =
              dirty !== null &&
              x >= (stroke.changedFrom[y] as number) &&
              x < (stroke.changedTo[y] as number);
            if (!named) throw new Error(`The pixel at ${x}, ${y} changed without being named.`);
          }
        }
        if (dirty !== null) stroke.forgetChanges(dirty.y, dirty.y + dirty.height);
      }
    }
  });
});

/** What a stroke's coverage does to one tile, written the plain way: every pixel, from the base. */
function referenceLayer(
  painting: Painting,
  oracle: OracleStroke,
  settings: StrokeSettings,
  selection: Selection | null,
  base: ReadonlyMap<number, Uint8ClampedArray>,
  onMask: boolean,
  lockAlpha: boolean,
  fill: number,
): Map<number, Uint8ClampedArray> {
  const out = new Map<number, Uint8ClampedArray>();
  const gray = settings.tool === "erase" ? 0 : maskValue(settings.color);
  const [red, green, blue] = onMask ? [gray, gray, gray] : settings.color;
  const erase = settings.tool === "erase" && !onMask;
  const opacity = settings.opacity / 65535;
  for (const [key, mask] of oracle.mask) {
    const under = base.get(key) ?? (onMask ? new Uint8ClampedArray(TILE_BYTES).fill(fill) : null);
    if (under === null && lockAlpha) continue;
    const target = under === null ? new Uint8ClampedArray(TILE_BYTES) : under.slice();
    const column = key % 65536;
    const row = Math.floor(key / 65536);
    let touched = false;
    for (let pixel = 0; pixel < mask.length; pixel += 1) {
      const stored = mask[pixel] as number;
      if (stored === 0) continue;
      const coverage =
        oracle.coverageMap === null ? stored : (oracle.coverageMap[stored >> 4] as number);
      const x = column * TILE_SIZE + (pixel % TILE_SIZE);
      const y = row * TILE_SIZE + Math.floor(pixel / TILE_SIZE);
      if (x >= painting.width || y >= painting.height) continue;
      const clip = selection === null ? 255 : coverageAt(selection, x, y);
      if (clip === 0) continue;
      touched = true;
      const alpha = (coverage * opacity * clip) / 255;
      const keep = 1 - alpha;
      const byte = pixel * 4;
      const baseRed = under === null ? 0 : (under[byte] as number);
      const baseGreen = under === null ? 0 : (under[byte + 1] as number);
      const baseBlue = under === null ? 0 : (under[byte + 2] as number);
      const baseAlpha = under === null ? 0 : (under[byte + 3] as number);
      if (erase) {
        target[byte] = baseRed * keep;
        target[byte + 1] = baseGreen * keep;
        target[byte + 2] = baseBlue * keep;
        target[byte + 3] = baseAlpha * keep;
      } else if (lockAlpha) {
        if (baseAlpha === 0) continue;
        const amount = (alpha * baseAlpha) / 255;
        target[byte] = red * amount + baseRed * keep;
        target[byte + 1] = green * amount + baseGreen * keep;
        target[byte + 2] = blue * amount + baseBlue * keep;
      } else {
        target[byte] = red * alpha + baseRed * keep;
        target[byte + 1] = green * alpha + baseGreen * keep;
        target[byte + 2] = blue * alpha + baseBlue * keep;
        target[byte + 3] = 255 * alpha + baseAlpha * keep;
      }
    }
    if (touched || under !== null) out.set(key, target);
  }
  return out;
}

function underpainting(next: () => number): Painting {
  const painting = new Painting(SIDE, SIDE);
  for (let band = 0; band < 3; band += 1) {
    painting.beginStroke({
      tool: "paint",
      brush: "soft",
      color: [Math.floor(next() * 255), Math.floor(next() * 255), Math.floor(next() * 255)],
      size: 260,
      opacity: 0.4 + next() * 0.6,
    });
    painting.addSamples([
      { x: next() * SIDE, y: next() * SIDE, pressure: 1 },
      { x: next() * SIDE, y: next() * SIDE, pressure: 1 },
    ]);
    painting.endStroke();
  }
  return painting;
}

describe("a stroke on its layer against the plain way of putting it there", () => {
  for (const [name, arrange] of [
    ["paint", () => {}],
    [
      "paint inside a feathered selection",
      (painting: Painting) => {
        applyEdit(painting, {
          type: "selection.set",
          polygon: [120, 90, 600, 140, 520, 610, 90, 480],
          mode: "new",
        });
        applyEdit(painting, { type: "selection.edge", change: "feather", amount: 9 });
      },
    ],
    [
      "paint under alpha lock",
      (painting: Painting) => {
        applyEdit(painting, {
          type: "layer.field",
          id: painting.activeLayerId,
          change: { field: "alphaLocked", value: true },
          gesture: null,
        });
      },
    ],
    [
      "paint on a mask",
      (painting: Painting) => {
        applyEdit(painting, { type: "mask.add", id: painting.activeLayerId });
        applyEdit(painting, { type: "layer.select", id: painting.activeLayerId, mask: true });
      },
    ],
  ] as const) {
    it(`matches for ${name}, and for the eraser, whenever frames happen to be drawn`, () => {
      const next = random(name.length * 31);
      for (let trial = 0; trial < 8; trial += 1) {
        const painting = underpainting(next);
        arrange(painting);
        const erase = next() < 0.3 && name !== "paint under alpha lock";
        const settings: StrokeSettings = {
          tool: erase ? "erase" : "paint",
          brush: "custom",
          color: [Math.floor(next() * 255), Math.floor(next() * 255), Math.floor(next() * 255)],
          size: 4 + next() * 260,
          opacity: 0.1 + next() * 0.9,
          profile: randomProfile(next),
        };
        const layer = painting.layers.find(({ id }) => id === painting.activeLayerId);
        if (layer === undefined) throw new Error("There is no active layer.");
        const onMask = painting.editingMask;
        const owner = onMask && layer.mask !== null ? layer.mask : layer;
        const base = new Map<number, Uint8ClampedArray>(owner.tiles);
        const samples = randomSamples(next, 18);
        const oracle = new OracleStroke(settings, SIDE, SIDE);
        expect(painting.beginStroke(settings)).toBe(true);
        for (let at = 0; at < samples.length; at += 3) {
          painting.addSamples(samples.slice(at, at + 3));
          oracle.add(samples.slice(at, at + 3));
          // Sometimes a frame is drawn between batches, and sometimes several batches pile up.
          if (next() < 0.5) painting.compositeStack();
        }
        // Looking at the layer mid-stroke has to show every mark so far.
        const expectedSoFar = referenceLayer(
          painting,
          oracle,
          settings,
          painting.selection,
          base,
          onMask,
          layer.alphaLocked && !onMask,
          layer.mask?.fill ?? 0,
        );
        const blank = new Uint8ClampedArray(TILE_BYTES).fill(onMask ? (layer.mask?.fill ?? 0) : 0);
        painting.compositeStack();
        for (const [key, tile] of expectedSoFar) {
          same(owner.tiles.get(key) ?? blank, tile, `tile ${key} mid-stroke`);
        }
        oracle.finish();
        const selection = painting.selection;
        painting.endStroke();
        const expected = referenceLayer(
          painting,
          oracle,
          settings,
          selection,
          base,
          onMask,
          layer.alphaLocked && !onMask,
          layer.mask?.fill ?? 0,
        );
        const keys = new Set([...expected.keys(), ...owner.tiles.keys(), ...base.keys()]);
        for (const key of keys) {
          const want = expected.get(key) ?? base.get(key) ?? blank;
          same(owner.tiles.get(key) ?? blank, want, `tile ${key} of trial ${trial}`);
        }
      }
    });
  }
});

describe("blending a run of colors", () => {
  it("gives what blending them one at a time gives, in every mode", () => {
    const next = random(5);
    const count = 400;
    const backdrop = new Float64Array(count * 3);
    const source = new Float64Array(count * 3);
    const out = new Float64Array(count * 3);
    for (let at = 0; at < count * 3; at += 1) {
      // Every byte value turns up, and so do the ends of the range, where the formulas have corners.
      backdrop[at] = next() < 0.1 ? Math.round(next()) : Math.floor(next() * 256) / 255;
      source[at] = next() < 0.1 ? Math.round(next()) : Math.floor(next() * 256) / 255;
    }
    for (const { id } of BLEND_MODES) {
      blendRun(id, backdrop, source, out, count);
      for (let at = 0; at < count * 3; at += 3) {
        const one = blendColor(
          id,
          backdrop[at] as number,
          backdrop[at + 1] as number,
          backdrop[at + 2] as number,
          source[at] as number,
          source[at + 1] as number,
          source[at + 2] as number,
        );
        expect([out[at], out[at + 1], out[at + 2]]).toEqual([one[0], one[1], one[2]]);
      }
    }
  });
});

describe("composites kept from one call to the next", () => {
  function fresh(painting: Painting, transparent: boolean): Uint8ClampedArray {
    const copy = Painting.fromSnapshot(painting.snapshot());
    const pixels = new Uint8ClampedArray(SIDE * SIDE * 4);
    if (transparent) copy.compositeTransparent(pixels);
    else copy.composite(copy.bounds, pixels);
    return pixels;
  }

  it("always match a painting composited from nothing, whatever is done in between", () => {
    const next = random(909);
    const painting = underpainting(next);
    const pixels = new Uint8ClampedArray(SIDE * SIDE * 4);
    const check = (what: string) => {
      painting.composite(painting.bounds, pixels);
      same(pixels, fresh(painting, false), what);
      painting.compositeTransparent(pixels);
      same(pixels, fresh(painting, true), `${what}, with no paper`);
      // A second look comes from the kept tiles alone.
      painting.composite(painting.bounds, pixels);
      same(pixels, fresh(painting, false), `${what}, looked at again`);
    };
    check("at first");
    const first = painting.activeLayerId;
    const edits: (() => readonly Edit[])[] = [
      () => [{ type: "layer.add" }],
      () => [
        {
          type: "fill",
          x: 300,
          y: 300,
          color: [200, 30, 60],
          opacity: 0.7,
          tolerance: 40,
          expand: 0,
          allLayers: true,
        },
      ],
      () => [
        {
          type: "layer.field",
          id: painting.activeLayerId,
          change: { field: "opacity", value: 0.55 },
          gesture: null,
        },
      ],
      () => [
        {
          type: "layer.field",
          id: painting.activeLayerId,
          change: { field: "blend", value: "multiply" },
          gesture: null,
        },
      ],
      () => [
        {
          type: "layer.field",
          id: painting.activeLayerId,
          change: { field: "clipped", value: true },
          gesture: null,
        },
      ],
      () => [{ type: "undo" }],
      () => [{ type: "redo" }],
      () => [
        { type: "selection.set", polygon: [50, 50, 500, 80, 400, 600], mode: "new" },
        { type: "mask.add", id: painting.activeLayerId },
        { type: "selection.deselect" },
      ],
      () => [{ type: "mask.invert", id: painting.activeLayerId }],
      () => [{ type: "group.create", ids: [first, painting.activeLayerId] }],
      () => [
        {
          type: "group.field",
          id: painting.groups[0]?.id ?? 0,
          change: { field: "blend", value: "screen" },
          gesture: null,
        },
      ],
      () => [
        {
          type: "group.field",
          id: painting.groups[0]?.id ?? 0,
          change: { field: "opacity", value: 0.6 },
          gesture: null,
        },
      ],
      () => [{ type: "paper", paper: [240, 220, 190] }],
      () => [
        {
          type: "layer.field",
          id: first,
          change: { field: "visible", value: false },
          gesture: null,
        },
      ],
      () => [{ type: "undo" }],
      () => [{ type: "paper", paper: null }],
      () => [{ type: "canvas.size", width: SIDE, height: SIDE, offsetX: 40, offsetY: -30 }],
      () => [{ type: "undo" }],
    ];
    edits.forEach((make, index) => {
      for (const edit of make()) applyEdit(painting, edit);
      check(`after edit ${index}`);
      painting.beginStroke({
        tool: "paint",
        brush: "ink",
        color: [20, 90 + index * 5, 160],
        size: 60,
        opacity: 0.8,
      });
      painting.addSamples([
        { x: next() * SIDE, y: next() * SIDE, pressure: 1 },
        { x: next() * SIDE, y: next() * SIDE, pressure: 0.6 },
      ]);
      // Looked at mid-stroke, when tiles are still being written and nothing may be kept of them.
      painting.composite(painting.bounds, pixels);
      painting.endStroke();
      check(`after stroke ${index}`);
    });
  });

  it("answer for any part of the painting, down to one pixel", () => {
    const next = random(31);
    const painting = underpainting(next);
    const whole = new Uint8ClampedArray(SIDE * SIDE * 4);
    painting.composite(painting.bounds, whole);
    for (let trial = 0; trial < 60; trial += 1) {
      const width = 1 + Math.floor(next() * 300);
      const height = 1 + Math.floor(next() * 300);
      const rect = {
        x: Math.floor(next() * (SIDE + 100)) - 50,
        y: Math.floor(next() * (SIDE + 100)) - 50,
        width,
        height,
      };
      const part = new Uint8ClampedArray(width * height * 4);
      painting.composite(rect, part);
      for (let y = 0; y < height; y += 1) {
        for (let x = 0; x < width; x += 1) {
          const at = (y * width + x) * 4;
          const docX = rect.x + x;
          const docY = rect.y + y;
          const inside = docX >= 0 && docY >= 0 && docX < SIDE && docY < SIDE;
          const from = (docY * SIDE + docX) * 4;
          for (let channel = 0; channel < 4; channel += 1) {
            const want = inside ? whole[from + channel] : 255;
            if (part[at + channel] !== want) {
              throw new Error(`Pixel ${docX}, ${docY} of ${JSON.stringify(rect)} differs.`);
            }
          }
        }
      }
    }
  });
});
