import { describe, expect, it } from "vitest";

import { applyEdit, packBase, replayEdit, unpackBase, type Edit } from "./edit-log";
import type { StrokeSettings } from "./brush";
import { Painting, type LayerId } from "./painting";
import type { DocumentSnapshot } from "./project-file";
import { selectionFromPolygon } from "./selection";
import { TILE_SIZE, tileKey, type TileMap } from "./tiles";

const SIZE = 512;
const INK: StrokeSettings = {
  tool: "paint",
  brush: "ink",
  color: [0, 0, 0],
  size: 60,
  opacity: 1,
};
const RED: StrokeSettings = { ...INK, color: [200, 30, 30] };

function line(painting: Painting, settings: StrokeSettings, y: number) {
  painting.beginStroke(settings);
  painting.addSamples([
    { x: 40, y, pressure: 1 },
    { x: 400, y, pressure: 1 },
  ]);
  painting.endStroke();
}

function pixelAt(painting: Painting, x: number, y: number): number[] {
  const output = new Uint8ClampedArray(4);
  painting.composite({ x, y, width: 1, height: 1 }, output, false);
  return [...output];
}

function whole(painting: Painting): Uint8ClampedArray {
  const output = new Uint8ClampedArray(painting.width * painting.height * 4);
  painting.composite(painting.bounds, output, false);
  return output;
}

function equal(a: Uint8ClampedArray, b: Uint8ClampedArray): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function valueIn(tiles: TileMap, fill: number, x: number, y: number): number {
  const column = Math.floor(x / TILE_SIZE);
  const row = Math.floor(y / TILE_SIZE);
  const tile = tiles.get(tileKey(column, row));
  if (tile === undefined) return fill;
  return tile[((y - row * TILE_SIZE) * TILE_SIZE + x - column * TILE_SIZE) * 4] as number;
}

function maskAt(snapshot: DocumentSnapshot, id: LayerId, x: number, y: number): number {
  const mask = snapshot.layers.find((layer) => layer.id === id)?.mask;
  if (mask === undefined || mask === null) throw new Error("no mask");
  return valueIn(mask.tiles, mask.fill, x, y);
}

function alphaAt(snapshot: DocumentSnapshot, id: LayerId, x: number, y: number): number {
  const tiles = snapshot.layers.find((layer) => layer.id === id)?.tiles as TileMap;
  const column = Math.floor(x / TILE_SIZE);
  const row = Math.floor(y / TILE_SIZE);
  const tile = tiles.get(tileKey(column, row));
  if (tile === undefined) return 0;
  return tile[((y - row * TILE_SIZE) * TILE_SIZE + x - column * TILE_SIZE) * 4 + 3] as number;
}

/** A red line in a group, with a mask stroked through its middle, as a single row of paint. */
function maskedInGroup() {
  const painting = new Painting(SIZE, SIZE);
  line(painting, RED, 200);
  const id = painting.activeLayerId;
  const group = painting.groupNodes([id]);
  if (group === null) throw new Error("no group");
  painting.addMask(id);
  painting.beginStroke(INK);
  painting.addSamples([
    { x: 200, y: 160, pressure: 1 },
    { x: 200, y: 240, pressure: 1 },
  ]);
  painting.endStroke();
  return { painting, id, group };
}

describe("a change of canvas size, with masks and groups", () => {
  it("moves a masked layer in a group by whole pixels, keeping fill everywhere new", () => {
    const { painting, id } = maskedInGroup();
    const before = painting.snapshot();
    expect(maskAt(before, id, 200, 200)).toBe(0);
    painting.resizeCanvas(600, 560, 13, 7);
    const after = painting.snapshot();
    expect(maskAt(after, id, 213, 207)).toBe(0);
    expect(alphaAt(after, id, 313, 207)).toBeGreaterThan(0);
    // Fill reaches past the old edges and into the parts of tiles the move only partly covered.
    expect(maskAt(after, id, 550, 500)).toBe(255);
    expect(maskAt(after, id, 5, 200)).toBe(255);
    expect(maskAt(after, id, 300, 207)).toBe(255);
    expect(painting.groupInfo()[0]?.children).toEqual([id]);
    expect(whole(painting)).toHaveLength(600 * 560 * 4);
    expect(pixelAt(painting, 213, 207)).toEqual([255, 255, 255, 255]);
    expect(pixelAt(painting, 313, 207).slice(0, 3)).toEqual([200, 30, 30]);
  });

  it("keeps a mask with a hidden fill hidden wherever nothing was revealed", () => {
    const painting = new Painting(SIZE, SIZE);
    line(painting, RED, 200);
    const id = painting.activeLayerId;
    painting.setSelection(
      selectionFromPolygon([100, 150, 300, 150, 300, 250, 100, 250], SIZE, SIZE),
    );
    painting.addMask(id);
    painting.setSelection(null);
    painting.resizeCanvas(700, 700, 50, 40);
    const after = painting.snapshot();
    expect(maskAt(after, id, 300, 240)).toBe(255);
    expect(maskAt(after, id, 60, 240)).toBe(0);
    expect(maskAt(after, id, 650, 650)).toBe(0);
    expect(pixelAt(painting, 300, 240).slice(0, 3)).toEqual([200, 30, 30]);
    expect(pixelAt(painting, 60, 240).slice(0, 3)).toEqual([255, 255, 255]);
  });

  it("resamples a mask and stays sparse where it is unpainted", () => {
    const { painting, id } = maskedInGroup();
    painting.scaleCanvas(SIZE * 2, SIZE * 2, true);
    const after = painting.snapshot();
    expect(maskAt(after, id, 400, 400)).toBe(0);
    expect(maskAt(after, id, 800, 400)).toBe(255);
    const mask = after.layers.find((layer) => layer.id === id)?.mask;
    const rows = Math.ceil((SIZE * 2) / TILE_SIZE);
    expect(mask?.tiles.size).toBeLessThan(rows * rows);
    expect(pixelAt(painting, 400, 400)).toEqual([255, 255, 255, 255]);
    expect(pixelAt(painting, 700, 400).slice(0, 3)).toEqual([200, 30, 30]);
  });

  it("scales nearest-neighbor without inventing mask values", () => {
    const { painting, id } = maskedInGroup();
    painting.scaleCanvas(SIZE * 2, SIZE * 2, false);
    const after = painting.snapshot();
    expect([0, 255]).toContain(maskAt(after, id, 400, 400));
    expect(maskAt(after, id, 400, 400)).toBe(0);
  });

  it("is one undo step and brings tiles, masks, fill and groups back exactly", () => {
    const { painting, id, group } = maskedInGroup();
    const pictures: Uint8ClampedArray[] = [];
    const snapshots: DocumentSnapshot[] = [];
    const note = () => {
      pictures.push(whole(painting));
      snapshots.push(painting.snapshot());
    };
    note();
    painting.resizeCanvas(300, 280, -50, -20);
    note();
    painting.scaleCanvas(600, 560, true);
    note();
    painting.undo();
    expect(painting.width).toBe(300);
    expect(equal(whole(painting), pictures[1] as Uint8ClampedArray)).toBe(true);
    painting.undo();
    expect(painting.width).toBe(SIZE);
    expect(equal(whole(painting), pictures[0] as Uint8ClampedArray)).toBe(true);
    expect(maskAt(painting.snapshot(), id, 200, 200)).toBe(0);
    expect(painting.groupInfo()[0]?.id).toBe(group);
    painting.redo();
    painting.redo();
    expect(painting.width).toBe(600);
    expect(equal(whole(painting), pictures[2] as Uint8ClampedArray)).toBe(true);
  });

  it("undoes through the mask's whole life without losing or reviving strokes", () => {
    const painting = new Painting(SIZE, SIZE);
    line(painting, RED, 200);
    const id = painting.activeLayerId;
    const stages = [whole(painting)];
    painting.addMask(id);
    stages.push(whole(painting));
    painting.beginStroke(INK);
    painting.addSamples([
      { x: 200, y: 160, pressure: 1 },
      { x: 200, y: 240, pressure: 1 },
    ]);
    painting.endStroke();
    stages.push(whole(painting));
    painting.resizeCanvas(SIZE + 30, SIZE + 20, 15, 10);
    stages.push(whole(painting));
    painting.setMaskEnabled(id, false);
    stages.push(whole(painting));
    painting.scaleCanvas(SIZE, SIZE, false);
    stages.push(whole(painting));
    for (let index = stages.length - 2; index >= 0; index -= 1) {
      painting.undo();
      expect(equal(whole(painting), stages[index] as Uint8ClampedArray)).toBe(true);
    }
    for (let index = 1; index < stages.length; index += 1) {
      painting.redo();
      expect(equal(whole(painting), stages[index] as Uint8ClampedArray)).toBe(true);
    }
  });
});

describe("adjusting a layer", () => {
  const hue = { kind: "hsl", hue: 120, saturation: 0, lightness: 0 } as const;

  it("changes paint inside a group, under its mask, as one undo step", () => {
    const { painting, id } = maskedInGroup();
    painting.selectLayer(id, false);
    const before = whole(painting);
    expect(painting.adjustLayer(id, hue)).not.toBeNull();
    const after = pixelAt(painting, 313, 200);
    expect(after[1]).toBeGreaterThan(after[0] as number);
    expect(pixelAt(painting, 200, 200)).toEqual([255, 255, 255, 255]);
    expect(maskAt(painting.snapshot(), id, 200, 200)).toBe(0);
    painting.undo();
    expect(equal(whole(painting), before)).toBe(true);
  });

  it("refuses while the mask is what brushes land on, and changes nothing", () => {
    const { painting, id } = maskedInGroup();
    expect(painting.editingMask).toBe(true);
    const before = whole(painting);
    const canUndoBefore = painting.canUndo;
    expect(painting.adjustLayer(id, hue)).toBeNull();
    expect(equal(whole(painting), before)).toBe(true);
    expect(painting.canUndo).toBe(canUndoBefore);
    painting.selectLayer(id, false);
    expect(painting.adjustLayer(id, hue)).not.toBeNull();
  });

  it("refuses layers hidden or locked by a group", () => {
    const { painting, id, group } = maskedInGroup();
    painting.selectLayer(id, false);
    const before = whole(painting);
    painting.setGroupField(group, "locked", true);
    expect(painting.adjustLayer(id, hue)).toBeNull();
    painting.setGroupField(group, "locked", false);
    painting.setGroupField(group, "visible", false);
    expect(painting.adjustLayer(id, hue)).toBeNull();
    painting.setGroupField(group, "visible", true);
    expect(equal(whole(painting), before)).toBe(true);
    expect(painting.adjustLayer(id, hue)).not.toBeNull();
  });

  it("blurs an alpha-locked layer without changing its shape", () => {
    const painting = new Painting(SIZE, SIZE);
    line(painting, RED, 200);
    const id = painting.activeLayerId;
    painting.setLayerField(id, "alphaLocked", true);
    const before = painting.snapshot();
    expect(painting.adjustLayer(id, { kind: "blur", radius: 8 })).not.toBeNull();
    const after = painting.snapshot();
    for (const y of [150, 170, 199, 200, 201, 235, 260]) {
      for (const x of [20, 40, 41, 200, 400, 430]) {
        expect(alphaAt(after, id, x, y)).toBe(alphaAt(before, id, x, y));
      }
    }
  });

  it("still blurs past the paint when alpha is not locked", () => {
    const painting = new Painting(SIZE, SIZE);
    line(painting, RED, 200);
    const id = painting.activeLayerId;
    const before = painting.snapshot();
    painting.adjustLayer(id, { kind: "blur", radius: 8 });
    expect(alphaAt(before, id, 200, 240)).toBe(0);
    expect(alphaAt(painting.snapshot(), id, 200, 240)).toBeGreaterThan(0);
  });

  it("previews on a layer at any depth, and only that layer", () => {
    const { painting, id } = maskedInGroup();
    painting.selectLayer(id, false);
    painting.addLayer();
    const preview = { layerId: id, adjustment: hue, tiles: null };
    const stack = painting.compositeStack(false, preview);
    const layers = stack.flatMap((node) => (node.kind === "layer" ? [node] : node.children));
    const adjusted = layers.filter((node) => node.kind === "layer" && node.adjust !== undefined);
    expect(adjusted).toHaveLength(1);
    expect(adjusted[0]?.kind === "layer" && adjusted[0].mask !== null).toBe(true);
  });
});

describe("replay across a change of size", () => {
  const FILL = {
    color: [200, 30, 30],
    opacity: 1,
    tolerance: 16,
    expand: 0,
    allLayers: false,
  } as const;

  function run(painting: Painting, edits: readonly Edit[]): void {
    for (const edit of edits) replayEdit(painting, edit, null);
  }

  it("repaints a size change in the middle of a log, with masks, groups and undo", () => {
    const live = new Painting(SIZE, SIZE);
    const id = live.activeLayerId;
    const base = unpackBase(packBase(live));
    const edits: Edit[] = [
      { type: "fill", x: 100, y: 100, ...FILL },
      { type: "group.create", ids: [id], name: "Figure" },
      { type: "mask.add", id },
      { type: "layer.select", id, mask: false },
      {
        type: "layer.adjust",
        id,
        adjustment: {
          kind: "levels",
          black: 10,
          gamma: 1.2,
          white: 240,
          outputBlack: 0,
          outputWhite: 255,
        },
      },
      { type: "canvas.size", width: 700, height: 650, offsetX: 31, offsetY: 17 },
      { type: "layer.select", id, mask: true },
      { type: "undo" },
      { type: "redo" },
      { type: "layer.select", id, mask: false },
      { type: "canvas.scale", width: 350, height: 325, smooth: true },
      { type: "layer.adjust", id, adjustment: { kind: "blur", radius: 3 } },
      { type: "undo" },
    ];
    run(live, edits);
    run(base, edits);
    expect(base.width).toBe(350);
    expect(equal(whole(base), whole(live))).toBe(true);
    expect(base.groupInfo()).toEqual(live.groupInfo());
  });

  it("resumes from a rebase with the selection and mask target it was paused on", () => {
    const live = new Painting(SIZE, SIZE);
    const id = live.activeLayerId;
    live.setSelection(selectionFromPolygon([100, 100, 300, 100, 300, 300, 100, 300], SIZE, SIZE));
    live.addMask(id);
    expect(live.editingMask).toBe(true);
    const rebased = unpackBase(packBase(live));
    expect(rebased.editingMask).toBe(true);
    expect(rebased.selection?.bounds).toEqual(live.selection?.bounds);
    expect(rebased.selection?.mask).toEqual(live.selection?.mask);
    const edits: Edit[] = [
      { type: "fill", x: 150, y: 150, ...FILL, color: [0, 0, 0] },
      { type: "canvas.size", width: 400, height: 400, offsetX: -20, offsetY: -20 },
      {
        type: "layer.adjust",
        id,
        adjustment: { kind: "hsl", hue: 40, saturation: 0, lightness: 0 },
      },
    ];
    run(live, edits);
    run(rebased, edits);
    expect(equal(whole(rebased), whole(live))).toBe(true);
    expect(rebased.snapshot().layers[0]?.mask?.fill).toBe(live.snapshot().layers[0]?.mask?.fill);
  });

  it("turns folders into groups, at the same point, and a later resize still matches", () => {
    const original = new Painting(SIZE, SIZE);
    const id = original.activeLayerId;
    original.setLayerField(id, "folder", "Sketch");
    const counter = original.layerCounters.nextLayerId;
    const live = Painting.fromSnapshot(original.snapshot());
    live.layerCounters = original.layerCounters;
    live.migrateFolders();
    const base = unpackBase(packBase(original));
    const edits: Edit[] = [
      { type: "fill", x: 40, y: 40, ...FILL },
      { type: "canvas.size", width: 640, height: 480, offsetX: 3, offsetY: 3 },
    ];
    replayEdit(base, { type: "layers.migrate", nextLayerId: counter }, null);
    run(live, edits);
    run(base, edits);
    expect(equal(whole(base), whole(live))).toBe(true);
    expect(base.groupInfo().map(({ name }) => name)).toEqual(["Sketch"]);
    expect(base.width).toBe(640);
  });

  it("changes the log's applyEdit size even through undo", () => {
    const live = new Painting(SIZE, SIZE);
    applyEdit(live, { type: "canvas.size", width: 400, height: 400, offsetX: 0, offsetY: 0 });
    expect(applyEdit(live, { type: "undo" })).not.toBeNull();
    expect(live.width).toBe(SIZE);
  });
});
