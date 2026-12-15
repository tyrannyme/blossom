import { inflateSync } from "fflate";

import { deflatePixels } from "./pixel-deflate";
import { inflateInto, joinableBytes } from "./pixel-inflate";
import { TILE_BYTES, type Tile } from "./tiles";

/**
 * How tiles are compressed, wherever they are going. The autosave, a .blossom file, and the
 * timelapse log all hold a tile as raw DEFLATE, and a committed tile never changes, so each tile is
 * compressed once and every one of them is handed the same bytes.
 */

/** An empty final block. It ends a stream made of pieces that were compressed apart. */
const DEFLATE_END = [0x03, 0x00];

export interface PackedTile {
  /** A complete raw DEFLATE stream, alone in its buffer so it can be stored without a copy. */
  readonly stream: Uint8Array<ArrayBuffer>;
  /**
   * How many of the stream's bytes can be laid end to end with other pieces, or -1 if it was not
   * written in a way that allows it, as nothing from an earlier version was.
   */
  readonly joinable: number;
  /** The CRC-32 of the tile itself, which a zip entry needs. Worked out the first time it is asked for. */
  checksum: number | null;
}

/** Compressed copies are dropped, oldest first, past this many bytes. They can always be made again. */
const CACHE_BYTES = 96 * 1024 * 1024;

const packed = new WeakMap<Tile, PackedTile>();
/** Every tile ever remembered, oldest first, so the oldest can be found without keeping them alive. */
let remembered: { readonly tile: WeakRef<Tile>; readonly bytes: number }[] = [];
let rememberedFrom = 0;
let rememberedBytes = 0;

function remember(tile: Tile, entry: PackedTile): PackedTile {
  packed.set(tile, entry);
  remembered.push({ tile: new WeakRef(tile), bytes: entry.stream.length });
  rememberedBytes += entry.stream.length;
  while (rememberedBytes > CACHE_BYTES && rememberedFrom < remembered.length - 1) {
    const oldest = remembered[rememberedFrom] as (typeof remembered)[number];
    rememberedFrom += 1;
    rememberedBytes -= oldest.bytes;
    const old = oldest.tile.deref();
    // A tile remembered twice has a newer place in the line, which is the one that counts.
    if (old !== undefined && packed.get(old)?.stream.length === oldest.bytes) packed.delete(old);
  }
  if (rememberedFrom > 4096 && rememberedFrom * 2 > remembered.length) {
    remembered = remembered.slice(rememberedFrom);
    rememberedFrom = 0;
  }
  return entry;
}

function compress(tile: Tile): PackedTile {
  const body = deflatePixels(new Uint8Array(tile.buffer, tile.byteOffset, tile.byteLength));
  const stream = new Uint8Array(body.length + DEFLATE_END.length);
  stream.set(body);
  stream.set(DEFLATE_END, body.length);
  return { stream, joinable: body.length, checksum: null };
}

/** The tile as raw DEFLATE. Compressing happens once per tile, however many places ask. */
export function packTile(tile: Tile): PackedTile {
  return packed.get(tile) ?? remember(tile, compress(tile));
}

/** Whether asking for this tile would cost a compression. */
export function isPacked(tile: Tile): boolean {
  return packed.has(tile);
}

/** The tile as DEFLATE blocks that `joinDeflate` can put in one stream with others. */
export function packTilePiece(tile: Tile): Uint8Array {
  let entry = packed.get(tile);
  // What a file or an older version wrote may end anywhere, so that tile is compressed again here.
  if (entry === undefined || entry.joinable < 0) entry = remember(tile, compress(tile));
  return entry.stream.subarray(0, entry.joinable);
}

/**
 * Reads one tile back, and keeps the bytes it came from, so saving it somewhere else costs nothing.
 * The stream must be alone in its buffer. Throws unless it holds exactly one tile.
 */
export function readTile(stream: Uint8Array<ArrayBuffer>): Tile {
  const tile = new Uint8ClampedArray(TILE_BYTES);
  remember(tile, { stream, joinable: inflateTile(stream, tile), checksum: null });
  return tile;
}

/**
 * Reads the tiles of one painting. Flat washes and masks often cover many tiles with exactly the
 * same color. A committed tile is immutable, so they can share both the pixels and their texture.
 * Try just the most recent tile of the same compressed length, and compare every byte before reuse.
 */
export function createTileReader(): (stream: Uint8Array<ArrayBuffer>) => Tile {
  const recent = new Map<number, Tile>();
  return (stream) => {
    const last = recent.get(stream.length);
    if (last !== undefined) {
      const previous = packed.get(last)?.stream;
      if (previous !== undefined && identical(previous, stream)) return last;
    }
    const tile = readTile(stream);
    recent.set(stream.length, tile);
    return tile;
  };
}

function identical(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let at = 0; at < a.length; at += 1) {
    if (a[at] !== b[at]) return false;
  }
  return true;
}

/** Forgets every compressed copy, so a test or a benchmark can time the work itself. */
export function forgetPackedTiles(): void {
  for (const { tile } of remembered) {
    const alive = tile.deref();
    if (alive !== undefined) packed.delete(alive);
  }
  remembered = [];
  rememberedFrom = 0;
  rememberedBytes = 0;
}

/** Inflates a stream into a tile, and returns how much of the stream can be joined with others. */
function inflateTile(stream: Uint8Array, tile: Tile): number {
  const bytes = new Uint8Array(tile.buffer);
  let size: number;
  let joinable = -1;
  try {
    size = inflateInto(stream, bytes);
    joinable = joinableBytes();
  } catch {
    // Anything the old reader accepted must still open, so it gets the last word on what is damaged.
    const raw = inflateSync(stream);
    size = raw.length;
    if (size === TILE_BYTES) bytes.set(raw);
  }
  if (size !== TILE_BYTES) throw new Error("A saved tile is damaged.");
  return joinable;
}

/** Reads one tile back. Throws unless the stream holds exactly one tile. */
export function unpackTile(stream: Uint8Array): Tile {
  const tile = new Uint8ClampedArray(TILE_BYTES);
  inflateTile(stream, tile);
  return tile;
}

/** Any bytes as DEFLATE blocks that can be joined with others. */
export function packPiece(bytes: Uint8Array): Uint8Array {
  return deflatePixels(bytes);
}

/** One complete DEFLATE stream that inflates to all the pieces, in order. */
export function joinDeflate(pieces: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  let size = DEFLATE_END.length;
  for (const piece of pieces) size += piece.length;
  const out = new Uint8Array(size);
  let at = 0;
  for (const piece of pieces) {
    out.set(piece, at);
    at += piece.length;
  }
  out.set(DEFLATE_END, at);
  return out;
}

// CRC-32, eight bytes at a step. The byte-at-a-time loop every zip library carries costs more than
// compressing a flat tile does.

const LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
const CRC_TABLES = new Int32Array(8 * 256);
for (let index = 0; index < 256; index += 1) {
  let value = index;
  for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? (value >>> 1) ^ 0xedb88320 : value >>> 1;
  CRC_TABLES[index] = value;
}
for (let index = 0; index < 256; index += 1) {
  let value = CRC_TABLES[index] as number;
  for (let table = 1; table < 8; table += 1) {
    value = (CRC_TABLES[value & 255] as number) ^ (value >>> 8);
    CRC_TABLES[table * 256 + index] = value;
  }
}

/** The CRC-32 a zip entry carries, as an unsigned number. */
export function crc32(bytes: Uint8Array): number {
  const tables = CRC_TABLES;
  const size = bytes.length;
  let crc = -1;
  let at = 0;
  if (LITTLE_ENDIAN && bytes.byteOffset % 4 === 0 && size >= 16) {
    const words = new Uint32Array(bytes.buffer, bytes.byteOffset, size >>> 2);
    const pairs = words.length & ~1;
    for (let index = 0; index < pairs; index += 2) {
      const low = crc ^ (words[index] as number);
      const high = words[index + 1] as number;
      crc =
        (tables[1792 + (low & 255)] as number) ^
        (tables[1536 + ((low >>> 8) & 255)] as number) ^
        (tables[1280 + ((low >>> 16) & 255)] as number) ^
        (tables[1024 + (low >>> 24)] as number) ^
        (tables[768 + (high & 255)] as number) ^
        (tables[512 + ((high >>> 8) & 255)] as number) ^
        (tables[256 + ((high >>> 16) & 255)] as number) ^
        (tables[high >>> 24] as number);
    }
    at = pairs * 4;
  }
  for (; at < size; at += 1) {
    crc = (tables[(crc ^ (bytes[at] as number)) & 255] as number) ^ (crc >>> 8);
  }
  return ~crc >>> 0;
}

/** The CRC-32 of a tile's own bytes, worked out once. */
export function tileChecksum(tile: Tile): number {
  const entry = packTile(tile);
  entry.checksum ??= crc32(new Uint8Array(tile.buffer, tile.byteOffset, tile.byteLength));
  return entry.checksum;
}
