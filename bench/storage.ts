import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { BRUSH_LIBRARY, type StrokeSettings } from "../src/engine/brush";
import { applyEdit, packBase, unpackBase, type Edit } from "../src/engine/edit-log";
import {
  oldEncodeProjectFile,
  oldPackBase,
  oldPackTile,
  oldUnpackBase,
  oldUnpackTile,
} from "../src/engine/old-codec.reference";
import { Painting } from "../src/engine/painting";
import {
  decodeProjectFile,
  decodeProjectFileGenerally,
  encodeProjectFile,
} from "../src/engine/project-file";
import { forgetPackedTiles, packTile, unpackTile } from "../src/engine/tile-codec";
import type { Tile } from "../src/engine/tiles";

/**
 * Times saving and opening through the code that really does them, next to the way they were done
 * before, in one run on one machine. `bench/engine.ts` times the old codec on its own, and runs each
 * job several times on one painting, which after the first pass only measures the cache. Here every
 * job says whether it is the first time a tile is compressed or a later one.
 *
 *   BENCH_LABEL=mine node bench/run.mjs storage
 *   BENCH_ONLY=file/,history node bench/run.mjs storage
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

/** The same fingerprint `bench/engine.ts` takes, so the two can be read against each other. */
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

const printOf = (painting: Painting) => `${pixelsOf(painting)}-${tilesOf(painting)}`;

function everyTile(painting: Painting): Tile[] {
  return painting.layers.flatMap((layer) => [
    ...layer.tiles.values(),
    ...(layer.mask?.tiles.values() ?? []),
  ]);
}

function hashTiles(tiles: readonly Tile[]): string {
  let hash = 0x811c9dc5;
  for (const tile of tiles) hash = fnv(tile, hash);
  return hex(hash);
}

/** The fixture `bench/engine.ts` saves: eight layers, each crossed by broad translucent bands. */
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

/** The fixture `bench/engine.ts` writes to a file: the dense one with blends, a group, and a mask. */
function paintIllustration(): Painting {
  const painting = paintDense(8);
  const ids = painting.layers.map(({ id }) => id);
  const field = (
    id: number | undefined,
    change: Extract<Edit, { type: "layer.field" }>["change"],
  ) => applyEdit(painting, { type: "layer.field", id: id as number, change, gesture: null });
  field(ids[2], { field: "blend", value: "multiply" });
  field(ids[3], { field: "blend", value: "overlay" });
  field(ids[3], { field: "clipped", value: true });
  field(ids[4], { field: "blend", value: "soft-light" });
  field(ids[5], { field: "opacity", value: 0.6 });
  applyEdit(painting, { type: "group.create", ids: [ids[5] as number, ids[6] as number] });
  field(ids[7], { field: "blend", value: "color" });
  applyEdit(painting, {
    type: "selection.set",
    polygon: [300, 300, 1700, 400, 1500, 1600, 400, 1500],
    mode: "new",
  });
  applyEdit(painting, { type: "mask.add", id: ids[6] as number });
  applyEdit(painting, { type: "selection.deselect" });
  const group = painting.groups[0];
  if (group !== undefined) {
    const change = (value: Extract<Edit, { type: "group.field" }>["change"]) =>
      applyEdit(painting, { type: "group.field", id: group.id, change: value, gesture: null });
    change({ field: "blend", value: "screen" });
    change({ field: "opacity", value: 0.8 });
  }
  applyEdit(painting, { type: "layer.select", id: ids[7] as number });
  return painting;
}

/**
 * What flat bands are kindest to and real brushes are not: soft edges, grain, bristles, and pencil,
 * where almost no two neighboring pixels are the same.
 */
function paintBrushwork(): Painting {
  const painting = new Painting(SIDE, SIDE);
  const brushes = [
    ["soft", 300],
    ["grain", 200],
    ["bristle", 200],
    ["pencil", 40],
    ["wash", 300],
    ["spray", 300],
  ] as const;
  brushes.forEach(([brush, size], layer) => {
    if (layer > 0) painting.addLayer();
    const profile = BRUSH_LIBRARY.find(({ id }) => id === brush)?.profile;
    if (profile === undefined) throw new Error(`No brush called ${brush}.`);
    for (let pass = 0; pass < 10; pass += 1) {
      const settings: StrokeSettings = {
        tool: "paint",
        brush,
        color: [(pass * 53 + layer * 40) % 256, (pass * 91) % 256, (pass * 17 + 90) % 256],
        size,
        opacity: 0.8,
        profile,
      };
      painting.beginStroke(settings);
      const samples = [];
      for (let index = 0; index < 200; index += 1) {
        const t = index / 199;
        samples.push({
          x: 100 + 1800 * t + Math.sin(t * 9 + pass) * 160,
          y: 100 + 200 * pass + Math.cos(t * 7 + pass + layer) * 260,
          pressure: 0.15 + 0.85 * Math.abs(Math.sin(t * 5 + pass)),
        });
      }
      painting.addSamples(samples);
      painting.endStroke();
    }
  });
  return painting;
}

const fixtures = new Map<string, Painting>();

/** Painting a fixture takes seconds, and committed tiles never change, so each is built once. */
function fixture(name: "dense" | "illustration" | "brushwork"): Painting {
  let built = fixtures.get(name);
  if (built === undefined) {
    built =
      name === "dense"
        ? paintDense(8)
        : name === "illustration"
          ? paintIllustration()
          : paintBrushwork();
    fixtures.set(name, built);
  }
  return built;
}

interface Job {
  readonly name: string;
  readonly what: string;
  /** Builds whatever the job works on. Never timed. */
  readonly prepare: () => unknown;
  readonly run: (state: never) => unknown;
  /** Puts things back for the next pass. Never timed. */
  readonly reset?: (state: never, result: never) => void;
  readonly fingerprint: (state: never, result: never) => string;
  /** How big what the job wrote is, where it wrote something. */
  readonly bytes?: (state: never, result: never) => number;
}

const jobs: Job[] = [];
const noPause = async () => {};
const sizeOf = (streams: readonly Uint8Array[]) =>
  streams.reduce((sum, stream) => sum + stream.length, 0);

for (const name of ["dense", "brushwork"] as const) {
  jobs.push({
    name: `storage/${name}/pack-first`,
    what: "Autosave compressing every tile for the first time",
    prepare: () => everyTile(fixture(name)),
    reset: forgetPackedTiles,
    run: (tiles: Tile[]) => tiles.map((tile) => packTile(tile).stream),
    fingerprint: (_tiles: never, streams: Uint8Array[]) => hashTiles(streams.map(oldUnpackTile)),
    bytes: (_tiles: never, streams: Uint8Array[]) => sizeOf(streams),
  });
  jobs.push({
    name: `storage/${name}/pack-first-before`,
    what: "The same, as it was done before",
    prepare: () => everyTile(fixture(name)),
    run: (tiles: Tile[]) => tiles.map(oldPackTile),
    fingerprint: (_tiles: never, streams: Uint8Array[]) => hashTiles(streams.map(oldUnpackTile)),
    bytes: (_tiles: never, streams: Uint8Array[]) => sizeOf(streams),
  });
  jobs.push({
    name: `storage/${name}/unpack`,
    what: "Reopening the app: reading every tile back",
    prepare: () => {
      forgetPackedTiles();
      return everyTile(fixture(name)).map((tile) => packTile(tile).stream);
    },
    run: (streams: Uint8Array[]) => streams.map(unpackTile),
    fingerprint: (_streams: never, tiles: Tile[]) => hashTiles(tiles),
  });
  jobs.push({
    name: `storage/${name}/unpack-old-records`,
    what: "Reopening a painting saved by an earlier version",
    prepare: () => everyTile(fixture(name)).map(oldPackTile),
    run: (streams: Uint8Array[]) => streams.map(unpackTile),
    fingerprint: (_streams: never, tiles: Tile[]) => hashTiles(tiles),
  });
  jobs.push({
    name: `storage/${name}/unpack-before`,
    what: "The same, as it was done before",
    prepare: () => everyTile(fixture(name)).map(oldPackTile),
    run: (streams: Uint8Array[]) => streams.map(oldUnpackTile),
    fingerprint: (_streams: never, tiles: Tile[]) => hashTiles(tiles),
  });
}

jobs.push({
  name: "storage/dense/pack-again",
  what: "Saving tiles that something else already compressed",
  prepare: () => everyTile(fixture("dense")),
  run: (tiles: Tile[]) => tiles.map((tile) => packTile(tile).stream),
  fingerprint: (_tiles: never, streams: Uint8Array[]) => hashTiles(streams.map(oldUnpackTile)),
});

const reopened = (bytes: Uint8Array) => printOf(Painting.fromSnapshot(decodeProjectFile(bytes)));

for (const name of ["illustration", "brushwork"] as const) {
  jobs.push({
    name: `file/${name}/save-first`,
    what: "Writing a .blossom file with nothing compressed yet",
    prepare: () => fixture(name),
    reset: forgetPackedTiles,
    run: (painting: Painting) => encodeProjectFile(painting.snapshot(), noPause),
    fingerprint: (_painting: never, bytes: Uint8Array) => reopened(bytes),
    bytes: (_painting: never, bytes: Uint8Array) => bytes.length,
  });
  jobs.push({
    name: `file/${name}/save-autosaved`,
    what: "Writing a .blossom file of a painting the autosave has seen",
    prepare: () => fixture(name),
    run: (painting: Painting) => encodeProjectFile(painting.snapshot(), noPause),
    fingerprint: (_painting: never, bytes: Uint8Array) => reopened(bytes),
  });
  jobs.push({
    name: `file/${name}/save-before`,
    what: "Writing a .blossom file, as it was done before",
    prepare: () => fixture(name),
    run: (painting: Painting) => oldEncodeProjectFile(painting.snapshot(), noPause),
    fingerprint: (_painting: never, bytes: Uint8Array) => reopened(bytes),
    bytes: (_painting: never, bytes: Uint8Array) => bytes.length,
  });
  jobs.push({
    name: `file/${name}/open`,
    what: "Opening a .blossom file",
    prepare: () => encodeProjectFile(fixture(name).snapshot(), noPause),
    run: (bytes: Uint8Array) => Painting.fromSnapshot(decodeProjectFile(bytes)),
    fingerprint: (_bytes: never, painting: Painting) => printOf(painting),
  });
  jobs.push({
    name: `file/${name}/open-old-file`,
    what: "Opening a .blossom file written by an earlier version",
    prepare: () => oldEncodeProjectFile(fixture(name).snapshot(), noPause),
    run: (bytes: Uint8Array) => Painting.fromSnapshot(decodeProjectFile(bytes)),
    fingerprint: (_bytes: never, painting: Painting) => printOf(painting),
  });
  jobs.push({
    name: `file/${name}/open-before`,
    what: "Opening that file, as it was done before",
    prepare: () => oldEncodeProjectFile(fixture(name).snapshot(), noPause),
    run: (bytes: Uint8Array) => Painting.fromSnapshot(decodeProjectFileGenerally(bytes)),
    fingerprint: (_bytes: never, painting: Painting) => printOf(painting),
  });
  jobs.push({
    name: `file/${name}/open-and-keep`,
    what: "Opening a file, starting its log, and saving it into the browser",
    prepare: () => encodeProjectFile(fixture(name).snapshot(), noPause),
    run: (bytes: Uint8Array) => {
      const painting = Painting.fromSnapshot(decodeProjectFile(bytes));
      const base = packBase(painting);
      const stored = everyTile(painting).map((tile) => packTile(tile).stream);
      return { painting, base, stored };
    },
    fingerprint: (_bytes: never, { base }: { base: Uint8Array }) => printOf(oldUnpackBase(base)),
  });
  jobs.push({
    name: `file/${name}/open-and-keep-before`,
    what: "The same, as it was done before",
    prepare: () => oldEncodeProjectFile(fixture(name).snapshot(), noPause),
    run: (bytes: Uint8Array) => {
      const painting = Painting.fromSnapshot(decodeProjectFileGenerally(bytes));
      const base = oldPackBase(painting);
      const stored = everyTile(painting).map(oldPackTile);
      return { painting, base, stored };
    },
    fingerprint: (_bytes: never, { base }: { base: Uint8Array }) => printOf(oldUnpackBase(base)),
  });

  /** A base with a selection in it, since that is stored after the tiles. */
  const selected = () => {
    const painting = Painting.fromSnapshot(fixture(name).snapshot());
    applyEdit(painting, {
      type: "selection.set",
      polygon: [200, 250, 1800, 300, 1600, 1750, 350, 1500],
      mode: "new",
    });
    return painting;
  };
  jobs.push({
    name: `history/${name}/pack-base-first`,
    what: "Starting a timelapse log from a painting with nothing compressed yet",
    prepare: selected,
    reset: forgetPackedTiles,
    run: (painting: Painting) => packBase(painting),
    fingerprint: (_painting: never, packed: Uint8Array) => printOf(oldUnpackBase(packed)),
    bytes: (_painting: never, packed: Uint8Array) => packed.length,
  });
  jobs.push({
    name: `history/${name}/pack-base-autosaved`,
    what: "Starting a log from a painting the autosave has seen",
    prepare: selected,
    run: (painting: Painting) => packBase(painting),
    fingerprint: (_painting: never, packed: Uint8Array) => printOf(oldUnpackBase(packed)),
  });
  jobs.push({
    name: `history/${name}/pack-base-before`,
    what: "Starting a log, as it was done before",
    prepare: selected,
    run: (painting: Painting) => oldPackBase(painting),
    fingerprint: (_painting: never, packed: Uint8Array) => printOf(oldUnpackBase(packed)),
    bytes: (_painting: never, packed: Uint8Array) => packed.length,
  });
  jobs.push({
    name: `history/${name}/unpack-base`,
    what: "A timelapse reading the picture its log starts from",
    prepare: () => packBase(selected()),
    run: (packed: Uint8Array) => unpackBase(packed),
    fingerprint: (_packed: never, painting: Painting) => printOf(painting),
  });
  jobs.push({
    name: `history/${name}/unpack-old-base`,
    what: "Reading a starting picture written by an earlier version",
    prepare: () => oldPackBase(selected()),
    run: (packed: Uint8Array) => unpackBase(packed),
    fingerprint: (_packed: never, painting: Painting) => printOf(painting),
  });
  jobs.push({
    name: `history/${name}/unpack-base-before`,
    what: "The same, as it was done before",
    prepare: () => oldPackBase(selected()),
    run: (packed: Uint8Array) => oldUnpackBase(packed),
    fingerprint: (_packed: never, painting: Painting) => printOf(painting),
  });
}

interface Measured {
  readonly name: string;
  readonly what: string;
  readonly medianMs: number;
  readonly bestMs: number;
  readonly passes: number;
  readonly fingerprint: string;
  readonly bytes: number | null;
}

async function measure(job: Job): Promise<Measured> {
  const state = (await job.prepare()) as never;
  const times: number[] = [];
  const started = performance.now();
  job.reset?.(state, undefined as never);
  const first = (await job.run(state)) as never;
  const fingerprint = job.fingerprint(state, first);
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
  return {
    name: job.name,
    what: job.what,
    medianMs: times[Math.floor(times.length / 2)] as number,
    bestMs: times[0] as number,
    passes: times.length,
    fingerprint,
    bytes: job.bytes === undefined ? null : job.bytes(state, last),
  };
}

const results: Measured[] = [];
for (const job of jobs) {
  if (ONLY !== "" && !ONLY.split(",").some((part) => job.name.includes(part))) continue;
  const result = await measure(job);
  results.push(result);
  const size = result.bytes === null ? "" : `  ${(result.bytes / 1024).toFixed(0)} KB`;
  console.log(
    `${result.name.padEnd(42)} ${result.medianMs.toFixed(2).padStart(9)} ms  best ${result.bestMs.toFixed(2).padStart(9)}  ${result.fingerprint}${size}`,
  );
}
if (results.length === 0) throw new Error(`No job is called ${ONLY}.`);
const target = resolve(process.env.BENCH_OUT ?? "bench/results", `storage-${LABEL}.json`);
mkdirSync(dirname(target), { recursive: true });
writeFileSync(
  target,
  `${JSON.stringify({ label: LABEL, node: process.version, side: SIDE, results }, null, 2)}\n`,
);
