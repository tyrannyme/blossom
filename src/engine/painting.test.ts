import { describe, expect, it } from "vitest";

import { BLEND_MODES } from "./blend";
import type { StrokeSettings } from "./brush";
import { Painting } from "./painting";
import { tileOf } from "./test-tiles";
import { createTile, tileKey, tilesFromImage, type Tile, type TileMap } from "./tiles";

const BLACK_INK: StrokeSettings = {
  tool: "paint",
  brush: "ink",
  color: [0, 0, 0],
  size: 20,
  opacity: 1,
};

function pixels(
  painting: Painting,
  x = 0,
  y = 0,
  width = painting.width,
  height = painting.height,
) {
  const output = new Uint8ClampedArray(width * height * 4);
  painting.composite({ x, y, width, height }, output);
  return output;
}

function expectSame(actual: Uint8ClampedArray, expected: Uint8ClampedArray) {
  expect(Buffer.compare(Buffer.from(actual.buffer), Buffer.from(expected.buffer))).toBe(0);
}

function pixelAt(painting: Painting, x: number, y: number): number[] {
  return Array.from(pixels(painting, x, y, 1, 1));
}

function stroke(painting: Painting, settings: StrokeSettings, points: readonly number[][]) {
  expect(painting.beginStroke(settings)).toBe(true);
  painting.addSamples(points.map(([x, y]) => ({ x: x as number, y: y as number, pressure: 1 })));
  painting.endStroke();
}

describe("painting", () => {
  it("starts as white paper", () => {
    expect(pixelAt(new Painting(64, 64), 10, 10)).toEqual([255, 255, 255, 255]);
  });

  it("composites every pair of backdrop byte and source alpha like the plain loop", () => {
    const painting = new Painting(256, 256);
    const below = createTile();
    const above = createTile();
    const expected = createTile();
    for (let alpha = 0; alpha < 256; alpha += 1) {
      for (let color = 0; color < 256; color += 1) {
        const at = (alpha * 256 + color) * 4;
        below.set([color, 255 - color, color ^ 85, 255], at);
        // Include channels above alpha to check clamping and carries between adjacent bytes.
        above.set([alpha, alpha >> 1, color, alpha], at);
        for (let channel = 0; channel < 3; channel += 1) {
          const index = at + channel;
          expected[index] =
            alpha === 0
              ? (below[index] as number)
              : (above[index] as number) + (below[index] as number) * (1 - alpha / 255);
        }
        expected[at + 3] = 255;
      }
    }
    painting.layers[0]!.tiles.set(0, below);
    painting.addLayer();
    painting.layers[1]!.tiles.set(0, above);
    expectSame(pixels(painting), expected);
  });

  it("composites and merges repeated colors exactly like blending one pixel at a time", () => {
    for (const { id } of BLEND_MODES) {
      const render = (offset: number) => {
        const painting = new Painting(256, 256);
        painting.addLayer();
        const [lower, upper] = painting.layers;
        // Bands cross one another and tile rows. An unaligned tile forces the byte loop.
        const source = tileOf(2, 7);
        const top = new Uint8ClampedArray(new ArrayBuffer(source.length + offset), offset);
        top.set(source);
        lower!.tiles.set(0, tileOf(2, 13));
        upper!.tiles.set(0, top);
        upper!.blend = id;
        upper!.opacity = 0.75;
        lower!.opacity = 0.6;
        const composite = pixels(painting);
        // Mid-stroke, a crop is drawn straight into a buffer with a different stride.
        painting.beginStroke(BLACK_INK);
        const crop = pixels(painting, 11, 37, 207, 193);
        painting.cancelStroke();
        painting.mergeDown(upper!.id);
        return { composite, crop, merged: lower!.tiles.get(0)! };
      };
      const fast = render(0);
      const plain = render(1);
      expectSame(fast.composite, plain.composite);
      expectSame(fast.crop, plain.crop);
      expectSame(fast.merged, plain.merged);
    }
  });

  it("paints where the stroke goes and nowhere else", () => {
    const painting = new Painting(600, 600);
    stroke(painting, BLACK_INK, [
      [100, 100],
      [300, 100],
    ]);
    expect(pixelAt(painting, 200, 100)).toEqual([0, 0, 0, 255]);
    expect(pixelAt(painting, 200, 130)).toEqual([255, 255, 255, 255]);
  });

  it("paints a dot for a single sample", () => {
    const painting = new Painting(64, 64);
    stroke(painting, BLACK_INK, [[32, 32]]);
    expect(pixelAt(painting, 32, 32)).toEqual([0, 0, 0, 255]);
  });

  it("reaches the final sample when the stroke ends", () => {
    const painting = new Painting(600, 600);
    stroke(painting, BLACK_INK, [
      [100, 100],
      [200, 100],
      [400, 100],
    ]);
    expect(pixelAt(painting, 396, 100)).toEqual([0, 0, 0, 255]);
  });

  it("is continuous across a tile boundary", () => {
    const painting = new Painting(600, 600);
    stroke(painting, BLACK_INK, [
      [200, 100],
      [320, 100],
    ]);
    for (let x = 250; x < 262; x += 1) expect(pixelAt(painting, x, 100)).toEqual([0, 0, 0, 255]);
  });

  it("holds one flat opacity through a stroke that crosses itself", () => {
    const painting = new Painting(300, 300);
    stroke(painting, { ...BLACK_INK, opacity: 0.5 }, [
      [50, 150],
      [250, 150],
      [50, 150],
      [250, 150],
    ]);
    expect(pixelAt(painting, 150, 150)[0]).toBeCloseTo(127.5, -0.5);
  });

  it("makes pen pressure change the width", () => {
    const paint = (pressure: number) => {
      const painting = new Painting(300, 300);
      painting.beginStroke({ ...BLACK_INK, size: 40 });
      painting.addSamples([
        { x: 50, y: 150, pressure },
        { x: 250, y: 150, pressure },
      ]);
      painting.endStroke();
      return pixelAt(painting, 150, 162)[0];
    };
    expect(paint(1)).toBe(0);
    expect(paint(0.1)).toBe(255);
  });

  it("erases back to the paper", () => {
    const painting = new Painting(300, 300);
    stroke(painting, BLACK_INK, [
      [50, 150],
      [250, 150],
    ]);
    stroke(painting, { ...BLACK_INK, tool: "erase", size: 60 }, [
      [50, 150],
      [250, 150],
    ]);
    expect(pixelAt(painting, 150, 150)).toEqual([255, 255, 255, 255]);
    expect(painting.layers[0]?.tiles.size).toBe(0);
  });

  it("clips strokes at the document edge", () => {
    const painting = new Painting(64, 64);
    stroke(painting, BLACK_INK, [
      [-40, 32],
      [100, 32],
    ]);
    expect(pixelAt(painting, 0, 32)).toEqual([0, 0, 0, 255]);
    expect(pixelAt(painting, 63, 32)).toEqual([0, 0, 0, 255]);
  });

  it("refuses to paint on a hidden layer", () => {
    const painting = new Painting(64, 64);
    painting.setLayerField(painting.activeLayerId, "visible", false);
    expect(painting.beginStroke(BLACK_INK)).toBe(false);
  });
});

describe("history", () => {
  it("restores exact pixels through undo and redo", () => {
    const painting = new Painting(600, 600);
    stroke(painting, BLACK_INK, [
      [100, 100],
      [500, 400],
    ]);
    const first = pixels(painting);
    stroke(painting, { ...BLACK_INK, brush: "soft", color: [200, 30, 30], size: 90 }, [
      [100, 400],
      [500, 100],
    ]);
    const second = pixels(painting);

    painting.undo();
    expectSame(pixels(painting), first);
    painting.redo();
    expectSame(pixels(painting), second);
    painting.undo();
    painting.undo();
    expect(pixelAt(painting, 300, 250)).toEqual([255, 255, 255, 255]);
    expect(painting.canUndo).toBe(false);
  });

  it("does not let a later stroke mutate an earlier undo state", () => {
    const painting = new Painting(300, 300);
    stroke(painting, BLACK_INK, [[100, 100]]);
    const first = pixels(painting);
    stroke(painting, BLACK_INK, [[110, 100]]);
    painting.undo();
    expectSame(pixels(painting), first);
  });

  it("clears redo on a new edit", () => {
    const painting = new Painting(64, 64);
    stroke(painting, BLACK_INK, [[32, 32]]);
    painting.undo();
    stroke(painting, BLACK_INK, [[10, 10]]);
    expect(painting.canRedo).toBe(false);
  });

  it("restores a canceled stroke without a history entry", () => {
    const painting = new Painting(300, 300);
    const before = pixels(painting);
    painting.beginStroke(BLACK_INK);
    painting.addSamples([{ x: 100, y: 100, pressure: 1 }]);
    painting.cancelStroke();
    expectSame(pixels(painting), before);
    expect(painting.canUndo).toBe(false);
  });

  it("drops the oldest history when over budget and keeps the newest", () => {
    const painting = new Painting(300, 300, 400 * 1024);
    stroke(painting, BLACK_INK, [[50, 50]]);
    stroke(painting, BLACK_INK, [[60, 60]]);
    stroke(painting, BLACK_INK, [[70, 70]]);
    painting.undo();
    expect(painting.canUndo).toBe(false);
    expect(pixelAt(painting, 60, 60)).toEqual([0, 0, 0, 255]);
  });

  it("undoes layer add, remove, move, and field changes", () => {
    const painting = new Painting(64, 64);
    const firstId = painting.activeLayerId;
    painting.addLayer();
    const secondId = painting.activeLayerId;
    painting.moveLayer(secondId, 0);
    expect(painting.layers.map((layer) => layer.id)).toEqual([secondId, firstId]);
    painting.undo();
    expect(painting.layers.map((layer) => layer.id)).toEqual([firstId, secondId]);
    painting.removeLayer(secondId);
    expect(painting.layers).toHaveLength(1);
    painting.undo();
    expect(painting.activeLayerId).toBe(secondId);
    painting.setLayerField(firstId, "visible", false);
    painting.undo();
    expect(painting.layers[0]?.visible).toBe(true);
    painting.undo();
    expect(painting.layers).toHaveLength(1);
    expect(painting.activeLayerId).toBe(firstId);
  });

  it("merges one slider gesture into one undo step", () => {
    const painting = new Painting(64, 64);
    const id = painting.activeLayerId;
    painting.setLayerField(id, "opacity", 0.8, 7);
    painting.setLayerField(id, "opacity", 0.6, 7);
    painting.setLayerField(id, "opacity", 0.4, 7);
    painting.undo();
    expect(painting.layers[0]?.opacity).toBe(1);
    painting.redo();
    expect(painting.layers[0]?.opacity).toBe(0.4);
  });
});

describe("compositing", () => {
  it("applies order, visibility, and opacity", () => {
    const painting = new Painting(64, 64);
    const bottom = painting.activeLayerId;
    stroke(painting, { ...BLACK_INK, color: [255, 0, 0], size: 60 }, [[32, 32]]);
    painting.addLayer();
    const top = painting.activeLayerId;
    stroke(painting, { ...BLACK_INK, color: [0, 0, 255], size: 60 }, [[32, 32]]);
    expect(pixelAt(painting, 32, 32)).toEqual([0, 0, 255, 255]);

    painting.setLayerField(top, "opacity", 0.5);
    expect(pixelAt(painting, 32, 32)).toEqual([128, 0, 128, 255]);

    painting.setLayerField(top, "visible", false);
    expect(pixelAt(painting, 32, 32)).toEqual([255, 0, 0, 255]);

    painting.setLayerField(bottom, "visible", false);
    expect(pixelAt(painting, 32, 32)).toEqual([255, 255, 255, 255]);
  });
});

describe("proposals", () => {
  const edit = { x: 100, y: 100, width: 300, height: 300 };

  function proposalTiles() {
    const rgba = new Uint8ClampedArray(edit.width * edit.height * 4);
    for (let index = 0; index < rgba.length; index += 4) {
      rgba[index] = 0;
      rgba[index + 1] = 180;
      rgba[index + 2] = 40;
      rgba[index + 3] = 255;
    }
    return tilesFromImage(rgba, edit);
  }

  function painted() {
    const painting = new Painting(600, 600);
    stroke(painting, { ...BLACK_INK, size: 40 }, [
      [50, 250],
      [550, 250],
    ]);
    return painting;
  }

  it("composes identically before and after acceptance at any strength", () => {
    for (const opacity of [1, 0.73, 0.2]) {
      const painting = painted();
      painting.setProposal({ edit, tiles: proposalTiles(), opacity });
      const preview = pixels(painting);
      painting.acceptProposal();
      expectSame(pixels(painting), preview);
    }
  });

  it("is left out of the pixels captured for a model", () => {
    const painting = painted();
    const clean = pixels(painting);
    painting.setProposal({ edit, tiles: proposalTiles(), opacity: 1 });
    const capture = new Uint8ClampedArray(600 * 600 * 4);
    painting.composite(painting.bounds, capture, false);
    expectSame(capture, clean);
  });

  it("changes nothing outside the edit area", () => {
    const painting = painted();
    const before = pixels(painting);
    painting.setProposal({ edit, tiles: proposalTiles(), opacity: 1 });
    painting.acceptProposal();
    const after = pixels(painting);
    for (let y = 0; y < 600; y += 7) {
      for (let x = 0; x < 600; x += 7) {
        const inside = x >= 100 && x < 400 && y >= 100 && y < 400;
        const offset = (y * 600 + x) * 4;
        if (inside) expect(after[offset + 1]).toBe(180);
        else expect(after[offset]).toBe(before[offset]);
      }
    }
  });

  it("leaves the artist's layers intact and undoes in one step", () => {
    const painting = painted();
    const clean = pixels(painting);
    const source = painting.layers[0]?.tiles;
    const activeBefore = painting.activeLayerId;
    painting.setProposal({ edit, tiles: proposalTiles(), opacity: 1 });
    painting.acceptProposal();
    expect(painting.layers[0]?.tiles).toBe(source);
    painting.undo();
    expectSame(pixels(painting), clean);
    expect(painting.layers).toHaveLength(1);
    expect(painting.activeLayerId).toBe(activeBefore);
    expect(painting.proposal).toBeNull();
  });

  it("sends the next stroke above the accepted result", () => {
    const painting = painted();
    painting.setProposal({ edit, tiles: proposalTiles(), opacity: 1 });
    painting.acceptProposal();
    stroke(painting, { ...BLACK_INK, color: [10, 20, 30], size: 30 }, [
      [200, 200],
      [300, 200],
    ]);
    expect(pixelAt(painting, 250, 200)).toEqual([10, 20, 30, 255]);
    painting.undo();
    expect(pixelAt(painting, 250, 200)[1]).toBe(180);
  });

  it("reuses an empty top layer instead of stacking empty layers", () => {
    const painting = painted();
    painting.setProposal({ edit, tiles: proposalTiles(), opacity: 1 });
    painting.acceptProposal();
    expect(painting.layers).toHaveLength(3);
    painting.setProposal({ edit, tiles: proposalTiles(), opacity: 1 });
    painting.acceptProposal();
    expect(painting.layers).toHaveLength(4);
    expect(painting.layers.at(-1)?.tiles.size).toBe(0);
    expect(painting.layers.at(-1)?.id).toBe(painting.activeLayerId);
  });
});

describe("managing many layers", () => {
  const paintOn = (painting: Painting) => {
    expect(
      painting.beginStroke({
        tool: "paint",
        brush: "ink",
        color: [200, 0, 0],
        size: 40,
        opacity: 1,
      }),
    ).toBe(true);
    painting.addSamples([
      { x: 100, y: 100, pressure: 1 },
      { x: 140, y: 100, pressure: 1 },
    ]);
    painting.endStroke();
  };
  const three = () => {
    const painting = new Painting(256, 256);
    const first = painting.activeLayerId;
    painting.addLayer();
    const second = painting.activeLayerId;
    painting.addLayer();
    const third = painting.activeLayerId;
    return { painting, first, second, third };
  };
  const order = (painting: Painting) => painting.layers.map(({ id }) => id);

  it("arranges layers together, as logs from before groups do, as one undo step", () => {
    const { painting, first, second, third } = three();
    painting.arrangeLayers([first, third], 1, "Folder 1");
    expect(order(painting)).toEqual([second, first, third]);
    painting.undo();
    expect(order(painting)).toEqual([first, second, third]);
    painting.redo();
    expect(order(painting)).toEqual([second, first, third]);
  });

  it("deletes several as one undo step, and keeps a layer", () => {
    const { painting, first, second, third } = three();
    painting.removeLayers([first, third]);
    expect(order(painting)).toEqual([second]);
    painting.undo();
    expect(order(painting)).toEqual([first, second, third]);
  });

  it("merges several into the lowest, leaving layers between them alone", () => {
    const { painting, first, second, third } = three();
    painting.selectLayer(first);
    paintOn(painting);
    painting.selectLayer(third);
    paintOn(painting);
    painting.mergeLayers([first, third]);
    expect(order(painting)).toEqual([first, second]);
    painting.undo();
    expect(order(painting)).toEqual([first, second, third]);
  });

  it("refuses paint on a locked layer", () => {
    const painting = new Painting(256, 256);
    painting.setLayerField(painting.activeLayerId, "locked", true);
    expect(
      painting.beginStroke({ tool: "paint", brush: "ink", color: [0, 0, 0], size: 10, opacity: 1 }),
    ).toBe(false);
  });

  it("removes empty layers, and always leaves one", () => {
    const { painting, second } = three();
    painting.selectLayer(second);
    paintOn(painting);
    painting.removeEmptyLayers();
    expect(order(painting)).toEqual([second]);

    const empty = three().painting;
    empty.removeEmptyLayers();
    expect(empty.layers).toHaveLength(1);
  });

  it("turns white into transparency and keeps ink, as one undo step", () => {
    const painting = new Painting(256, 256);
    const id = painting.activeLayerId;
    const white = createTile().fill(255);
    const inked = white.slice();
    inked.set([20, 20, 20, 255], 0);
    (painting.layers[0] as { tiles: TileMap }).tiles = new Map([[tileKey(0, 0), inked]]);
    painting.whiteToTransparent(id);
    const tile = painting.layers[0]?.tiles.get(tileKey(0, 0)) as Tile;
    expect(tile[3]).toBeGreaterThan(230);
    expect(tile[7]).toBe(0);
    painting.undo();
    expect(painting.layers[0]?.tiles.get(tileKey(0, 0))).toBe(inked);
  });

  it("names an accepted suggestion after what was asked", () => {
    const painting = new Painting(256, 256);
    painting.setProposal({
      edit: { x: 0, y: 0, width: 16, height: 16 },
      tiles: new Map([[tileKey(0, 0), createTile().fill(255)]]),
      opacity: 1,
    });
    painting.acceptProposal("Finish her hair");
    expect(painting.layers.some(({ name }) => name === "Finish her hair")).toBe(true);
  });
});

describe("a painting's background", () => {
  const stroke = (painting: Painting, color: [number, number, number]) => {
    painting.beginStroke({ tool: "paint", brush: "ink", color, size: 60, opacity: 1 });
    painting.addSamples([
      { x: 60, y: 60, pressure: 1 },
      { x: 120, y: 60, pressure: 1 },
    ]);
    painting.endStroke();
  };
  const read = (painting: Painting, x: number, y: number) => {
    const output = new Uint8ClampedArray(4);
    painting.composite({ x, y, width: 1, height: 1 }, output, false);
    return [...output];
  };
  const clear = (painting: Painting, x: number, y: number) => {
    const output = new Uint8ClampedArray(painting.width * painting.height * 4);
    painting.compositeTransparent(output);
    return [...output.subarray((y * painting.width + x) * 4, (y * painting.width + x) * 4 + 4)];
  };

  it("composites over the chosen color", () => {
    const painting = new Painting(256, 256);
    painting.paper = [10, 20, 30];
    expect(read(painting, 200, 200)).toEqual([10, 20, 30, 255]);
  });

  it("has nothing under a transparent painting", () => {
    const painting = new Painting(256, 256);
    painting.paper = null;
    stroke(painting, [200, 0, 0]);
    expect(clear(painting, 200, 200)[3]).toBe(0);
    expect(clear(painting, 90, 60)).toEqual([200, 0, 0, 255]);
    expect(read(painting, 200, 200)).toEqual([255, 255, 255, 255]);
  });

  it("does not blend with paper that is not there", () => {
    const painting = new Painting(256, 256);
    painting.paper = null;
    painting.setLayerField(painting.activeLayerId, "blend", "multiply");
    stroke(painting, [200, 100, 50]);
    expect(clear(painting, 90, 60)).toEqual([200, 100, 50, 255]);
  });

  it("changes as one undo step", () => {
    const painting = new Painting(256, 256);
    painting.setPaper(null);
    expect(painting.paper).toBeNull();
    painting.undo();
    expect(painting.paper).toEqual([255, 255, 255]);
  });

  it("can be overridden for one composite without changing the painting", () => {
    const painting = new Painting(256, 256);
    const output = new Uint8ClampedArray(4);
    painting.composite({ x: 1, y: 1, width: 1, height: 1 }, output, false, [1, 2, 3]);
    expect([...output]).toEqual([1, 2, 3, 255]);
    expect(painting.paper).toEqual([255, 255, 255]);
  });

  it("keeps a bucket from mistaking white paint for empty canvas when transparent", () => {
    const painting = new Painting(256, 256);
    painting.paper = null;
    stroke(painting, [255, 255, 255]);
    painting.fill(200, 200, {
      color: [0, 0, 255],
      opacity: 1,
      tolerance: 10,
      expand: 0,
      allLayers: true,
    });
    expect(clear(painting, 200, 200)).toEqual([0, 0, 255, 255]);
    expect(clear(painting, 90, 60)).toEqual([255, 255, 255, 255]);
  });
});
