import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { deflateSync, inflateSync } from "fflate";

import { buildModelImage, buildProposalPixels, planCrop } from "../src/assist/regions";
import { BRUSH_LIBRARY, Stroke, type Sample, type StrokeSettings } from "../src/engine/brush";
import { applyEdit, packBase, unpackBase, type Edit } from "../src/engine/edit-log";
import { Painting } from "../src/engine/painting";
import { decodeProjectFile, encodeProjectFile } from "../src/engine/project-file";
import { selectionOutline } from "../src/engine/selection";
import { buildThumbnail } from "../src/engine/thumbnail";

/**
 * Times the engine at the work an artist actually waits on, and fingerprints what each job produced.
 * The fingerprints are the point: a faster engine has to paint exactly the same pixels, so a run on
 * two versions is only a fair comparison where they match.
 *
 * `bench/run.mjs` bundles this the way the app is bundled before running it. A test runner rewrites
 * every import into a lookup, which makes a loop over pixels look several times slower than it is.
 *
 *   BENCH_LABEL=main pnpm bench            every job
 *   BENCH_ONLY=stroke,composite pnpm bench only jobs with either in their name
 */

const SIDE = 2048;
const LABEL = process.env.BENCH_LABEL ?? "working";
const BUDGET_MS = Number(process.env.BENCH_BUDGET_MS ?? 1200);
const ONLY = process.env.BENCH_ONLY ?? "";

function fnv(bytes: ArrayLike<number>, seed = 0x811c9dc5): number {
  let hash = seed;
  for (let index = 0; index < bytes.length; index += 1) {
    hash = Math.imul(hash ^ (bytes[index] as number), 0x01000193);
  }
  return hash >>> 0;
}

const hex = (value: number) => value.toString(16).padStart(8, "0");

function pixelsOf(painting: Painting): string {
  const pixels = new Uint8ClampedArray(painting.width * painting.height * 4);
  painting.composite(painting.bounds, pixels);
  return hex(fnv(pixels));
}

/** Every layer's own tiles, so a job that leaves the composite alone is still held to account. */
function tilesOf(painting: Painting): string {
  let hash = 0x811c9dc5;
  for (const layer of painting.layers) {
    for (const key of [...layer.tiles.keys()].sort((a, b) => a - b)) {
      hash = fnv([key & 255, (key >> 8) & 255, (key >> 16) & 255], hash);
      hash = fnv(layer.tiles.get(key) as Uint8ClampedArray, hash);
    }
    if (layer.mask !== null) {
      for (const key of [...layer.mask.tiles.keys()].sort((a, b) => a - b)) {
        hash = fnv(layer.mask.tiles.get(key) as Uint8ClampedArray, hash);
      }
    }
  }
  return hex(hash);
}

function profileOf(id: string): StrokeSettings["profile"] {
  const found = BRUSH_LIBRARY.find((brush) => brush.id === id);
  if (found === undefined) throw new Error(`No brush called ${id}.`);
  return found.profile;
}

function settings(
  brush: string,
  size: number,
  overrides: Partial<StrokeSettings> = {},
): StrokeSettings {
  return {
    tool: "paint",
    brush,
    color: [200, 60, 90],
    size,
    opacity: 0.8,
    profile: profileOf(brush),
    ...overrides,
  };
}

/** A hand moving across the middle of the sheet, pressing harder and lighter as it goes. */
function pen(count: number, device: "pen" | "tilted" | "mouse"): Sample[] {
  const samples: Sample[] = [];
  for (let index = 0; index < count; index += 1) {
    const t = index / (count - 1);
    samples.push({
      x: 300 + 1300 * t + Math.sin(t * 9) * 160,
      y: 700 + 500 * t + Math.cos(t * 7) * 260,
      pressure: device === "mouse" ? 1 : 0.15 + 0.85 * Math.abs(Math.sin(t * 5)),
      ...(device === "tilted" ? { tilt: 0.2 + 0.7 * t, azimuth: t * 5 } : {}),
    });
  }
  return samples;
}

/** The workload spec's fixture: eight layers, each crossed by broad translucent bands. */
function densePainting(layers = 8): Painting {
  return copyOf(`dense-${layers}`, () => paintDense(layers));
}

const fixtures = new Map<string, Painting>();

/** Painting a fixture takes seconds, and committed tiles never change, so each is built once. */
function copyOf(name: string, build: () => Painting): Painting {
  let fixture = fixtures.get(name);
  if (fixture === undefined) {
    fixture = build();
    fixtures.set(name, fixture);
  }
  return Painting.fromSnapshot(fixture.snapshot());
}

function paintDense(layers: number): Painting {
  const painting = new Painting(SIDE, SIDE);
  for (let layer = 0; layer < layers; layer += 1) {
    if (layer > 0) painting.addLayer();
    painting.beginStroke({
      tool: "paint",
      brush: "ink",
      color: [layer * 30, 80, 200 - layer * 20],
      size: 400,
      opacity: 0.7,
    });
    for (let row = 0; row < 12; row += 1) {
      painting.addSamples([
        { x: 0, y: row * 180, pressure: 1 },
        { x: SIDE, y: row * 180 + 90, pressure: 1 },
      ]);
    }
    painting.endStroke();
  }
  return painting;
}

/** A painting an illustrator would recognize: line art, flats, shading that blends, a group, a mask. */
function illustration(): Painting {
  return copyOf("illustration", paintIllustration);
}

function paintIllustration(): Painting {
  const painting = densePainting(8);
  const ids = painting.layers.map(({ id }) => id);
  const edits: Edit[] = [
    {
      type: "layer.field",
      id: ids[2] as number,
      change: { field: "blend", value: "multiply" },
      gesture: null,
    },
    {
      type: "layer.field",
      id: ids[3] as number,
      change: { field: "blend", value: "overlay" },
      gesture: null,
    },
    {
      type: "layer.field",
      id: ids[3] as number,
      change: { field: "clipped", value: true },
      gesture: null,
    },
    {
      type: "layer.field",
      id: ids[4] as number,
      change: { field: "blend", value: "soft-light" },
      gesture: null,
    },
    {
      type: "layer.field",
      id: ids[5] as number,
      change: { field: "opacity", value: 0.6 },
      gesture: null,
    },
    { type: "group.create", ids: [ids[5] as number, ids[6] as number] },
    {
      type: "layer.field",
      id: ids[7] as number,
      change: { field: "blend", value: "color" },
      gesture: null,
    },
    { type: "selection.set", polygon: [300, 300, 1700, 400, 1500, 1600, 400, 1500], mode: "new" },
    { type: "mask.add", id: ids[6] as number },
    { type: "selection.deselect" },
  ];
  for (const edit of edits) applyEdit(painting, edit);
  const group = painting.groups[0];
  if (group !== undefined) {
    applyEdit(painting, {
      type: "group.field",
      id: group.id,
      change: { field: "blend", value: "screen" },
      gesture: null,
    });
    applyEdit(painting, {
      type: "group.field",
      id: group.id,
      change: { field: "opacity", value: 0.8 },
      gesture: null,
    });
  }
  applyEdit(painting, { type: "layer.select", id: ids[7] as number });
  return painting;
}

interface Job {
  readonly name: string;
  /** What an artist is doing when this runs, for the report. */
  readonly what: string;
  /** Builds whatever the job works on. Never timed. */
  readonly prepare: () => unknown;
  readonly run: (state: never) => unknown;
  /** Puts things back for the next pass. Never timed. */
  readonly reset?: (state: never, result: never) => void;
  readonly fingerprint: (state: never, result: never) => string;
  /** Strokes report the cost of one pointer event, which is what a frame has to fit. */
  readonly events?: number;
}

const jobs: Job[] = [];

function stroke(
  name: string,
  what: string,
  brush: StrokeSettings,
  device: "pen" | "tilted" | "mouse",
  before: (painting: Painting) => void = () => {},
  behind = false,
): void {
  const samples = pen(240, device);
  const batch = 4;
  jobs.push({
    name: `stroke/${name}`,
    what,
    events: samples.length / batch,
    prepare: () => {
      const painting = densePainting();
      before(painting);
      return painting;
    },
    run: (painting: Painting) => {
      if (!painting.beginStroke(brush)) throw new Error(`${name} could not begin.`);
      for (let at = 0; at < samples.length; at += batch) {
        painting.addSamples(samples.slice(at, at + batch));
        // A frame is drawn after each batch, unless the pen is outrunning the screen.
        if (!behind) painting.compositeStack();
      }
      painting.endStroke();
    },
    fingerprint: (painting: Painting) => `${pixelsOf(painting)}-${tilesOf(painting)}`,
    reset: (painting: Painting) => {
      painting.undo();
    },
  });
}

stroke("ink-30", "Inking a line with a 30 px pen", settings("ink", 30), "pen");
stroke("ink-12", "Sketching with a 12 px pen", settings("ink", 12), "pen");
stroke("soft-400", "Shading with a 400 px airbrush", settings("soft", 400), "pen");
stroke("soft-400-mouse", "A 400 px airbrush with a mouse", settings("soft", 400), "mouse");
stroke("soft-120", "Shading with a 120 px airbrush", settings("soft", 120), "pen");
stroke(
  "soft-400-behind",
  "A 400 px airbrush when samples arrive faster than frames",
  settings("soft", 400),
  "pen",
  undefined,
  true,
);
stroke("pencil-60", "A tilted 60 px pencil over paper grain", settings("pencil", 60), "tilted");
stroke("calligraphy-80", "A flat 80 px calligraphy nib", settings("calligraphy", 80), "tilted");
stroke("marker-150", "A 150 px marker", settings("marker", 150), "pen");
stroke("grain-200", "A 200 px grain brush", settings("grain", 200), "pen");
stroke("wash-250", "A 250 px watercolor wash", settings("wash", 250), "pen");
stroke("spray-200", "A 200 px spray of scattered dabs", settings("spray", 200), "pen");
stroke("bristle-160", "A 160 px dry bristle brush", settings("bristle", 160), "pen");
stroke(
  "eraser-200",
  "Erasing with a 200 px soft eraser",
  settings("soft", 200, { tool: "erase" }),
  "pen",
);
stroke(
  "smudge-120",
  "Smudging paint with a 120 px tip",
  { tool: "smudge", brush: "soft", color: [0, 0, 0], size: 120, opacity: 0.8 },
  "pen",
);
stroke(
  "soft-300-selection",
  "A 300 px airbrush inside a lasso selection",
  settings("soft", 300),
  "pen",
  (painting) => {
    applyEdit(painting, {
      type: "selection.set",
      polygon: [500, 500, 1500, 600, 1400, 1500, 600, 1400],
      mode: "new",
    });
    applyEdit(painting, { type: "selection.edge", change: "feather", amount: 12 });
  },
);
stroke(
  "soft-300-alpha-lock",
  "Recoloring with a 300 px airbrush under alpha lock",
  settings("soft", 300),
  "pen",
  (painting) => {
    applyEdit(painting, {
      type: "layer.field",
      id: painting.activeLayerId,
      change: { field: "alphaLocked", value: true },
      gesture: null,
    });
  },
);
stroke(
  "soft-300-mask",
  "Painting a 300 px airbrush onto a layer mask",
  settings("soft", 300),
  "pen",
  (painting) => {
    applyEdit(painting, { type: "mask.add", id: painting.activeLayerId });
    applyEdit(painting, { type: "layer.select", id: painting.activeLayerId, mask: true });
  },
);

jobs.push({
  name: "stroke/legacy-raster-only",
  what: "Rasterizing every legacy brush at three sizes, as a replay does",
  prepare: () => null,
  run: () => {
    let hash = 0x811c9dc5;
    for (const brush of [
      "ink",
      "pencil",
      "calligraphy",
      "marker",
      "soft",
      "grain",
      "wash",
      "spray",
    ]) {
      for (const size of [3, 40, 220]) {
        const one = new Stroke(
          { tool: "paint", brush, color: [0, 0, 0], size, opacity: 1 },
          SIDE,
          SIDE,
        );
        const samples = pen(240, "tilted");
        for (let at = 0; at < samples.length; at += 7) one.add(samples.slice(at, at + 7));
        one.finish();
        for (const key of [...one.mask.keys()].sort((a, b) => a - b)) {
          hash = fnv(new Uint8Array((one.mask.get(key) as Uint16Array).buffer), hash);
        }
      }
    }
    return hash;
  },
  fingerprint: (_state: never, result: number) => hex(result),
});

function composite(name: string, what: string, build: () => Painting, transparent = false): void {
  interface State {
    painting: Painting;
    readonly pixels: Uint8ClampedArray;
  }
  jobs.push({
    name: `composite/${name}`,
    what,
    prepare: (): State => ({ painting: build(), pixels: new Uint8ClampedArray(SIDE * SIDE * 4) }),
    run: ({ painting, pixels }: State) => {
      if (transparent) painting.compositeTransparent(pixels);
      else painting.composite(painting.bounds, pixels);
    },
    // A painting just opened, every time, so nothing is left over from the pass before.
    reset: (state: State) => {
      state.painting = build();
    },
    fingerprint: ({ pixels }: State) => hex(fnv(pixels)),
  });
}

composite("flat-8-layers", "Exporting eight plain layers at 2048 px", () => densePainting());
composite(
  "illustration",
  "Exporting blend modes, a clip, a mask, and a blended group",
  illustration,
);
composite(
  "transparent",
  "Exporting the same illustration with no paper",
  () => {
    const painting = illustration();
    applyEdit(painting, { type: "paper", paper: null });
    return painting;
  },
  true,
);
composite("on-colored-paper", "Exporting eight layers on colored paper", () => {
  const painting = densePainting();
  applyEdit(painting, { type: "paper", paper: [240, 228, 205] });
  return painting;
});

jobs.push({
  name: "composite/after-one-stroke",
  what: "Reading the whole painting again after one more stroke",
  prepare: () => {
    const painting = illustration();
    const pixels = new Uint8ClampedArray(SIDE * SIDE * 4);
    painting.composite(painting.bounds, pixels);
    return { painting, pixels };
  },
  run: ({ painting, pixels }: { painting: Painting; pixels: Uint8ClampedArray }) => {
    painting.beginStroke(settings("ink", 30));
    painting.addSamples(pen(240, "pen").slice(60, 100));
    painting.endStroke();
    painting.composite(painting.bounds, pixels);
  },
  reset: ({ painting, pixels }: { painting: Painting; pixels: Uint8ClampedArray }) => {
    painting.undo();
    painting.composite(painting.bounds, pixels);
  },
  fingerprint: ({ pixels }: { pixels: Uint8ClampedArray }) => hex(fnv(pixels)),
});

jobs.push({
  name: "composite/eyedropper",
  what: "Picking a color from the illustration, 200 times",
  prepare: illustration,
  run: (painting: Painting) => {
    const output = new Uint8ClampedArray(4);
    let hash = 0x811c9dc5;
    for (let index = 0; index < 200; index += 1) {
      const x = 100 + ((index * 37) % 1800);
      const y = 100 + ((index * 91) % 1800);
      painting.composite({ x, y, width: 1, height: 1 }, output);
      hash = fnv(output, hash);
    }
    return hash;
  },
  fingerprint: (_painting: Painting, result: number) => hex(result),
});

jobs.push({
  name: "composite/assist-capture",
  what: "Capturing a 1024 px crop to show a model",
  prepare: illustration,
  run: (painting: Painting) => {
    const mapping = planCrop({ x: 700, y: 700, width: 500, height: 400 }, SIDE, SIDE);
    const pixels = new Uint8ClampedArray(mapping.context.width * mapping.context.height * 4);
    painting.composite(mapping.context, pixels, false);
    return buildModelImage(pixels, mapping);
  },
  fingerprint: (_painting: Painting, result: Uint8ClampedArray) => hex(fnv(result)),
});

jobs.push({
  name: "assist/place-result",
  what: "Placing a model's 1024 px result, keeping only what it changed",
  prepare: () => {
    const painting = illustration();
    const mapping = planCrop({ x: 700, y: 700, width: 500, height: 400 }, SIDE, SIDE);
    const context = new Uint8ClampedArray(mapping.context.width * mapping.context.height * 4);
    painting.composite(mapping.context, context, false);
    const sent = buildModelImage(context, mapping);
    const result = sent.slice();
    // The model drew a bar across the middle and drifted a little everywhere else.
    for (let y = 0; y < mapping.modelSize; y += 1) {
      for (let x = 0; x < mapping.modelSize; x += 1) {
        const at = (y * mapping.modelSize + x) * 4;
        if (y > 480 && y < 540 && x > 200 && x < 820) {
          result[at] = 20;
          result[at + 1] = 30;
          result[at + 2] = 40;
        } else if ((x * 7 + y * 3) % 11 === 0) {
          result[at] = Math.min(255, (result[at] as number) + 2);
        }
      }
    }
    return { mapping, context, result };
  },
  run: ({
    mapping,
    context,
    result,
  }: {
    mapping: ReturnType<typeof planCrop>;
    context: Uint8ClampedArray;
    result: Uint8ClampedArray;
  }) => {
    const { edit, context: area } = mapping;
    const source = new Uint8ClampedArray(edit.width * edit.height * 4);
    for (let y = 0; y < edit.height; y += 1) {
      const from = ((y + edit.y - area.y) * area.width + (edit.x - area.x)) * 4;
      source.set(context.subarray(from, from + edit.width * 4), y * edit.width * 4);
    }
    return buildProposalPixels(
      result,
      mapping.modelSize,
      mapping.modelSize,
      mapping,
      SIDE,
      SIDE,
      source,
      true,
    );
  },
  fingerprint: (_state: never, result: Uint8ClampedArray) => hex(fnv(result)),
});

function edit(
  name: string,
  what: string,
  build: () => Painting,
  edits: (painting: Painting) => readonly Edit[],
  undoes = 1,
): void {
  jobs.push({
    name,
    what,
    prepare: build,
    run: (painting: Painting) => {
      for (const one of edits(painting)) applyEdit(painting, one);
    },
    fingerprint: (painting: Painting) => `${pixelsOf(painting)}-${tilesOf(painting)}`,
    reset: (painting: Painting) => {
      for (let step = 0; step < undoes; step += 1) painting.undo();
    },
  });
}

const BUCKET = { color: [20, 140, 90], opacity: 1, tolerance: 24, expand: 1 } as const;
edit("fill/bucket-layer", "Bucket fill over the sheet, reading one layer", densePainting, () => [
  { type: "fill", x: 1000, y: 1000, ...BUCKET, allLayers: false },
]);
edit("fill/bucket-all-layers", "Bucket fill reading every layer", illustration, () => [
  { type: "fill", x: 1000, y: 1000, ...BUCKET, allLayers: true },
]);
jobs.push({
  name: "fill/bucket-all-layers-first",
  what: "The first bucket fill reading every layer of a painting just opened",
  prepare: () => ({ painting: illustration() }),
  run: ({ painting }: { painting: Painting }) => {
    applyEdit(painting, { type: "fill", x: 1000, y: 1000, ...BUCKET, allLayers: true });
  },
  reset: (state: { painting: Painting }) => {
    state.painting = illustration();
  },
  fingerprint: ({ painting }: { painting: Painting }) =>
    `${pixelsOf(painting)}-${tilesOf(painting)}`,
});

const LASSO: number[] = [];
for (let step = 0; step < 400; step += 1) {
  const angle = (step / 400) * Math.PI * 2;
  const radius = 700 + Math.sin(angle * 9) * 120;
  LASSO.push(1024 + Math.cos(angle) * radius, 1024 + Math.sin(angle) * radius);
}

function selection(name: string, what: string, edits: readonly Edit[], timed: number): void {
  jobs.push({
    name: `selection/${name}`,
    what,
    prepare: () => {
      const painting = densePainting();
      for (const one of edits.slice(0, edits.length - timed)) applyEdit(painting, one);
      return painting;
    },
    run: (painting: Painting) => {
      for (const one of edits.slice(edits.length - timed)) applyEdit(painting, one);
      return painting.selection === null ? "" : selectionOutline(painting.selection);
    },
    fingerprint: (painting: Painting, outline: string) => {
      const chosen = painting.selection;
      const mask = chosen === null ? new Uint8Array(0) : chosen.mask;
      return `${hex(fnv(mask))}-${hex(fnv(Array.from(outline, (char) => char.charCodeAt(0))))}`;
    },
    reset: (painting: Painting) => {
      applyEdit(painting, { type: "selection.deselect" });
      for (const one of edits.slice(0, edits.length - timed)) applyEdit(painting, one);
    },
  });
}

const lasso: Edit = { type: "selection.set", polygon: LASSO, mode: "new" };
selection("lasso", "Closing a large freehand lasso", [lasso], 1);
selection(
  "feather-24",
  "Feathering that selection by 24 px",
  [lasso, { type: "selection.edge", change: "feather", amount: 24 }],
  1,
);
selection(
  "grow-16",
  "Growing that selection by 16 px",
  [lasso, { type: "selection.edge", change: "grow", amount: 16 }],
  1,
);
selection("invert", "Inverting that selection", [lasso, { type: "selection.invert" }], 1);
selection(
  "magic-wand",
  "Magic wand across every layer",
  [
    {
      type: "selection.wand",
      x: 1000,
      y: 1000,
      tolerance: 32,
      contiguous: true,
      allLayers: true,
      mode: "new",
    },
  ],
  1,
);

/** A layer turned and scaled about the middle of the sheet. */
function turned(angle: number, scale: number) {
  const cos = Math.cos(angle) * scale;
  const sin = Math.sin(angle) * scale;
  return {
    a: cos,
    b: sin,
    c: -sin,
    d: cos,
    e: 1024 - 1024 * cos + 1024 * sin,
    f: 1024 - 1024 * sin - 1024 * cos,
  };
}

// Two frames to a pass, each different from the one before, because a frame that would draw the
// same picture again is rightly skipped. A pass always ends on the same frame, so it can be checked.
jobs.push({
  name: "transform/rotate-preview",
  what: "A frame of dragging a layer turned and scaled",
  events: 2,
  prepare: () => {
    const painting = densePainting(3);
    painting.beginTransform();
    return painting;
  },
  run: (painting: Painting) => {
    painting.setTransform(turned(0.28, 0.87));
    painting.compositeStack();
    painting.setTransform(turned(0.3, 0.85));
    painting.compositeStack();
  },
  fingerprint: (painting: Painting) => `${pixelsOf(painting)}-${tilesOf(painting)}`,
});

jobs.push({
  name: "transform/move-preview",
  what: "A frame of dragging a layer to a new place",
  events: 2,
  prepare: () => {
    const painting = densePainting(3);
    painting.beginTransform();
    return painting;
  },
  run: (painting: Painting) => {
    painting.setTransform({ a: 1, b: 0, c: 0, d: 1, e: 104, f: 31 });
    painting.compositeStack();
    painting.setTransform({ a: 1, b: 0, c: 0, d: 1, e: 111, f: 37 });
    painting.compositeStack();
  },
  fingerprint: (painting: Painting) => `${pixelsOf(painting)}-${tilesOf(painting)}`,
});

const top = (painting: Painting) => painting.activeLayerId;
edit("adjust/hue-saturation", "Applying hue and saturation to a layer", densePainting, (p) => [
  {
    type: "layer.adjust",
    id: top(p),
    adjustment: { kind: "hsl", hue: 40, saturation: 0.3, lightness: -0.1 },
  },
]);
edit("adjust/levels", "Applying levels to a layer", densePainting, (p) => [
  {
    type: "layer.adjust",
    id: top(p),
    adjustment: {
      kind: "levels",
      black: 20,
      gamma: 1.3,
      white: 230,
      outputBlack: 0,
      outputWhite: 255,
    },
  },
]);
edit("adjust/blur-12", "Applying a 12 px blur to a layer", densePainting, (p) => [
  { type: "layer.adjust", id: top(p), adjustment: { kind: "blur", radius: 12 } },
]);
edit("adjust/blur-48", "Applying a 48 px blur to a layer", densePainting, (p) => [
  { type: "layer.adjust", id: top(p), adjustment: { kind: "blur", radius: 48 } },
]);

edit(
  "canvas/scale-half",
  "Scaling the whole painting to half size",
  () => densePainting(4),
  () => [{ type: "canvas.scale", width: 1024, height: 1024, smooth: true }],
);
edit(
  "canvas/scale-up",
  "Scaling the whole painting up by a half",
  () => densePainting(2),
  () => [{ type: "canvas.scale", width: 3072, height: 3072, smooth: true }],
);
edit(
  "canvas/crop",
  "Cropping the painting",
  () => densePainting(4),
  () => [{ type: "canvas.size", width: 1500, height: 1200, offsetX: -300, offsetY: -400 }],
);

edit("layers/merge-down", "Merging a layer into the one below", densePainting, (p) => [
  { type: "layer.merge", id: top(p) },
]);
edit(
  "layers/merge-blended",
  "Merging an overlay layer into the one below",
  () => {
    const painting = densePainting();
    applyEdit(painting, {
      type: "layer.field",
      id: painting.activeLayerId,
      change: { field: "blend", value: "overlay" },
      gesture: null,
    });
    return painting;
  },
  (p) => [{ type: "layer.merge", id: top(p) }],
);
edit("layers/duplicate", "Duplicating a layer", densePainting, (p) => [
  { type: "layer.duplicate", id: top(p) },
]);
edit("layers/white-to-transparent", "Turning white into transparency", densePainting, (p) => [
  { type: "layer.whiteToTransparent", id: top(p) },
]);
edit(
  "selection/erase",
  "Deleting what a large lasso holds",
  densePainting,
  () => [lasso, { type: "selection.erase" }, { type: "selection.deselect" }],
  3,
);

jobs.push({
  name: "history/undo-redo",
  what: "Undoing and redoing a 400 px stroke",
  prepare: () => {
    const painting = densePainting();
    painting.beginStroke(settings("soft", 400));
    painting.addSamples(pen(240, "pen"));
    painting.endStroke();
    return painting;
  },
  run: (painting: Painting) => {
    painting.undo();
    painting.redo();
  },
  fingerprint: (painting: Painting) => `${pixelsOf(painting)}-${tilesOf(painting)}`,
});

jobs.push({
  name: "thumbnails/eight-layers",
  what: "Drawing every layer's thumbnail",
  prepare: densePainting,
  run: (painting: Painting) => {
    let hash = 0x811c9dc5;
    for (const layer of painting.layers) {
      hash = fnv(buildThumbnail(layer.tiles, SIDE, SIDE, 96).pixels, hash);
    }
    return hash;
  },
  fingerprint: (_painting: Painting, result: number) => hex(result),
});

jobs.push({
  name: "storage/pack-tiles",
  what: "Compressing every tile of the painting for a save",
  prepare: densePainting,
  run: (painting: Painting) => {
    let bytes = 0;
    for (const layer of painting.layers) {
      for (const tile of layer.tiles.values()) {
        bytes += deflateSync(new Uint8Array(tile.buffer), { level: 1 }).length;
      }
    }
    return bytes;
  },
  // Compressed bytes may change. What comes back out of them may not.
  fingerprint: (painting: Painting) => tilesOf(painting),
});

jobs.push({
  name: "storage/unpack-tiles",
  what: "Reading every tile back when the painting reopens",
  prepare: () => {
    const packed: Uint8Array[] = [];
    for (const layer of densePainting().layers) {
      // In key order, so the answer does not depend on which tile a stroke happened to reach first.
      for (const key of [...layer.tiles.keys()].sort((a, b) => a - b)) {
        const tile = layer.tiles.get(key) as Uint8ClampedArray;
        packed.push(deflateSync(new Uint8Array(tile.buffer), { level: 1 }));
      }
    }
    return packed;
  },
  run: (packed: Uint8Array[]) => {
    let hash = 0x811c9dc5;
    for (const one of packed) {
      const raw = inflateSync(one);
      hash = Math.imul(hash ^ (raw[raw.length >> 1] as number), 0x01000193);
    }
    return hash >>> 0;
  },
  fingerprint: (_packed: never, result: number) => hex(result),
});

/** The same painting in tiles nothing has seen before, as one just painted or imported would be. */
function unseen(painting: Painting): Painting {
  const snapshot = painting.snapshot();
  const copy = (tiles: ReadonlyMap<number, Uint8ClampedArray<ArrayBuffer>>) =>
    new Map([...tiles].map(([key, tile]) => [key, tile.slice()]));
  return Painting.fromSnapshot({
    ...snapshot,
    layers: snapshot.layers.map((layer) => ({
      ...layer,
      tiles: copy(layer.tiles),
      mask:
        layer.mask === null || layer.mask === undefined
          ? layer.mask
          : { ...layer.mask, tiles: copy(layer.mask.tiles) },
    })),
  });
}

const roundTrip = (bytes: Uint8Array) => {
  const reopened = Painting.fromSnapshot(decodeProjectFile(bytes));
  return `${pixelsOf(reopened)}-${tilesOf(reopened)}`;
};

jobs.push({
  name: "file/save-blossom",
  what: "Writing a .blossom file of a painting that has never been saved",
  prepare: () => ({ painting: unseen(illustration()) }),
  run: ({ painting }: { painting: Painting }) =>
    encodeProjectFile(painting.snapshot(), async () => {}),
  reset: (state: { painting: Painting }) => {
    state.painting = unseen(illustration());
  },
  fingerprint: (_state: never, bytes: Uint8Array) => roundTrip(bytes),
});

jobs.push({
  name: "file/save-blossom-again",
  what: "Writing a .blossom file of a painting the browser has already saved",
  prepare: async () => {
    const painting = illustration();
    await encodeProjectFile(painting.snapshot(), async () => {});
    return painting;
  },
  run: (painting: Painting) => encodeProjectFile(painting.snapshot(), async () => {}),
  fingerprint: (_painting: Painting, bytes: Uint8Array) => roundTrip(bytes),
});

jobs.push({
  name: "file/open-blossom",
  what: "Opening a .blossom file",
  prepare: () => encodeProjectFile(illustration().snapshot(), async () => {}),
  run: (bytes: Uint8Array) => Painting.fromSnapshot(decodeProjectFile(bytes)),
  fingerprint: (_bytes: never, reopened: Painting) => `${pixelsOf(reopened)}-${tilesOf(reopened)}`,
});

jobs.push({
  name: "history/pack-base",
  what: "Starting a timelapse log from a painting just opened",
  prepare: () => ({ painting: unseen(illustration()) }),
  run: ({ painting }: { painting: Painting }) => packBase(painting),
  reset: (state: { painting: Painting }) => {
    state.painting = unseen(illustration());
  },
  fingerprint: (_state: never, packed: Uint8Array) => {
    const reopened = unpackBase(packed);
    return `${pixelsOf(reopened)}-${tilesOf(reopened)}`;
  },
});

interface Measured {
  readonly name: string;
  readonly what: string;
  readonly medianMs: number;
  readonly bestMs: number;
  readonly perEventMs: number | null;
  /** How many pointer events or frames one pass stands for, when it stands for several. */
  readonly events: number | null;
  readonly passes: number;
  readonly fingerprint: string;
}

async function measure(job: Job): Promise<Measured> {
  const state = (await job.prepare()) as never;
  const times: number[] = [];
  const started = performance.now();
  // Hashing a whole painting costs more than most jobs, so only the first and last passes are held
  // to account. Any pass that drifted would leave the last one different.
  const first = (await job.run(state)) as never;
  const fingerprint = job.fingerprint(state, first);
  // One more pass to let the compiler settle, then as many as the budget allows.
  let last = first;
  for (
    let pass = 0;
    pass < 1 || times.length < 5 || performance.now() - started < BUDGET_MS;
    pass += 1
  ) {
    job.reset?.(state, last);
    const before = performance.now();
    last = (await job.run(state)) as never;
    const elapsed = performance.now() - before;
    if (pass >= 1) times.push(elapsed);
    if (times.length >= 400) break;
  }
  const print = job.fingerprint(state, last);
  if (print !== fingerprint) {
    throw new Error(`${job.name} gave ${print} after giving ${fingerprint}.`);
  }
  times.sort((a, b) => a - b);
  const medianMs = times[Math.floor(times.length / 2)] as number;
  return {
    name: job.name,
    what: job.what,
    medianMs,
    bestMs: times[0] as number,
    perEventMs: job.events === undefined ? null : medianMs / job.events,
    events: job.events ?? null,
    passes: times.length,
    fingerprint,
  };
}

const results: Measured[] = [];
for (const job of jobs) {
  if (ONLY !== "" && !ONLY.split(",").some((part) => job.name.includes(part))) continue;
  const result = await measure(job);
  results.push(result);
  const event =
    result.perEventMs === null ? "" : `  (${result.perEventMs.toFixed(3)} ms per event)`;
  console.log(
    `${result.name.padEnd(34)} ${result.medianMs.toFixed(2).padStart(9)} ms  ${result.fingerprint}${event}`,
  );
}
if (results.length === 0) throw new Error(`No job is called ${ONLY}.`);
const target = resolve(process.env.BENCH_OUT ?? "bench/results", `engine-${LABEL}.json`);
mkdirSync(dirname(target), { recursive: true });
writeFileSync(
  target,
  `${JSON.stringify({ label: LABEL, node: process.version, side: SIDE, results }, null, 2)}\n`,
);
