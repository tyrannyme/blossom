import { deflateRawSync, inflateRawSync } from "node:zlib";

import { deflateSync, inflateSync, zipSync } from "fflate";
import { describe, expect, it } from "vitest";

import { deflatePixels } from "./pixel-deflate";
import { InflateError, inflateInto } from "./pixel-inflate";
import {
  crc32,
  createTileReader,
  forgetPackedTiles,
  isPacked,
  joinDeflate,
  packPiece,
  packTile,
  packTilePiece,
  readTile,
  tileChecksum,
  unpackTile,
} from "./tile-codec";
import { random, tileOf } from "./test-tiles";
import { TILE_BYTES, type Tile } from "./tiles";

const bytesOf = (tile: Tile) => new Uint8Array(tile.buffer);

function complete(body: Uint8Array): Uint8Array<ArrayBuffer> {
  return joinDeflate([body]);
}

/** Level 1 in one go, as every version before this one compressed a tile. */
const oldPack = (tile: Tile) => deflateSync(bytesOf(tile), { level: 1 });

describe("the pixel encoder", () => {
  it("writes streams that every inflater reads back exactly", () => {
    for (let kind = 0; kind < 8; kind += 1) {
      for (let seed = 1; seed <= 6; seed += 1) {
        const tile = tileOf(kind, seed);
        const stream = complete(deflatePixels(bytesOf(tile)));
        expect(Buffer.compare(inflateRawSync(stream), bytesOf(tile)), `zlib ${kind}/${seed}`).toBe(
          0,
        );
        expect(Buffer.compare(inflateSync(stream), bytesOf(tile)), `fflate ${kind}/${seed}`).toBe(
          0,
        );
        const mine = new Uint8Array(TILE_BYTES);
        expect(inflateInto(stream, mine)).toBe(TILE_BYTES);
        expect(Buffer.compare(mine, bytesOf(tile)), `own ${kind}/${seed}`).toBe(0);
      }
    }
  });

  it("handles any length, any content, and any alignment", () => {
    const next = random(99);
    const sizes = [
      0, 1, 2, 3, 4, 5, 7, 8, 9, 255, 258, 259, 260, 261, 1023, 1024, 4099, 70000, 200001,
    ];
    for (const size of sizes) {
      for (let style = 0; style < 5; style += 1) {
        const backing = new Uint8Array(size + 3);
        const bytes = backing.subarray(style % 4, (style % 4) + size);
        for (let at = 0; at < size; at += 1) {
          bytes[at] =
            style === 0
              ? 0
              : style === 1
                ? Math.floor(next() * 256)
                : style === 2
                  ? (at >> 2) % 3
                  : style === 3
                    ? Math.floor(next() * 3) * 80
                    : at % 7 < 4
                      ? 200
                      : Math.floor(next() * 2);
        }
        const stream = complete(deflatePixels(bytes));
        expect(Buffer.compare(inflateRawSync(stream), bytes), `zlib ${size}/${style}`).toBe(0);
        expect(Buffer.compare(inflateSync(stream), bytes), `fflate ${size}/${style}`).toBe(0);
      }
    }
  });

  it("survives distributions that would need codes longer than DEFLATE allows", () => {
    // Fibonacci counts make the deepest possible Huffman tree.
    const counts = [1, 1];
    while (counts.length < 30) counts.push((counts.at(-1) as number) + (counts.at(-2) as number));
    const total = counts.reduce((sum, count) => sum + count, 0);
    const bytes = new Uint8Array(total);
    const next = random(5);
    let at = 0;
    counts.forEach((count, value) => {
      for (let index = 0; index < count; index += 1) bytes[at++] = value * 8 + 1;
    });
    // Shuffled, so that almost nothing repeats and nearly every byte is a literal.
    for (let index = total - 1; index > 0; index -= 1) {
      const other = Math.floor(next() * (index + 1));
      const kept = bytes[index] as number;
      bytes[index] = bytes[other] as number;
      bytes[other] = kept;
    }
    const stream = complete(deflatePixels(bytes));
    expect(Buffer.compare(inflateRawSync(stream), bytes)).toBe(0);
    expect(Buffer.compare(inflateSync(stream), bytes)).toBe(0);
  });

  it("is no larger than level 1 was on tiles a painting really holds", () => {
    let before = 0;
    let after = 0;
    for (let kind = 0; kind < 8; kind += 1) {
      for (let seed = 1; seed <= 4; seed += 1) {
        const tile = tileOf(kind, seed);
        before += oldPack(tile).length;
        after += packTile(tile).stream.length;
      }
    }
    expect(after).toBeLessThanOrEqual(before);
  });

  it("joins pieces compressed apart into one stream", () => {
    const tiles = [tileOf(2, 1), tileOf(0, 1), tileOf(4, 2), tileOf(3, 3), tileOf(1, 4)];
    const header = new TextEncoder().encode(JSON.stringify({ keys: [1, 2, 3], name: "héllo" }));
    const tail = new Uint8Array(1001).fill(255);
    const joined = joinDeflate([
      packPiece(header),
      ...tiles.map(packTilePiece),
      packPiece(tail),
      packPiece(new Uint8Array(0)),
    ]);
    const expected = Buffer.concat([header, ...tiles.map(bytesOf), tail]);
    expect(Buffer.compare(inflateRawSync(joined), expected)).toBe(0);
    expect(Buffer.compare(inflateSync(joined), expected)).toBe(0);
  });
});

describe("the tile inflater", () => {
  it("reads what zlib and fflate write at every level", () => {
    for (let kind = 0; kind < 8; kind += 1) {
      const tile = tileOf(kind, 11);
      const streams = [
        ...[0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((level) => deflateRawSync(bytesOf(tile), { level })),
        ...([0, 1, 3, 6, 9] as const).map((level) => deflateSync(bytesOf(tile), { level })),
        // Fixed codes, which only tiny inputs get from most encoders.
        deflateRawSync(bytesOf(tile), { strategy: 4 }),
        // Huffman only and run-length only.
        deflateRawSync(bytesOf(tile), { strategy: 2 }),
        deflateRawSync(bytesOf(tile), { strategy: 3 }),
      ];
      for (const [index, stream] of streams.entries()) {
        const out = new Uint8Array(TILE_BYTES);
        expect(inflateInto(stream, out), `${kind}/${index}`).toBe(TILE_BYTES);
        expect(Buffer.compare(out, bytesOf(tile)), `${kind}/${index}`).toBe(0);
        expect(Buffer.compare(bytesOf(unpackTile(stream)), bytesOf(tile))).toBe(0);
      }
    }
  });

  it("reads into a buffer that is not aligned to pixels", () => {
    const tile = tileOf(2, 3);
    const backing = new Uint8Array(TILE_BYTES + 5);
    const out = backing.subarray(1, 1 + TILE_BYTES);
    expect(inflateInto(packTile(tile).stream, out)).toBe(TILE_BYTES);
    expect(Buffer.compare(out, bytesOf(tile))).toBe(0);
  });

  it("refuses a stream that is too long, too short, or cut off", () => {
    const tile = tileOf(3, 2);
    const stream = oldPack(tile);
    expect(() => inflateInto(stream, new Uint8Array(TILE_BYTES - 1))).toThrow(InflateError);
    expect(inflateInto(stream, new Uint8Array(TILE_BYTES + 9))).toBe(TILE_BYTES);
    for (const keep of [0, 1, 2, 10, stream.length >> 1, stream.length - 1]) {
      expect(() => inflateInto(stream.subarray(0, keep), new Uint8Array(TILE_BYTES))).toThrow(
        InflateError,
      );
    }
    const long = deflateSync(new Uint8Array(TILE_BYTES + 4), { level: 1 });
    expect(() => unpackTile(long)).toThrow("A saved tile is damaged.");
    const short = deflateSync(new Uint8Array(TILE_BYTES - 4), { level: 1 });
    expect(() => unpackTile(short)).toThrow("A saved tile is damaged.");
    expect(() => unpackTile(stream.subarray(0, stream.length >> 1))).toThrow();
  });

  it("never reads a damaged stream as if it were whole, and never hangs on one", () => {
    const next = random(1234);
    let mismatches = 0;
    for (let kind = 1; kind < 8; kind += 1) {
      const tile = tileOf(kind, 21);
      for (const stream of [oldPack(tile), packTile(tile).stream]) {
        for (let attempt = 0; attempt < 40; attempt += 1) {
          const damaged = stream.slice();
          const at = Math.floor(next() * damaged.length);
          damaged[at] = (damaged[at] as number) ^ (1 << Math.floor(next() * 8));
          const out = new Uint8Array(TILE_BYTES);
          let size = -1;
          try {
            size = inflateInto(damaged, out);
          } catch (error) {
            expect(error).toBeInstanceOf(InflateError);
            continue;
          }
          // A flipped bit can still be valid DEFLATE. Then it has to mean what zlib says it means.
          let reference: Uint8Array;
          try {
            reference = inflateRawSync(damaged);
          } catch {
            // zlib also refuses a stream for being longer than it likes, which is not damage.
            expect(size).toBeGreaterThan(-1);
            mismatches += 1;
            continue;
          }
          expect(size).toBe(reference.length);
          expect(Buffer.compare(out.subarray(0, size), reference)).toBe(0);
        }
      }
    }
    expect(mismatches).toBe(0);
  });

  it("points back no further than its own start", () => {
    // A fixed block holding one match of three bytes at distance one, with nothing before it.
    const stream = new Uint8Array([0x03, 0x02, 0x00, 0x00]);
    expect(() => inflateRawSync(stream)).toThrow();
    expect(() => inflateInto(stream, new Uint8Array(16))).toThrow(InflateError);
  });
});

describe("the compressed tile cache", () => {
  it("shares identical streams within one painting and checks even the last pixel", () => {
    const read = createTileReader();
    // Stored blocks have equal lengths even when their very last byte differs.
    const plain = tileOf(1, 42);
    const changed = plain.slice();
    changed[TILE_BYTES - 1] ^= 1;
    const store = (tile: Tile) => new Uint8Array(deflateRawSync(bytesOf(tile), { level: 0 }));
    const stream = store(plain);
    const other = store(changed);
    expect(other.length).toBe(stream.length);
    const first = read(stream);
    expect(read(stream.slice())).toBe(first);
    expect(createTileReader()(stream.slice())).not.toBe(first);
    const second = read(other);
    expect(second).not.toBe(first);
    expect(Buffer.compare(bytesOf(first), bytesOf(plain))).toBe(0);
    expect(Buffer.compare(bytesOf(second), bytesOf(changed))).toBe(0);
    expect(packTile(second).stream).toBe(other);
    expect(Buffer.compare(bytesOf(read(stream.slice())), bytesOf(plain))).toBe(0);
  });

  it("gives every place that asks the same bytes, compressed once", () => {
    forgetPackedTiles();
    const tile = tileOf(2, 5);
    expect(isPacked(tile)).toBe(false);
    const first = packTile(tile);
    expect(isPacked(tile)).toBe(true);
    expect(packTile(tile)).toBe(first);
    expect(first.stream.byteOffset).toBe(0);
    expect(first.stream.buffer.byteLength).toBe(first.stream.length);
    expect(packTilePiece(tile).buffer).toBe(first.stream.buffer);
  });

  it("never serves one tile's bytes for another, even when they hold the same pixels", () => {
    forgetPackedTiles();
    const tiles = Array.from({ length: 24 }, (_unused, index) => tileOf(index, 30 + index));
    const twin = new Uint8ClampedArray(tiles[3] as Tile);
    const entries = tiles.map((tile) => packTile(tile));
    expect(isPacked(twin)).toBe(false);
    expect(packTile(twin)).not.toBe(entries[3]);
    tiles.forEach((tile, index) => {
      expect(packTile(tile)).toBe(entries[index]);
      expect(Buffer.compare(bytesOf(unpackTile(packTile(tile).stream)), bytesOf(tile))).toBe(0);
    });
    // A copy that is then painted on is a different tile, and gets its own bytes.
    const edited = new Uint8ClampedArray(tiles[5] as Tile);
    edited[1000] = (edited[1000] as number) ^ 255;
    expect(Buffer.compare(bytesOf(unpackTile(packTile(edited).stream)), bytesOf(edited))).toBe(0);
    expect(
      Buffer.compare(
        bytesOf(unpackTile(packTile(tiles[5] as Tile).stream)),
        bytesOf(tiles[5] as Tile),
      ),
    ).toBe(0);
  });

  it("keeps what a tile was read from, and compresses again only to join it", () => {
    forgetPackedTiles();
    const original = tileOf(3, 8);
    const stored = oldPack(original).slice();
    const tile = readTile(stored);
    expect(Buffer.compare(bytesOf(tile), bytesOf(original))).toBe(0);
    expect(packTile(tile).stream).toBe(stored);
    expect(packTile(tile).joinable).toBe(-1);
    const joined = joinDeflate([packTilePiece(tile), packTilePiece(tile)]);
    expect(
      Buffer.compare(inflateRawSync(joined), Buffer.concat([bytesOf(tile), bytesOf(tile)])),
    ).toBe(0);
    expect(packTile(tile).joinable).toBeGreaterThan(0);
  });

  it("joins a tile read back from what was written here without compressing it again", () => {
    forgetPackedTiles();
    const original = tileOf(2, 9);
    const written = packTile(original);
    const tile = readTile(written.stream.slice());
    const entry = packTile(tile);
    expect(entry.joinable).toBe(written.joinable);
    const joined = joinDeflate([packTilePiece(tile), packTilePiece(original)]);
    expect(packTile(tile)).toBe(entry);
    expect(
      Buffer.compare(inflateRawSync(joined), Buffer.concat([bytesOf(tile), bytesOf(tile)])),
    ).toBe(0);
  });

  it("only joins a stream whose blocks really end where joining needs them to", () => {
    forgetPackedTiles();
    const original = tileOf(3, 4);
    // zlib ends on a final block that holds data, and a stored stream on one that is not empty.
    for (const stream of [
      deflateRawSync(bytesOf(original), { level: 6 }),
      deflateRawSync(bytesOf(original), { level: 0 }),
      oldPack(original),
    ]) {
      const tile = readTile(new Uint8Array(stream));
      expect(packTile(tile).joinable).toBe(-1);
      const joined = joinDeflate([packTilePiece(tile), packTilePiece(tile)]);
      expect(
        Buffer.compare(inflateRawSync(joined), Buffer.concat([bytesOf(tile), bytesOf(tile)])),
      ).toBe(0);
    }
    // A sync flush ends on a whole byte with only an empty final block after it, which is the
    // one shape that can be joined, whoever wrote it.
    const flushed = Buffer.concat([
      deflateRawSync(bytesOf(original), { level: 6, finishFlush: 2 }),
      Buffer.from([0x03, 0x00]),
    ]);
    const tile = readTile(new Uint8Array(flushed));
    expect(packTile(tile).joinable).toBe(flushed.length - 2);
    const entry = packTile(tile);
    const joined = joinDeflate([packTilePiece(tile), packTilePiece(original), packTilePiece(tile)]);
    expect(packTile(tile)).toBe(entry);
    expect(
      Buffer.compare(
        inflateRawSync(joined),
        Buffer.concat([bytesOf(tile), bytesOf(original), bytesOf(tile)]),
      ),
    ).toBe(0);
  });

  it("forgets on request", () => {
    const tile = tileOf(1, 2);
    const first = packTile(tile);
    forgetPackedTiles();
    expect(isPacked(tile)).toBe(false);
    expect(packTile(tile)).not.toBe(first);
    expect(Buffer.compare(packTile(tile).stream, first.stream)).toBe(0);
  });
});

describe("crc32", () => {
  it("matches the checksum a zip library writes", () => {
    const next = random(77);
    for (const size of [0, 1, 3, 4, 7, 8, 15, 16, 17, 31, 1000, TILE_BYTES]) {
      for (const offset of [0, 1, 4]) {
        const backing = new Uint8Array(size + offset);
        const bytes = backing.subarray(offset);
        for (let at = 0; at < size; at += 1) bytes[at] = Math.floor(next() * 256);
        // The checksum is in the local header fflate writes, fourteen bytes in.
        const zipped = zipSync({ a: bytes }, { level: 0 });
        const expected = new DataView(zipped.buffer).getUint32(14, true);
        expect(crc32(bytes), `${size}/${offset}`).toBe(expected);
      }
    }
    const tile = tileOf(5, 5);
    const zipped = zipSync({ a: bytesOf(tile) }, { level: 0 });
    expect(tileChecksum(tile)).toBe(new DataView(zipped.buffer).getUint32(14, true));
    expect(tileChecksum(tile)).toBe(crc32(bytesOf(tile)));
  });
});
