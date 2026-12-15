import { describe, expect, it } from "vitest";

import type { Sample, StrokeSettings } from "./brush";
import {
  applyEdit,
  decodeChunk,
  encodeChunk,
  packBase,
  packStroke,
  packTiles,
  quantizeSamples,
  replayEdit,
  unpackBase,
  unpackStroke,
  unpackTiles,
  type LoggedEdit,
  isEdit,
} from "./edit-log";
import { Painting } from "./painting";
import { createTile, tileKey } from "./tiles";

const INK: StrokeSettings = {
  tool: "paint",
  brush: "ink",
  color: [200, 30, 30],
  size: 30,
  opacity: 1,
};

function pixels(painting: Painting): Uint8ClampedArray {
  const output = new Uint8ClampedArray(painting.width * painting.height * 4);
  painting.composite(painting.bounds, output, false);
  return output;
}

function batches(seed: number): Sample[][] {
  const out: Sample[][] = [];
  for (let batch = 0; batch < 6; batch += 1) {
    const samples: Sample[] = [];
    for (let at = 0; at < 4; at += 1) {
      samples.push({
        x: 40 + seed * 11.37 + batch * 13.1 + at * 3.3,
        y: 50 + seed * 7.13 + at * 1.7,
        pressure: 0.3 + at * 0.1,
        tilt: 0.2,
        azimuth: -1.4,
      });
    }
    out.push(samples);
  }
  return out;
}

describe("packing strokes", () => {
  it("returns exactly the rounded samples, batch by batch", () => {
    const original = batches(3).map(quantizeSamples);
    expect(unpackStroke(packStroke(original))).toEqual(original);
  });

  it("keeps a sample's missing tilt missing", () => {
    const [sample] = quantizeSamples([{ x: 10, y: 20, pressure: 1 }]);
    const [[back]] = unpackStroke(packStroke([[sample as Sample]])) as [[Sample]];
    expect(back.tilt).toBeUndefined();
    expect(back.azimuth).toBeUndefined();
  });

  it("handles a jump right across a large painting", () => {
    const original = quantizeSamples([
      { x: 2, y: 2, pressure: 0.5 },
      { x: 8100, y: 8100, pressure: 0.5 },
    ]);
    expect(unpackStroke(packStroke([[...original]]))[0]).toEqual(original);
  });

  it("rounds finer than a thirtieth of a pixel", () => {
    const [sample] = quantizeSamples([{ x: 10.123456, y: 3.3, pressure: 0.71 }]) as [Sample];
    expect(Math.abs(sample.x - 10.123456)).toBeLessThanOrEqual(1 / 64);
  });
});

describe("chunks and pixels", () => {
  it("round-trips a chunk of mixed edits", () => {
    const samples = packStroke([quantizeSamples([{ x: 1, y: 2, pressure: 1 }]) as Sample[]]);
    const edits: LoggedEdit[] = [
      { type: "layer.add" },
      { type: "stroke", settings: INK, samples },
      { type: "undo" },
      { type: "stroke", settings: INK, samples },
    ];
    const decoded = decodeChunk(encodeChunk(edits));
    expect(decoded.map(({ type }) => type)).toEqual(["layer.add", "stroke", "undo", "stroke"]);
    expect([...(decoded[3] as { samples: Uint8Array }).samples]).toEqual([...samples]);
  });

  it("round-trips the selection edits", () => {
    const edits: LoggedEdit[] = [
      {
        type: "selection.wand",
        x: 3,
        y: 4,
        tolerance: 12,
        contiguous: false,
        allLayers: true,
        mode: "add",
      },
      { type: "selection.layer", id: 2, mode: "new" },
      { type: "selection.move", dx: -5, dy: 7 },
      { type: "selection.edge", change: "feather", amount: 4 },
    ];
    expect(decodeChunk(encodeChunk(edits))).toEqual(edits);
    for (const edit of edits) expect(isEdit(edit)).toBe(true);
  });

  it("round-trips tiles", () => {
    const tile = createTile().fill(9);
    const back = unpackTiles(packTiles(new Map([[tileKey(1, 2), tile]])));
    expect([...(back.get(tileKey(1, 2)) as Uint8ClampedArray)]).toEqual([...tile]);
  });

  it("restarts layer numbering where a starting image left off", () => {
    const painting = new Painting(128, 128);
    painting.addLayer();
    painting.addLayer();
    painting.removeLayer(painting.activeLayerId);
    const restored = unpackBase(packBase(painting));
    painting.addLayer();
    restored.addLayer();
    expect(restored.layers.map(({ id, name }) => [id, name])).toEqual(
      painting.layers.map(({ id, name }) => [id, name]),
    );
  });
});

describe("replay", () => {
  it("repaints a session exactly", () => {
    const live = new Painting(512, 512);
    const log: LoggedEdit[] = [];
    const edit = (next: Parameters<typeof applyEdit>[1]) => {
      log.push(next);
      applyEdit(live, next);
    };
    const stroke = (seed: number, settings = INK) => {
      const incoming = batches(seed).map(quantizeSamples);
      live.beginStroke(settings);
      for (const batch of incoming) live.addSamples(batch);
      live.endStroke();
      log.push({ type: "stroke", settings, samples: packStroke(incoming) });
    };

    stroke(1);
    edit({ type: "layer.add" });
    stroke(2, { ...INK, brush: "grain", size: 60, color: [20, 200, 40] });
    edit({ type: "undo" });
    edit({ type: "redo" });
    stroke(3, { ...INK, tool: "smudge", brush: "soft", size: 80, opacity: 0.7 });
    edit({
      type: "layer.field",
      id: live.activeLayerId,
      change: { field: "opacity", value: 0.5 },
      gesture: null,
    });
    edit({ type: "selection.set", polygon: [0, 0, 200, 0, 200, 200, 0, 200], mode: "new" });
    edit({
      type: "fill",
      x: 100,
      y: 180,
      color: [0, 0, 200],
      opacity: 1,
      tolerance: 20,
      expand: 1,
      allLayers: true,
    });
    edit({ type: "selection.deselect" });
    edit({ type: "paper", paper: [30, 40, 50] });
    live.beginTransform();
    const matrix = { a: 1, b: 0, c: 0, d: 1, e: 20, f: 10 };
    live.commitTransform(matrix);
    log.push({ type: "transform.commit", matrix });

    const rebuilt = new Painting(512, 512);
    for (const entry of decodeChunk(encodeChunk(log))) replayEdit(rebuilt, entry, null);
    expect(pixels(rebuilt)).toEqual(pixels(live));
  }, 30_000);
});
