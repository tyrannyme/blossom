import type { Psd } from "ag-psd";
import { describe, expect, it } from "vitest";

import { Painting } from "./painting";
import { psdToSnapshot, readPsdFile, snapshotToPsd, writePsdFile } from "./psd";

const SIZE = 300;

function composite(painting: Painting): Uint8ClampedArray {
  const output = new Uint8ClampedArray(painting.width * painting.height * 4);
  painting.composite(painting.bounds, output);
  return output;
}

function roundTrip(painting: Painting): Psd {
  const pixels = composite(painting);
  const psd = snapshotToPsd(painting.snapshot(), {
    width: painting.width,
    height: painting.height,
    data: pixels,
  });
  return readPsdFile(writePsdFile(psd));
}

function paint(painting: Painting, color: [number, number, number], y: number, size = 60) {
  painting.beginStroke({ tool: "paint", brush: "ink", color, size, opacity: 1 });
  painting.addSamples([
    { x: 40, y, pressure: 1 },
    { x: 260, y, pressure: 1 },
  ]);
  painting.endStroke();
}

describe("PSD files", () => {
  it("keep what the painting looks like through a round trip", () => {
    const painting = new Painting(SIZE, SIZE);
    paint(painting, [200, 30, 30], 100);
    painting.addLayer();
    paint(painting, [30, 60, 200], 130);
    const top = painting.activeLayerId;
    painting.setLayerField(top, "opacity", 0.5);
    painting.setLayerField(top, "blend", "multiply");

    const before = composite(painting);
    const { snapshot, notes } = psdToSnapshot(roundTrip(painting));
    expect(notes).toEqual([]);
    const after = composite(Painting.fromSnapshot(snapshot));
    let worst = 0;
    for (let index = 0; index < before.length; index += 1) {
      worst = Math.max(worst, Math.abs((before[index] as number) - (after[index] as number)));
    }
    // Opacity is stored in 1/255 steps, and alpha is unpremultiplied and back again.
    expect(worst).toBeLessThanOrEqual(3);
  });

  it("keep names, order, visibility, blend modes, and clipping", () => {
    const painting = new Painting(SIZE, SIZE);
    paint(painting, [200, 30, 30], 100);
    painting.setLayerField(painting.activeLayerId, "name", "Base");
    for (const blend of ["screen", "overlay", "soft-light", "add", "luminosity"] as const) {
      painting.addLayer();
      painting.setLayerField(painting.activeLayerId, "blend", blend);
    }
    painting.setLayerField(painting.activeLayerId, "clipped", true);
    painting.setLayerField(painting.activeLayerId, "visible", false);
    const { snapshot } = psdToSnapshot(roundTrip(painting));
    expect(snapshot.layers.map(({ name }) => name)[0]).toBe("Base");
    expect(snapshot.layers.map(({ blend }) => blend)).toEqual([
      "normal",
      "screen",
      "overlay",
      "soft-light",
      "add",
      "luminosity",
    ]);
    const last = snapshot.layers.at(-1);
    expect(last?.clipped).toBe(true);
    expect(last?.visible).toBe(false);
  });

  it("keep groups as groups, with their own opacity, blend mode, and visibility", () => {
    const pixel = { width: 1, height: 1, data: new Uint8ClampedArray([9, 9, 9, 255]) };
    const { snapshot, notes } = psdToSnapshot({
      width: 4,
      height: 4,
      children: [
        {
          name: "Group",
          opacity: 0.5,
          hidden: true,
          children: [{ name: "Inside", opacity: 0.5, imageData: pixel, left: 1, top: 1 }],
        },
      ],
    });
    expect(snapshot.layers).toHaveLength(1);
    expect(snapshot.layers[0]).toMatchObject({ name: "Inside", opacity: 0.5, visible: true });
    expect(snapshot.groups).toHaveLength(1);
    expect(snapshot.groups?.[0]).toMatchObject({
      name: "Group",
      opacity: 0.5,
      visible: false,
      blend: "pass-through",
      children: [snapshot.layers[0]?.id],
    });
    expect(snapshot.root).toEqual([snapshot.groups?.[0]?.id]);
    expect(notes).not.toContain("groups were flattened");
  });

  it("keep pixel masks as masks, and say what it could not carry", () => {
    const image = {
      width: 2,
      height: 1,
      data: new Uint8ClampedArray([255, 0, 0, 255, 255, 0, 0, 255]),
    };
    const mask = { width: 1, height: 1, data: new Uint8ClampedArray([128, 128, 128, 255]) };
    const { snapshot, notes } = psdToSnapshot({
      width: 4,
      height: 4,
      children: [
        {
          name: "Masked",
          left: 0,
          top: 0,
          imageData: image,
          blendMode: "dissolve",
          mask: { left: 0, top: 0, right: 1, bottom: 1, defaultColor: 0, imageData: mask },
        },
        { name: "Tint", adjustment: { type: "brightness/contrast" } },
      ],
    });
    expect(snapshot.layers).toHaveLength(1);
    const layer = snapshot.layers[0];
    expect(layer?.tiles.get(0)?.[3]).toBe(255);
    expect(layer?.tiles.get(0)?.[7]).toBe(255);
    expect(layer?.mask).toMatchObject({ fill: 0, enabled: true });
    expect(layer?.mask?.tiles.get(0)?.[0]).toBe(128);
    expect(layer?.mask?.tiles.get(0)?.[4]).toBe(0);
    expect(snapshot.layers[0]?.blend).toBe("normal");
    expect(notes.join(" ")).toContain("dissolve");
    expect(notes.join(" ")).toContain("adjustment");
  });

  it("crop layers hanging off the canvas, and take a flattened file as one layer", () => {
    const image = { width: 3, height: 1, data: new Uint8ClampedArray(12).fill(255) };
    const off = psdToSnapshot({
      width: 2,
      height: 2,
      children: [{ left: -1, top: 0, imageData: image }],
    });
    const tile = off.snapshot.layers[0]?.tiles.get(0);
    expect(tile?.[3]).toBe(255);
    expect(tile?.[7]).toBe(255);
    expect(tile?.[11]).toBe(0);

    const flat = psdToSnapshot({ width: 3, height: 1, imageData: image });
    expect(flat.snapshot.layers).toHaveLength(1);
    expect(flat.notes.join(" ")).toContain("flattened");
    expect(psdToSnapshot({ width: 3, height: 1 }).snapshot.layers).toHaveLength(1);
  });

  it("read deeper files down to eight bits", () => {
    const deep = { width: 1, height: 1, data: new Uint16Array([65535, 0, 32896, 65535]) };
    const { snapshot } = psdToSnapshot({
      width: 1,
      height: 1,
      children: [{ left: 0, top: 0, imageData: deep }],
    });
    const tile = snapshot.layers[0]?.tiles.get(0);
    expect(tile?.[0]).toBe(255);
    expect(tile?.[1]).toBe(0);
    expect(tile?.[2]).toBe(128);
  });

  it("give an empty painting a valid file", () => {
    const painting = new Painting(SIZE, SIZE);
    const { snapshot } = psdToSnapshot(roundTrip(painting));
    expect(snapshot.width).toBe(SIZE);
    expect(snapshot.layers[0]?.tiles.size).toBe(0);
  });
});
