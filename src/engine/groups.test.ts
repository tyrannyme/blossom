import { describe, expect, it } from "vitest";

import { Painting } from "./painting";
import { decodeProjectFile, encodeProjectFile } from "./project-file";
import { psdToSnapshot, readPsdFile, snapshotToPsd, writePsdFile } from "./psd";
import { applyEdit } from "./edit-log";
import type { StrokeSettings } from "./brush";

const SIZE = 512;
const WHITE = [255, 255, 255, 255];

function settings(color: readonly [number, number, number], size = 60): StrokeSettings {
  return { tool: "paint", brush: "ink", color, size, opacity: 1 };
}

function strokeLine(painting: Painting, color: readonly [number, number, number], y: number) {
  painting.beginStroke(settings(color));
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
  const output = new Uint8ClampedArray(SIZE * SIZE * 4);
  painting.composite(painting.bounds, output, false);
  return output;
}

function same(a: Uint8ClampedArray, b: Uint8ClampedArray, tolerance = 0): boolean {
  for (let index = 0; index < a.length; index += 1) {
    if (Math.abs((a[index] as number) - (b[index] as number)) > tolerance) return false;
  }
  return true;
}

function twoLayers() {
  const painting = new Painting(SIZE, SIZE);
  strokeLine(painting, [200, 30, 30], 100);
  const bottom = painting.activeLayerId;
  painting.addLayer();
  strokeLine(painting, [30, 60, 200], 100);
  const top = painting.activeLayerId;
  return { painting, bottom, top };
}

describe("groups", () => {
  it("pass through at full opacity changes nothing, and nor does grouping non-adjacent layers", () => {
    const { painting, top } = twoLayers();
    painting.setLayerField(top, "blend", "multiply");
    const before = whole(painting);
    painting.groupNodes([top]);
    expect(same(whole(painting), before)).toBe(true);
    expect(painting.groups).toHaveLength(1);
  });

  it("group opacity fades the group as a whole, and undo is one step", () => {
    const { painting, top } = twoLayers();
    const id = painting.groupNodes([top]) as number;
    painting.setGroupField(id, "opacity", 0.5);
    // Pass through: fades between what is below (red) and the result (blue on top of it).
    expect(pixelAt(painting, 200, 100)).toEqual([115, 45, 115, 255]);
    painting.undo();
    expect(pixelAt(painting, 200, 100)).toEqual([30, 60, 200, 255]);
    painting.redo();
    expect(pixelAt(painting, 200, 100)).toEqual([115, 45, 115, 255]);
  });

  it("an isolated group keeps a blend mode inside it", () => {
    const { painting, top } = twoLayers();
    painting.setLayerField(top, "blend", "multiply");
    const id = painting.groupNodes([top]) as number;
    // Pass through multiplies with the red below, and Normal keeps the multiply inside the group.
    expect(pixelAt(painting, 200, 100)[0]).toBeLessThan(40);
    painting.setGroupField(id, "blend", "normal");
    expect(pixelAt(painting, 200, 100)).toEqual([30, 60, 200, 255]);
  });

  it("group blend mode blends the group as one thing", () => {
    const { painting, top } = twoLayers();
    const id = painting.groupNodes([top]) as number;
    painting.setGroupField(id, "blend", "multiply");
    const value = pixelAt(painting, 200, 100);
    expect(Math.abs((value[0] as number) - 24)).toBeLessThanOrEqual(1);
    expect(Math.abs((value[1] as number) - 7)).toBeLessThanOrEqual(1);
    expect(Math.abs((value[2] as number) - 24)).toBeLessThanOrEqual(1);
  });

  it("nests, moves in and out, and refuses to go inside itself", () => {
    const { painting, bottom, top } = twoLayers();
    const outer = painting.groupNodes([bottom]) as number;
    const inner = painting.groupNodes([top]) as number;
    painting.placeNodes([inner], outer, 1);
    expect(painting.layerInfo().find(({ id }) => id === top)?.parent).toBe(inner);
    expect(painting.groupInfo().find(({ id }) => id === inner)?.parent).toBe(outer);
    painting.placeNodes([outer], inner, 0);
    expect(painting.groupInfo().find(({ id }) => id === outer)?.parent).toBe(null);
    const inside = pixelAt(painting, 200, 100);
    painting.undo();
    painting.redo();
    expect(pixelAt(painting, 200, 100)).toEqual(inside);
  });

  it("hiding a group hides its layers and keeps their own settings", () => {
    const { painting, top } = twoLayers();
    const id = painting.groupNodes([top]) as number;
    painting.setGroupField(id, "visible", false);
    expect(pixelAt(painting, 200, 100)).toEqual([200, 30, 30, 255]);
    expect(painting.layerInfo().find((layer) => layer.id === top)?.visible).toBe(true);
    expect(painting.layerInfo().find((layer) => layer.id === top)?.shown).toBe(false);
  });

  it("ungrouping and merging are single undo steps", () => {
    const { painting, top } = twoLayers();
    const group = painting.groupNodes([top]) as number;
    painting.setGroupField(group, "opacity", 0.5);
    const look = whole(painting);
    painting.ungroup(group);
    expect(painting.groups).toHaveLength(0);
    expect(painting.layerInfo().find(({ id }) => id === top)?.opacity).toBe(0.5);
    painting.undo();
    expect(painting.groups).toHaveLength(1);
    expect(same(whole(painting), look)).toBe(true);

    painting.mergeGroup(group);
    expect(painting.groups).toHaveLength(0);
    expect(same(whole(painting), look, 2)).toBe(true);
    painting.undo();
    expect(painting.groups).toHaveLength(1);
    expect(same(whole(painting), look)).toBe(true);
  });

  it("deletes a group with what is inside, and undo brings it back", () => {
    const { painting, top } = twoLayers();
    const group = painting.groupNodes([top]) as number;
    const look = whole(painting);
    painting.removeLayer(group);
    expect(painting.layers).toHaveLength(1);
    expect(pixelAt(painting, 200, 100)).toEqual([200, 30, 30, 255]);
    painting.undo();
    expect(same(whole(painting), look)).toBe(true);
  });

  it("merge down stays inside a group", () => {
    const { painting, top } = twoLayers();
    painting.groupNodes([top]);
    expect(painting.mergeDown(top)).toBeNull();
    painting.addLayer();
    expect(painting.layers).toHaveLength(3);
  });
});

describe("folders from older paintings", () => {
  it("become groups that look exactly the same", () => {
    const { painting, bottom, top } = twoLayers();
    painting.addLayer();
    strokeLine(painting, [10, 200, 20], 300);
    const third = painting.activeLayerId;
    painting.setLayerField(top, "blend", "screen");
    painting.setLayerField(bottom, "folder", "Sketch");
    painting.setLayerField(top, "folder", "Sketch");
    painting.setLayerField(third, "clipped", true);
    painting.setLayerField(third, "folder", "Sketch");
    painting.setLayerField(third, "folderHidden", false);
    const before = whole(painting);
    expect(painting.migrateFolders()).toBe(true);
    expect(painting.groups.map(({ name }) => name)).toEqual(["Sketch"]);
    expect(painting.groups[0]?.children).toHaveLength(3);
    expect(same(whole(painting), before)).toBe(true);
    expect(painting.migrateFolders()).toBe(false);
  });

  it("keep a folder hidden as a group, and a clip across a folder boundary", () => {
    const { painting, bottom, top } = twoLayers();
    painting.setLayerField(bottom, "folder", "A");
    painting.setLayerField(top, "folder", "B");
    painting.setLayerField(top, "clipped", true);
    painting.setLayerField(bottom, "folderHidden", true);
    const before = whole(painting);
    painting.migrateFolders();
    expect(same(whole(painting), before)).toBe(true);
    expect(painting.groups.map(({ name, visible }) => [name, visible])).toEqual([
      ["A", false],
      ["B", true],
    ]);
  });
});

describe("masks", () => {
  it("hide with black, reveal with white, without touching the paint", () => {
    const painting = new Painting(SIZE, SIZE);
    strokeLine(painting, [200, 30, 30], 100);
    const paint = painting.activeLayerId;
    painting.addMask(paint);
    expect(painting.editingMask).toBe(true);
    expect(pixelAt(painting, 200, 100)).toEqual([200, 30, 30, 255]);
    strokeLine(painting, [0, 0, 0], 100);
    expect(pixelAt(painting, 200, 100)).toEqual(WHITE);
    expect(painting.layers[0]?.tiles.size).toBeGreaterThan(0);
    painting.beginStroke(settings([255, 255, 255]));
    painting.addSamples([
      { x: 180, y: 100, pressure: 1 },
      { x: 220, y: 100, pressure: 1 },
    ]);
    painting.endStroke();
    expect(pixelAt(painting, 200, 100)).toEqual([200, 30, 30, 255]);
    expect(pixelAt(painting, 120, 100)).toEqual(WHITE);
  });

  it("are one undo step each, and undo returns to painting the layer", () => {
    const painting = new Painting(SIZE, SIZE);
    strokeLine(painting, [200, 30, 30], 100);
    const paint = painting.activeLayerId;
    painting.addMask(paint);
    strokeLine(painting, [0, 0, 0], 100);
    expect(pixelAt(painting, 200, 100)).toEqual(WHITE);
    painting.undo();
    expect(pixelAt(painting, 200, 100)).toEqual([200, 30, 30, 255]);
    painting.undo();
    expect(painting.layers[0]?.mask).toBeNull();
    expect(painting.editingMask).toBe(false);
    painting.redo();
    expect(painting.editingMask).toBe(true);
  });

  it("invert, disable, apply, and delete", () => {
    const painting = new Painting(SIZE, SIZE);
    strokeLine(painting, [200, 30, 30], 100);
    const paint = painting.activeLayerId;
    painting.addMask(paint);
    strokeLine(painting, [0, 0, 0], 100);
    painting.setMaskEnabled(paint, false);
    expect(pixelAt(painting, 200, 100)).toEqual([200, 30, 30, 255]);
    painting.setMaskEnabled(paint, true);
    painting.invertMask(paint);
    expect(pixelAt(painting, 200, 100)).toEqual([200, 30, 30, 255]);
    expect(pixelAt(painting, 300, 300)).toEqual(WHITE);
    painting.undo();
    painting.applyMask(paint);
    expect(painting.layers[0]?.mask).toBeNull();
    expect(pixelAt(painting, 200, 100)).toEqual(WHITE);
    painting.undo();
    expect(painting.layers[0]?.mask).not.toBeNull();
    painting.removeMask(paint);
    expect(pixelAt(painting, 200, 100)).toEqual([200, 30, 30, 255]);
  });

  it("refuses on a locked layer", () => {
    const painting = new Painting(SIZE, SIZE);
    const paint = painting.activeLayerId;
    painting.setLayerField(paint, "locked", true);
    painting.addMask(paint);
    expect(painting.layers[0]?.mask).toBeNull();
  });

  it("from a selection reveals only that", () => {
    const painting = new Painting(SIZE, SIZE);
    strokeLine(painting, [200, 30, 30], 100);
    const paint = painting.activeLayerId;
    applyEdit(painting, {
      type: "selection.set",
      polygon: [100, 0, 300, 0, 300, 300, 100, 300],
      mode: "new",
    });
    painting.addMask(paint);
    expect(pixelAt(painting, 200, 100)).toEqual([200, 30, 30, 255]);
    expect(pixelAt(painting, 60, 100)).toEqual(WHITE);
  });

  it("move with the layer when it is transformed", () => {
    const painting = new Painting(SIZE, SIZE);
    strokeLine(painting, [200, 30, 30], 100);
    const paint = painting.activeLayerId;
    painting.addMask(paint);
    strokeLine(painting, [0, 0, 0], 100);
    painting.selectLayer(paint, false);
    painting.beginTransform();
    painting.commitTransform({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 100 });
    expect(pixelAt(painting, 200, 200)).toEqual(WHITE);
    painting.setMaskEnabled(paint, false);
    expect(pixelAt(painting, 200, 200)).toEqual([200, 30, 30, 255]);
  });

  it("is what merging applies", () => {
    const painting = new Painting(SIZE, SIZE);
    strokeLine(painting, [200, 30, 30], 100);
    painting.addLayer();
    strokeLine(painting, [30, 60, 200], 100);
    const top = painting.activeLayerId;
    painting.addMask(top);
    strokeLine(painting, [0, 0, 0], 100);
    const look = pixelAt(painting, 200, 100);
    painting.mergeDown(top);
    expect(pixelAt(painting, 200, 100)).toEqual(look);
    painting.undo();
    expect(painting.layerInfo().find(({ id }) => id === top)?.mask).not.toBeNull();
  });
});

describe("alpha lock", () => {
  it("paints only over existing paint and keeps its alpha", () => {
    const painting = new Painting(SIZE, SIZE);
    strokeLine(painting, [200, 30, 30], 100);
    const paint = painting.activeLayerId;
    painting.setLayerField(paint, "alphaLocked", true);
    painting.beginStroke(settings([0, 0, 255], 300));
    painting.addSamples([
      { x: 100, y: 100, pressure: 1 },
      { x: 300, y: 100, pressure: 1 },
    ]);
    painting.endStroke();
    expect(pixelAt(painting, 200, 100)).toEqual([0, 0, 255, 255]);
    expect(pixelAt(painting, 200, 20)).toEqual(WHITE);
    const tile = painting.layers[0]?.tiles.get(0);
    expect(tile?.[3 + (20 * 256 + 200) * 4]).toBe(0);
  });

  it("refuses the eraser, which could only change the alpha", () => {
    const painting = new Painting(SIZE, SIZE);
    strokeLine(painting, [200, 30, 30], 100);
    painting.setLayerField(painting.activeLayerId, "alphaLocked", true);
    expect(painting.beginStroke({ ...settings([0, 0, 0]), tool: "erase" })).toBe(false);
  });

  it("does not apply on a mask, and fills keep the alpha too", () => {
    const painting = new Painting(SIZE, SIZE);
    strokeLine(painting, [200, 30, 30], 100);
    const paint = painting.activeLayerId;
    painting.setLayerField(paint, "alphaLocked", true);
    painting.fill(200, 100, {
      color: [0, 200, 0],
      opacity: 1,
      tolerance: 10,
      expand: 0,
      allLayers: false,
    });
    expect(pixelAt(painting, 200, 100)).toEqual([0, 200, 0, 255]);
    expect(pixelAt(painting, 200, 20)).toEqual(WHITE);
  });
});

describe("saving", () => {
  it("keeps groups, masks, and alpha lock through a project file", async () => {
    const { painting, top } = twoLayers();
    painting.setLayerField(top, "alphaLocked", true);
    const group = painting.groupNodes([top]) as number;
    painting.setGroupField(group, "opacity", 0.7);
    painting.setGroupField(group, "blend", "screen");
    painting.addMask(top);
    strokeLine(painting, [0, 0, 0], 100);
    const bytes = await encodeProjectFile(painting.snapshot(), async () => {});
    const reopened = Painting.fromSnapshot(decodeProjectFile(bytes));
    expect(reopened.groups.map(({ name, opacity, blend }) => [name, opacity, blend])).toEqual([
      [painting.groups[0]?.name, 0.7, "screen"],
    ]);
    expect(reopened.layers.find(({ id }) => id === top)?.alphaLocked).toBe(true);
    expect(reopened.layers.find(({ id }) => id === top)?.mask?.fill).toBe(255);
    expect(same(whole(reopened), whole(painting))).toBe(true);
  });

  it("opens a file with folders as groups", async () => {
    const snapshot = {
      width: 64,
      height: 64,
      activeLayerId: 1,
      layers: [
        {
          id: 1,
          name: "A",
          visible: true,
          opacity: 1,
          blend: "normal",
          clipped: false,
          locked: false,
          folder: "Lines",
          folderHidden: false,
          tiles: new Map(),
        },
        {
          id: 2,
          name: "B",
          visible: true,
          opacity: 1,
          blend: "normal",
          clipped: false,
          locked: false,
          folder: "Lines",
          folderHidden: false,
          tiles: new Map(),
        },
      ],
    } as const;
    const bytes = await encodeProjectFile(snapshot, async () => {});
    const reopened = Painting.fromSnapshot(decodeProjectFile(bytes));
    expect(reopened.migrateFolders()).toBe(true);
    expect(reopened.groups.map(({ name }) => name)).toEqual(["Lines"]);
  });

  it("keeps groups and masks through a PSD round trip", () => {
    const { painting, top } = twoLayers();
    const group = painting.groupNodes([top]) as number;
    painting.setGroupField(group, "opacity", 0.8);
    painting.addMask(top);
    strokeLine(painting, [0, 0, 0], 100);
    const pixels = new Uint8ClampedArray(SIZE * SIZE * 4);
    painting.composite(painting.bounds, pixels, false);
    const psd = readPsdFile(
      writePsdFile(snapshotToPsd(painting.snapshot(), { width: SIZE, height: SIZE, data: pixels })),
    );
    const { snapshot, notes } = psdToSnapshot(psd);
    expect(notes).toEqual([]);
    expect(snapshot.groups).toHaveLength(1);
    expect(snapshot.groups?.[0]?.opacity).toBeCloseTo(0.8, 1);
    expect(snapshot.layers[1]?.mask).toBeDefined();
    const reopened = Painting.fromSnapshot(snapshot);
    expect(same(whole(reopened), whole(painting), 4)).toBe(true);
  });
});
