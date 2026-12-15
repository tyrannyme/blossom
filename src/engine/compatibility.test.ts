import { inflateRawSync } from "node:zlib";

import { strToU8, unzipSync, zipSync } from "fflate";
import { describe, expect, it } from "vitest";

import {
  applyEdit,
  packBase,
  packBaseGently,
  captureBase,
  packTiles,
  packTilesGently,
  unpackBase,
  unpackTiles,
} from "./edit-log";
import {
  oldEncodeProjectFile,
  oldPackBase,
  oldPackTile,
  oldPackTiles,
  oldUnpackBase,
  oldUnpackTile,
  oldUnpackTiles,
} from "./old-codec.reference";
import { Painting } from "./painting";
import {
  decodeProjectFile,
  decodeProjectFileGenerally,
  encodeProjectFile,
  ProjectFileError,
  type DocumentSnapshot,
} from "./project-file";
import { random, tileOf } from "./test-tiles";
import { forgetPackedTiles, isPacked, packTile, unpackTile } from "./tile-codec";
import { TILE_BYTES, tileKey, type Tile, type TileMap } from "./tiles";

/**
 * What an earlier version wrote must open now, and what is written now must open in an earlier
 * version, for the autosave, for .blossom files, and for the timelapse log. The earlier version is
 * `old-codec.reference.ts`, kept as it was.
 */

const pause = () => Promise.resolve();
const bytesOf = (tile: Tile) => Buffer.from(tile.buffer, tile.byteOffset, tile.byteLength);

/** A painting of several layers, a group, and masks, holding every kind of tile there is. */
function painting(seed: number): Painting {
  const next = random(seed);
  const tiles = (count: number, offset: number): TileMap => {
    const map: TileMap = new Map();
    for (let index = 0; index < count; index += 1) {
      const key = tileKey(Math.floor(next() * 4), Math.floor(next() * 3));
      map.set(key, tileOf(offset + index, seed + index));
    }
    return map;
  };
  const snapshot: DocumentSnapshot = {
    width: 1024,
    height: 768,
    activeLayerId: 2,
    paper: [250, 240, 230],
    journal: [],
    layers: [1, 2, 3].map((id) => ({
      id,
      name: `Layer ${id}`,
      visible: id !== 3,
      opacity: 1 / id,
      blend: id === 2 ? "multiply" : "normal",
      clipped: id === 2,
      locked: false,
      alphaLocked: id === 3,
      mask: id === 1 ? null : { fill: id === 2 ? 0 : 255, enabled: true, tiles: tiles(2, 20 + id) },
      tiles: tiles(5, id * 3),
    })),
  };
  return Painting.fromSnapshot(snapshot);
}

function expectSame(actual: DocumentSnapshot, expected: DocumentSnapshot): void {
  const describeTiles = (map: TileMap) =>
    [...map].map(([key, tile]) => [key, bytesOf(tile).toString("base64")] as const);
  const plain = (snapshot: DocumentSnapshot) => ({
    ...snapshot,
    history: [...(snapshot.history ?? [])].map(([name, bytes]) => [
      name,
      Buffer.from(bytes).toString("base64"),
    ]),
    layers: snapshot.layers.map((layer) => ({
      ...layer,
      tiles: describeTiles(layer.tiles),
      mask:
        layer.mask === undefined || layer.mask === null
          ? null
          : { ...layer.mask, tiles: describeTiles(layer.mask.tiles) },
    })),
  });
  expect(plain(actual)).toEqual(plain(expected));
}

const history = [
  {
    name: "meta",
    read: async () => new TextEncoder().encode('{"enabled":true}').buffer as ArrayBuffer,
  },
  { name: "chunk:1", read: async () => new Uint8Array([1, 2, 3, 250]).buffer as ArrayBuffer },
  { name: "blob:7", read: async () => new Uint8Array(70000).fill(9).buffer as ArrayBuffer },
  { name: "blob:8", read: async () => undefined },
];

/** Where each entry's checksum is recorded in a zip's directory. */
function checksums(zip: Uint8Array): Map<string, number> {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  let end = zip.length - 22;
  while (view.getUint32(end, true) !== 0x06054b50) end -= 1;
  const found = new Map<string, number>();
  let at = view.getUint32(end + 16, true);
  for (let index = view.getUint16(end + 8, true); index > 0; index -= 1) {
    const nameSize = view.getUint16(at + 28, true);
    const name = Buffer.from(zip.subarray(at + 46, at + 46 + nameSize)).toString("latin1");
    found.set(name, view.getUint32(at + 16, true));
    at += 46 + nameSize + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
  }
  return found;
}

describe("the autosave's tiles", () => {
  it("reads what an earlier version stored, and is read by one", () => {
    forgetPackedTiles();
    for (let kind = 0; kind < 8; kind += 1) {
      for (let seed = 40; seed < 44; seed += 1) {
        const tile = tileOf(kind, seed);
        expect(bytesOf(unpackTile(oldPackTile(tile))).equals(bytesOf(tile))).toBe(true);
        expect(bytesOf(oldUnpackTile(packTile(tile).stream)).equals(bytesOf(tile))).toBe(true);
      }
    }
  });
});

describe(".blossom files", () => {
  it("written by an earlier version open the same as they did there", async () => {
    for (const seed of [1, 2, 3]) {
      const snapshot = painting(seed).snapshot();
      const file = await oldEncodeProjectFile(snapshot, pause, history);
      const opened = decodeProjectFile(file);
      expectSame(opened, decodeProjectFileGenerally(file));
      expect(opened.layers.map(({ tiles }) => tiles.size)).toEqual(
        snapshot.layers.map(({ tiles }) => tiles.size),
      );
      for (const [index, layer] of snapshot.layers.entries()) {
        for (const [key, tile] of layer.tiles) {
          const read = opened.layers[index]?.tiles.get(key) as Tile;
          expect(bytesOf(read).equals(bytesOf(tile))).toBe(true);
        }
      }
    }
  });

  it("written now open in an earlier version, byte for byte", async () => {
    for (const seed of [4, 5, 6]) {
      forgetPackedTiles();
      const snapshot = painting(seed).snapshot();
      const file = await encodeProjectFile(snapshot, pause, history);
      const before = await oldEncodeProjectFile(snapshot, pause, history);
      expectSame(decodeProjectFileGenerally(file), decodeProjectFileGenerally(before));
      expectSame(decodeProjectFile(file), decodeProjectFileGenerally(before));
      // Every tile carries a few bytes so it can be joined to others, which is all that shows on
      // tiles of noise that cannot be compressed at all.
      expect(file.length).toBeLessThan(before.length * 1.001);
    }
  });

  it("are ordinary zips, with the right checksum on every entry", async () => {
    forgetPackedTiles();
    const snapshot = painting(7).snapshot();
    const file = await encodeProjectFile(snapshot, pause, history);
    const contents = unzipSync(file);
    // A zip library writes its own checksums for the same contents, and they must agree.
    const expected = checksums(zipSync(contents, { level: 0 }));
    const actual = checksums(file);
    expect(actual.size).toBeGreaterThan(20);
    expect([...actual.keys()].sort()).toEqual([...expected.keys()].sort());
    for (const [name, checksum] of actual) expect(checksum, name).toBe(expected.get(name));
    // The same again once every tile's bytes come from memory instead of being compressed.
    const again = await encodeProjectFile(snapshot, pause, history);
    expect(
      Buffer.from(again.buffer).equals(Buffer.from(file.buffer)) || again.length === file.length,
    ).toBe(true);
    expectSame(decodeProjectFile(again), decodeProjectFile(file));
  });

  it("stop for breath only when a tile had to be compressed", async () => {
    forgetPackedTiles();
    const snapshot = painting(8).snapshot();
    const tiles = snapshot.layers.reduce(
      (sum, layer) => sum + layer.tiles.size + (layer.mask?.tiles.size ?? 0),
      0,
    );
    let pauses = 0;
    const counting = async () => {
      pauses += 1;
    };
    await encodeProjectFile(snapshot, counting);
    expect(pauses).toBe(tiles);
    pauses = 0;
    await encodeProjectFile(snapshot, counting);
    expect(pauses).toBe(0);
  });

  it("leave each opened tile ready to save again without compressing", async () => {
    forgetPackedTiles();
    const file = await oldEncodeProjectFile(painting(9).snapshot(), pause);
    forgetPackedTiles();
    const opened = decodeProjectFile(file);
    for (const layer of opened.layers) {
      for (const tile of [...layer.tiles.values(), ...(layer.mask?.tiles.values() ?? [])]) {
        expect(isPacked(tile)).toBe(true);
        const kept = packTile(tile).stream;
        expect(kept.buffer.byteLength).toBe(kept.length);
        expect(inflateRawSync(kept).equals(bytesOf(tile))).toBe(true);
      }
    }
    // Saved again, it is the same painting, and the file is exactly as an earlier version reads it.
    expectSame(decodeProjectFileGenerally(await encodeProjectFile(opened, pause)), {
      ...decodeProjectFileGenerally(file),
    });
  });

  it("start a log without compressing again, unless an earlier version wrote the file", async () => {
    const made = painting(13);
    for (const [encode, joinable] of [
      [encodeProjectFile, true],
      [oldEncodeProjectFile, false],
    ] as const) {
      forgetPackedTiles();
      const file = await encode(made.snapshot(), pause);
      forgetPackedTiles();
      const opened = Painting.fromSnapshot(decodeProjectFile(file));
      const tiles = opened.layers.flatMap((layer) => [...layer.tiles.values()]);
      const kept = tiles.map((tile) => packTile(tile));
      expect(kept.every((entry) => entry.joinable >= 0)).toBe(joinable);
      const base = packBase(opened);
      expect(tiles.every((tile, index) => packTile(tile) === kept[index])).toBe(joinable);
      expectSame(oldUnpackBase(base).snapshot(), opened.snapshot());
    }
  });

  it("open whatever kind of zip they are", async () => {
    const snapshot = painting(10).snapshot();
    const contents = unzipSync(await oldEncodeProjectFile(snapshot, pause, history));
    const expected = decodeProjectFileGenerally(zipSync(contents, { level: 0 }));
    for (const level of [0, 6, 9] as const) {
      expectSame(decodeProjectFile(zipSync(contents, { level })), expected);
    }
    // Entries nothing asked for, and one named twice, change nothing.
    const padded = zipSync({
      "notes.txt": strToU8("hello"),
      ...contents,
      extra: new Uint8Array(9),
    });
    expectSame(decodeProjectFile(padded), expected);
  });

  it("refuse a damaged file as an earlier version did", async () => {
    const file = await encodeProjectFile(painting(11).snapshot(), pause, history);
    for (const keep of [0, 10, file.length >> 1, file.length - 30]) {
      expect(() => decodeProjectFile(file.subarray(0, keep))).toThrow(ProjectFileError);
    }
    const next = random(11);
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const damaged = file.slice();
      const at = Math.floor(next() * damaged.length);
      damaged[at] = (damaged[at] as number) ^ (1 << Math.floor(next() * 8));
      let expected: DocumentSnapshot | null = null;
      try {
        expected = decodeProjectFileGenerally(damaged);
      } catch {
        expect(() => decodeProjectFile(damaged)).toThrow(ProjectFileError);
        continue;
      }
      // A flipped bit the old reader shrugged off must not stop the file opening now.
      expect(() => decodeProjectFile(damaged)).not.toThrow();
      expect(decodeProjectFile(damaged).layers.length).toBe(expected.layers.length);
    }
  });

  it("open a tile whose stream runs long the way an earlier version did", async () => {
    // An entry that claims one tile and inflates to more. The old reader kept the first tile's worth.
    const snapshot = painting(12).snapshot();
    const contents = unzipSync(await oldEncodeProjectFile(snapshot, pause));
    const name = Object.keys(contents).find((entry) => entry.endsWith(".rgba")) as string;
    const zipped = zipSync(contents, { level: 1 });
    const long = new Uint8Array(TILE_BYTES + 16);
    long.set(contents[name] as Uint8Array);
    const rezipped = zipSync({ ...contents, [name]: long }, { level: 1 });
    // The directory is made to claim one tile for it, as a damaged or hostile file could.
    const view = new DataView(rezipped.buffer);
    let end = rezipped.length - 22;
    while (view.getUint32(end, true) !== 0x06054b50) end -= 1;
    let at = view.getUint32(end + 16, true);
    for (let index = view.getUint16(end + 8, true); index > 0; index -= 1) {
      const nameSize = view.getUint16(at + 28, true);
      const entry = Buffer.from(rezipped.subarray(at + 46, at + 46 + nameSize)).toString("latin1");
      if (entry === name) view.setUint32(at + 24, TILE_BYTES, true);
      at += 46 + nameSize + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
    }
    expectSame(decodeProjectFile(rezipped), decodeProjectFileGenerally(rezipped));
    expectSame(decodeProjectFile(rezipped), decodeProjectFileGenerally(zipped));
  });
});

describe("the timelapse log's pictures", () => {
  function prepared(seed: number): Painting {
    const made = painting(seed);
    applyEdit(made, {
      type: "selection.set",
      polygon: [100, 80, 900, 120, 700, 700, 150, 500],
      mode: "new",
    });
    if (seed % 2 === 0) made.selectLayer(2, true);
    return made;
  }

  function expectSamePainting(actual: Painting, expected: Painting): void {
    expectSame(actual.snapshot(), expected.snapshot());
    expect(actual.editingMask).toBe(expected.editingMask);
    expect(actual.layerCounters).toEqual(expected.layerCounters);
    expect(actual.selection?.bounds).toEqual(expected.selection?.bounds);
    expect(
      Buffer.from(actual.selection?.mask ?? []).equals(Buffer.from(expected.selection?.mask ?? [])),
    ).toBe(true);
  }

  it("written by an earlier version are read the same", () => {
    for (const seed of [21, 22]) {
      const made = prepared(seed);
      const old = oldPackBase(made);
      expectSamePainting(unpackBase(old), oldUnpackBase(old));
      expectSamePainting(unpackBase(old), made);
    }
  });

  it("written now are read the same by an earlier version", () => {
    for (const seed of [23, 24]) {
      forgetPackedTiles();
      const made = prepared(seed);
      const packed = packBase(made);
      expectSamePainting(oldUnpackBase(packed), made);
      expectSamePainting(unpackBase(packed), made);
      expect(packed.length).toBeLessThanOrEqual(oldPackBase(made).length);
      // Packed again from memory, it is the same bytes.
      expect(Buffer.from(packBase(made)).equals(Buffer.from(packed))).toBe(true);
    }
  });

  it("come out the same whether packed in one go or between strokes", async () => {
    forgetPackedTiles();
    const made = prepared(25);
    const capture = captureBase(made);
    let pauses = 0;
    const gently = await packBaseGently(capture, async () => {
      pauses += 1;
    });
    expect(pauses).toBe(capture.tiles.length);
    expect(Buffer.from(gently).equals(Buffer.from(packBase(made)))).toBe(true);
    // What was captured is what is packed, whatever is painted while it waits.
    const later = captureBase(made);
    made.beginStroke({ tool: "paint", brush: "ink", color: [0, 0, 0], size: 300, opacity: 1 });
    made.addSamples([{ x: 300, y: 300, pressure: 1 }]);
    made.endStroke();
    const afterwards = await packBaseGently(later, pause);
    expect(Buffer.from(afterwards).equals(Buffer.from(gently))).toBe(true);
  });

  it("carry images both ways", async () => {
    forgetPackedTiles();
    const tiles: TileMap = new Map();
    for (let index = 0; index < 9; index += 1)
      tiles.set(tileKey(index, 3), tileOf(index, 60 + index));
    const same = (actual: TileMap) => {
      expect([...actual.keys()]).toEqual([...tiles.keys()]);
      for (const [key, tile] of tiles) {
        expect(bytesOf(actual.get(key) as Tile).equals(bytesOf(tile))).toBe(true);
      }
    };
    const packed = packTiles(tiles);
    same(unpackTiles(packed));
    same(oldUnpackTiles(packed));
    same(unpackTiles(oldPackTiles(tiles)));
    expect(Buffer.from(await packTilesGently(tiles, pause)).equals(Buffer.from(packed))).toBe(true);
    expect(unpackTiles(packTiles(new Map())).size).toBe(0);
    expect(oldUnpackTiles(packTiles(new Map())).size).toBe(0);
  });

  it("share one compressed copy of a tile with the autosave and with files", async () => {
    forgetPackedTiles();
    const made = painting(26);
    const every = made.layers.flatMap((layer) => [...layer.tiles.values()]);
    expect(every.some(isPacked)).toBe(false);
    packBase(made);
    expect(every.every(isPacked)).toBe(true);
    const kept = every.map((tile) => packTile(tile));
    await encodeProjectFile(made.snapshot(), pause);
    packBase(made);
    every.forEach((tile, index) => expect(packTile(tile)).toBe(kept[index]));
  });
});
