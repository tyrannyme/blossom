import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";

import type { StrokeSettings } from "./brush";
import { Painting } from "./painting";
import { decodeProjectFile, encodeProjectFile, ProjectFileError } from "./project-file";
import { TILE_BYTES, TILE_SIZE, tileKey, type Tile } from "./tiles";

const INK: StrokeSettings = {
  tool: "paint",
  brush: "ink",
  color: [10, 90, 200],
  size: 40,
  opacity: 0.8,
};
const pause = () => Promise.resolve();

function painted(): Painting {
  const painting = new Painting(1000, 700);
  painting.beginStroke(INK);
  painting.addSamples([
    { x: 40, y: 40, pressure: 1 },
    { x: 900, y: 600, pressure: 0.5 },
  ]);
  painting.endStroke();
  painting.addLayer();
  painting.setLayerField(painting.activeLayerId, "name", "Over");
  painting.setLayerField(painting.activeLayerId, "opacity", 0.4);
  painting.beginStroke({ ...INK, brush: "soft", color: [200, 20, 20], size: 200 });
  painting.addSamples([{ x: 500, y: 300, pressure: 1 }]);
  painting.endStroke();
  return painting;
}

function pixels(painting: Painting) {
  const output = new Uint8ClampedArray(painting.width * painting.height * 4);
  painting.composite(painting.bounds, output);
  return Buffer.from(output.buffer);
}

function manifest(overrides: object = {}) {
  return {
    format: "blossom",
    version: 1,
    colorMode: "srgb-rgba8-premultiplied",
    tileSize: 256,
    width: 512,
    height: 512,
    activeLayerId: 1,
    layers: [{ id: 1, name: "Layer", visible: true, opacity: 1, tiles: [] }],
    ...overrides,
  };
}

const archive = (value: unknown, extra: Record<string, Uint8Array> = {}) =>
  zipSync({ "manifest.json": strToU8(JSON.stringify(value)), ...extra });

function seeded(start: number): () => number {
  let state = start;
  return () => {
    state = (state * 16807) % 2147483647;
    return state / 2147483647;
  };
}

/** Thin soft lines on an empty tile. Tiles like these are what fflate's streaming deflate corrupted. */
function pencilLines(random: () => number): Tile {
  const tile = new Uint8ClampedArray(TILE_BYTES);
  const lines = 1 + Math.floor(random() * 14);
  for (let line = 0; line < lines; line += 1) {
    let x = random() * TILE_SIZE;
    let y = random() * TILE_SIZE;
    let heading = random() * Math.PI * 2;
    const width = 0.6 + random() * 2.4;
    const ink = [20 + random() * 40, 20 + random() * 40, 30 + random() * 50];
    const opacity = 0.25 + random() * 0.7;
    for (let step = 0; step < 500; step += 1) {
      heading += (random() - 0.5) * 0.12;
      x += Math.cos(heading) * 0.7;
      y += Math.sin(heading) * 0.7;
      const reach = Math.ceil(width + 1);
      for (let py = Math.floor(y) - reach; py <= Math.floor(y) + reach; py += 1) {
        for (let px = Math.floor(x) - reach; px <= Math.floor(x) + reach; px += 1) {
          if (px < 0 || py < 0 || px >= TILE_SIZE || py >= TILE_SIZE) continue;
          const cover = Math.max(0, Math.min(1, width - Math.hypot(px - x, py - y))) * opacity;
          if (cover <= 0) continue;
          const at = (py * TILE_SIZE + px) * 4;
          for (let channel = 0; channel < 3; channel += 1) {
            const before = tile[at + channel] as number;
            tile[at + channel] = before + ((ink[channel] as number) - before) * cover;
          }
          const alpha = (tile[at + 3] as number) / 255;
          tile[at + 3] = (alpha + cover * (1 - alpha)) * 255;
        }
      }
    }
  }
  return tile as Tile;
}

describe("project files", () => {
  it("round-trips every pixel and property exactly", async () => {
    const original = painted();
    const bytes = await encodeProjectFile(original.snapshot(), pause);
    const reopened = Painting.fromSnapshot(decodeProjectFile(bytes));
    expect(Buffer.compare(pixels(reopened), pixels(original))).toBe(0);
    expect(reopened.layerInfo()).toEqual(original.layerInfo());
    expect(reopened.activeLayerId).toBe(original.activeLayerId);
    expect([reopened.width, reopened.height]).toEqual([1000, 700]);
  });

  it("writes sketch-like tiles that can be read back", async () => {
    const side = 5120;
    const tiles = new Map<number, Tile>();
    const random = seeded(12345);
    for (let row = 0; row < side / TILE_SIZE; row += 1) {
      for (let column = 0; column < side / TILE_SIZE; column += 1) {
        tiles.set(tileKey(column, row), pencilLines(random));
      }
    }
    const layer = {
      id: 1,
      name: "Sketch",
      visible: true,
      opacity: 1,
      blend: "normal",
      clipped: false,
      locked: false,
      folder: null,
      tiles,
    } as const;
    const snapshot = { width: side, height: side, activeLayerId: 1, layers: [layer] };
    const reopened = decodeProjectFile(await encodeProjectFile(snapshot, pause));
    const restored = reopened.layers[0]?.tiles;
    expect(restored?.size).toBe(tiles.size);
    for (const [key, tile] of tiles) {
      expect(Buffer.compare(Buffer.from(restored?.get(key) as Tile), Buffer.from(tile))).toBe(0);
    }
  }, 30_000);

  it("keeps new layer ids distinct after reopening", async () => {
    const reopened = Painting.fromSnapshot(
      decodeProjectFile(await encodeProjectFile(painted().snapshot(), pause)),
    );
    reopened.addLayer();
    const ids = reopened.layers.map(({ id }) => id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("starts a reopened painting with no undo history", async () => {
    const reopened = Painting.fromSnapshot(
      decodeProjectFile(await encodeProjectFile(painted().snapshot(), pause)),
    );
    expect(reopened.canUndo).toBe(false);
  });

  it("captures committed work only, even mid-stroke", async () => {
    const painting = painted();
    const before = pixels(painting);
    painting.beginStroke({ ...INK, size: 300 });
    painting.addSamples([{ x: 500, y: 300, pressure: 1 }]);
    const reopened = Painting.fromSnapshot(
      decodeProjectFile(await encodeProjectFile(painting.snapshot(), pause)),
    );
    expect(Buffer.compare(pixels(reopened), before)).toBe(0);
  });

  it("is not changed by painting after the snapshot", async () => {
    const painting = painted();
    const before = pixels(painting);
    const snapshot = painting.snapshot();
    painting.beginStroke({ ...INK, size: 300 });
    painting.addSamples([{ x: 500, y: 300, pressure: 1 }]);
    painting.endStroke();
    const reopened = Painting.fromSnapshot(
      decodeProjectFile(await encodeProjectFile(snapshot, pause)),
    );
    expect(Buffer.compare(pixels(reopened), before)).toBe(0);
  });

  it("never includes an unaccepted suggestion", async () => {
    const painting = painted();
    const clean = pixels(painting);
    painting.setProposal({
      edit: { x: 0, y: 0, width: 256, height: 256 },
      tiles: new Map([[tileKey(0, 0), new Uint8ClampedArray(TILE_BYTES).fill(255) as Tile]]),
      opacity: 1,
    });
    const snapshot = painting.snapshot();
    const reopened = Painting.fromSnapshot(
      decodeProjectFile(await encodeProjectFile(snapshot, pause)),
    );
    expect(Buffer.compare(pixels(reopened), clean)).toBe(0);
  });

  const invalid: readonly (readonly [string, Uint8Array])[] = [
    ["random bytes", new Uint8Array([1, 2, 3, 4])],
    ["a zip without a manifest", zipSync({ "other.txt": strToU8("hello") })],
    ["a manifest that is not JSON", zipSync({ "manifest.json": strToU8("{oops") })],
    ["another format", archive(manifest({ format: "psd" }))],
    ["a huge document", archive(manifest({ width: 100000 }))],
    ["a missing active layer", archive(manifest({ activeLayerId: 9 }))],
    [
      "a bad opacity",
      archive(manifest({ layers: [{ id: 1, name: "", visible: true, opacity: 3, tiles: [] }] })),
    ],
    [
      "a duplicate layer id",
      archive(
        manifest({
          layers: [
            { id: 1, name: "", visible: true, opacity: 1, tiles: [] },
            { id: 1, name: "", visible: true, opacity: 1, tiles: [] },
          ],
        }),
      ),
    ],
    [
      "a tile outside the document",
      archive(
        manifest({
          layers: [{ id: 1, name: "", visible: true, opacity: 1, tiles: [tileKey(50, 0)] }],
        }),
      ),
    ],
    [
      "a missing tile",
      archive(manifest({ layers: [{ id: 1, name: "", visible: true, opacity: 1, tiles: [0] }] })),
    ],
    [
      "a short tile",
      archive(manifest({ layers: [{ id: 1, name: "", visible: true, opacity: 1, tiles: [0] }] }), {
        "layers/1/0.rgba": new Uint8Array(10),
      }),
    ],
  ];
  for (const [name, bytes] of invalid) {
    it(`rejects ${name}`, () => {
      expect(() => decodeProjectFile(bytes)).toThrow(ProjectFileError);
    });
  }

  it("explains a project from a newer version", () => {
    expect(() => decodeProjectFile(archive(manifest({ version: 2 })))).toThrow("newer version");
  });

  it("ignores files the manifest does not name", () => {
    const snapshot = decodeProjectFile(archive(manifest(), { "evil.bin": new Uint8Array(1024) }));
    expect(snapshot.layers[0]?.tiles.size).toBe(0);
  });
});

describe("a history inside a project file", () => {
  it("comes back under the same names", async () => {
    const parts = new Map([
      ["meta", new Uint8Array([1, 2, 3]).buffer],
      ["chunk:7", new Uint8Array([4, 5]).buffer],
    ]);
    const bytes = await encodeProjectFile(
      new Painting(64, 64).snapshot(),
      async () => {},
      [...parts].map(([name, value]) => ({ name, read: async () => value })),
    );
    const decoded = decodeProjectFile(bytes);
    expect([...(decoded.history?.keys() ?? [])].sort()).toEqual(["chunk:7", "meta"]);
    expect([...new Uint8Array(decoded.history?.get("chunk:7") as ArrayBuffer)]).toEqual([4, 5]);
  });

  it("is empty for a file saved without one", async () => {
    const bytes = await encodeProjectFile(new Painting(64, 64).snapshot(), async () => {});
    expect(decodeProjectFile(bytes).history?.size).toBe(0);
  });
});
