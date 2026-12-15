import { isBlendMode, type BlendMode } from "./blend";
import { inflateSync, strFromU8, strToU8, unzipSync, Zip, type ZipInputFile } from "fflate";

import { isJournalEntry, type JournalEntry } from "./journal";
import { crc32, createTileReader, isPacked, packTile, tileChecksum } from "./tile-codec";
import { TILE_BYTES, TILE_SIZE, tileKey, type Tile, type TileMap } from "./tiles";

export const MAXIMUM_DOCUMENT_SIDE = 8192;
/** What the app lets a painting grow to. */
export const MAXIMUM_LAYERS = 512;
/** What a file may hold. Earlier versions had no limit of their own, and wrote more than 512. */
export const MAXIMUM_LAYERS_READ = 4096;
const FORMAT = "blossom";
const FORMAT_VERSION = 1;
const COLOR_MODE = "srgb-rgba8-premultiplied";
const MANIFEST_PATH = "manifest.json";
const HISTORY_PREFIX = "history/";
const MAXIMUM_MANIFEST_BYTES = 16 * 1024 * 1024;

export interface MaskSnapshot {
  readonly tiles: TileMap;
  readonly fill: 0 | 255;
  readonly enabled: boolean;
}

export interface LayerSnapshot {
  readonly id: number;
  readonly name: string;
  readonly visible: boolean;
  readonly opacity: number;
  readonly blend: BlendMode;
  readonly clipped: boolean;
  readonly locked: boolean;
  /** Missing from paintings saved before there was alpha lock. */
  readonly alphaLocked?: boolean;
  /** Missing from paintings saved before there were masks. */
  readonly mask?: MaskSnapshot | null;
  /** Older paintings said a folder was this name. Opening one turns these into groups. */
  readonly folder?: string | null;
  readonly folderHidden?: boolean;
  readonly tiles: TileMap;
}

/** A group's own settings. Its layers are in the document's flat list, and it names them in order. */
export interface GroupSnapshot {
  readonly id: number;
  readonly name: string;
  readonly visible: boolean;
  readonly opacity: number;
  readonly blend: BlendMode | "pass-through";
  readonly locked: boolean;
  readonly collapsed: boolean;
  /** Layer and group ids, bottom to top. */
  readonly children: readonly number[];
}

/** A complete painting. Tiles are immutable, so a snapshot stays valid while painting continues. */
export interface DocumentSnapshot {
  readonly width: number;
  readonly height: number;
  readonly activeLayerId: number;
  /** Bottom to top, whatever group each is in. Older paintings have no other structure. */
  readonly layers: readonly LayerSnapshot[];
  /** The top level of the layer list. Without it, every layer is on the top level. */
  readonly root?: readonly number[];
  readonly groups?: readonly GroupSnapshot[];
  /** What the next new layer or group is numbered. Older paintings count from what they have. */
  readonly nextLayerId?: number;
  readonly nextLayerNumber?: number;
  readonly nextGroupNumber?: number;
  /** What is under the layers. Null is transparent, and older files have none, meaning white. */
  readonly paper?: readonly [number, number, number] | null;
  /** The edit log a file brought with it. Only set when reading a file. */
  readonly history?: ReadonlyMap<string, ArrayBuffer>;
  /** Everything that happened to the painting. Older files and PSDs have none. */
  readonly journal?: readonly JournalEntry[];
}

/** A file that is not a readable Blossom project. The message is fit to show the artist. */
export class ProjectFileError extends Error {
  override name = "ProjectFileError";
}

function tilePath(layerId: number, key: number): string {
  return `layers/${layerId}/${key}.rgba`;
}

function maskTilePath(layerId: number, key: number): string {
  return `masks/${layerId}/${key}.rgba`;
}

const STORED = 0;
const DEFLATED = 8;

/**
 * Builds a zip out of entries that are already in the form they will be stored in. A tile is
 * compressed once and kept, so a file is mostly a matter of laying those bytes out.
 */
export class ArchiveWriter {
  readonly #chunks: Uint8Array[] = [];
  readonly #archive: Zip;
  #failure: Error | null = null;

  constructor() {
    this.#archive = new Zip((error, chunk) => {
      if (error !== null) this.#failure = error;
      else this.#chunks.push(chunk);
    });
  }

  /** `data` is what goes in the file: raw DEFLATE of the entry, or the entry itself. */
  #add(name: string, data: Uint8Array, compression: number, crc: number, size: number): void {
    const entry: ZipInputFile = { filename: name, compression, crc, size, ondata: () => {} };
    this.#archive.add(entry);
    // Adding the entry is what gives it somewhere to send its bytes.
    entry.ondata?.(null, data as Uint8Array<ArrayBuffer>, true);
  }

  store(name: string, bytes: Uint8Array): void {
    this.#add(name, bytes, STORED, crc32(bytes), bytes.length);
  }

  /** A tile, as the DEFLATE it is already held as. */
  tile(name: string, tile: Tile): void {
    this.#add(name, packTile(tile).stream, DEFLATED, tileChecksum(tile), TILE_BYTES);
  }

  finish(): Uint8Array<ArrayBuffer> {
    this.#archive.end();
    if (this.#failure !== null) throw this.#failure;
    let size = 0;
    for (const chunk of this.#chunks) size += chunk.length;
    const output = new Uint8Array(size);
    let at = 0;
    for (const chunk of this.#chunks) {
      output.set(chunk, at);
      at += chunk.length;
    }
    return output;
  }
}

/**
 * Writes the native project: a manifest plus exact layer tiles in a zip. It holds everything the
 * painting needs, including accepted suggestions, so it reopens with no network. `pause` runs after
 * each tile that had to be compressed, so a large save never stalls the brush.
 */
export async function encodeProjectFile(
  snapshot: DocumentSnapshot,
  pause: () => Promise<void>,
  history: readonly { name: string; read: () => Promise<ArrayBuffer | undefined> }[] = [],
): Promise<Uint8Array<ArrayBuffer>> {
  const archive = new ArchiveWriter();
  const manifest = {
    format: FORMAT,
    version: FORMAT_VERSION,
    colorMode: COLOR_MODE,
    tileSize: TILE_SIZE,
    width: snapshot.width,
    height: snapshot.height,
    activeLayerId: snapshot.activeLayerId,
    journal: snapshot.journal ?? [],
    paper: snapshot.paper === undefined ? [255, 255, 255] : snapshot.paper,
    ...(snapshot.root === undefined ? {} : { root: snapshot.root, groups: snapshot.groups ?? [] }),
    nextLayerId: snapshot.nextLayerId,
    nextLayerNumber: snapshot.nextLayerNumber,
    nextGroupNumber: snapshot.nextGroupNumber,
    layers: snapshot.layers.map(
      ({
        id,
        name,
        visible,
        opacity,
        blend,
        clipped,
        locked,
        alphaLocked,
        mask,
        folder,
        folderHidden,
        tiles,
      }) => ({
        id,
        name,
        visible,
        opacity,
        blend,
        clipped,
        locked,
        alphaLocked: alphaLocked ?? false,
        ...(mask === undefined || mask === null
          ? {}
          : { mask: { fill: mask.fill, enabled: mask.enabled, tiles: [...mask.tiles.keys()] } }),
        ...(folder === undefined || folder === null ? {} : { folder }),
        ...(folderHidden === true ? { folderHidden } : {}),
        tiles: [...tiles.keys()],
      }),
    ),
  };
  archive.store(MANIFEST_PATH, strToU8(JSON.stringify(manifest)));
  const add = async (path: string, tile: Tile) => {
    // A tile the autosave already compressed is only copied, which is not worth stopping for.
    const waited = !isPacked(tile);
    archive.tile(path, tile);
    if (waited) await pause();
  };
  for (const layer of snapshot.layers) {
    for (const [key, tile] of layer.tiles) await add(tilePath(layer.id, key), tile);
    for (const [key, tile] of layer.mask?.tiles ?? []) await add(maskTilePath(layer.id, key), tile);
  }
  for (const { name, read } of history) {
    const bytes = await read();
    if (bytes === undefined) continue;
    // These are already compressed, so compressing them again would only cost time.
    archive.store(`${HISTORY_PREFIX}${name.replace(":", "-")}`, new Uint8Array(bytes));
    await pause();
  }
  return archive.finish();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSide(value: unknown): value is number {
  return (
    Number.isInteger(value) && (value as number) >= 1 && (value as number) <= MAXIMUM_DOCUMENT_SIDE
  );
}

const NEWER = "This painting was made by a newer version of Blossom. Reload the page to update.";
const INVALID = "This file is damaged or is not a Blossom project.";

interface ArchiveEntry {
  readonly compression: number;
  /** Where the entry's bytes are in the file, and how many of them there are. */
  readonly start: number;
  readonly packedSize: number;
  readonly size: number;
}

/**
 * Finds every entry in a zip without unpacking any, so each tile can be inflated straight into the
 * buffer it will live in. Anything out of the ordinary throws, and the general reader takes over.
 */
function readDirectory(bytes: Uint8Array): Map<string, ArchiveEntry> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = bytes.length - 22;
  for (; end >= 0 && view.getUint32(end, true) !== 0x06054b50; end -= 1) {
    if (bytes.length - end > 65558) throw new Error("No zip directory.");
  }
  if (end < 0) throw new Error("No zip directory.");
  if (end >= 20 && view.getUint32(end - 20, true) === 0x07064b50) throw new Error("Zip64.");
  const directorySize = view.getUint32(end + 12, true);
  const directoryStart = view.getUint32(end + 16, true);
  const directoryEnd = directoryStart + directorySize;
  if (directoryEnd > end) throw new Error("The zip directory is out of place.");
  const entries = new Map<string, ArchiveEntry>();
  let count = 0;
  // The directory is walked by its size, since its count of entries wraps round past 65535.
  for (let at = directoryStart; at < directoryEnd; count += 1) {
    if (at + 46 > directoryEnd || view.getUint32(at, true) !== 0x02014b50) {
      throw new Error("The zip directory is damaged.");
    }
    const flags = view.getUint16(at + 8, true);
    const compression = view.getUint16(at + 10, true);
    const packedSize = view.getUint32(at + 20, true);
    const size = view.getUint32(at + 24, true);
    const nameSize = view.getUint16(at + 28, true);
    const next = at + 46 + nameSize + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
    const header = view.getUint32(at + 42, true);
    if (packedSize === 0xffffffff || size === 0xffffffff || header === 0xffffffff) {
      throw new Error("Zip64.");
    }
    if (next > directoryEnd || header + 30 > directoryStart) {
      throw new Error("The zip directory is damaged.");
    }
    const start =
      header + 30 + view.getUint16(header + 26, true) + view.getUint16(header + 28, true);
    if (start + packedSize > directoryStart) throw new Error("A zip entry is out of place.");
    const name = strFromU8(bytes.subarray(at + 46, at + 46 + nameSize), (flags & 2048) === 0);
    entries.set(name, { compression, start, packedSize, size });
    at = next;
  }
  if ((count & 0xffff) !== view.getUint16(end + 8, true)) {
    throw new Error("The zip directory is damaged.");
  }
  return entries;
}

/** One entry's contents. Only for entries small or rare enough that a copy does not matter. */
function readEntry(bytes: Uint8Array, entry: ArchiveEntry): Uint8Array<ArrayBuffer> {
  const packed = bytes.subarray(entry.start, entry.start + entry.packedSize);
  if (entry.compression === STORED) return packed.slice();
  if (entry.compression !== DEFLATED) throw new Error("Unknown compression.");
  const out = inflateSync(packed, { out: new Uint8Array(entry.size) }) as Uint8Array<ArrayBuffer>;
  // An entry shorter than it claimed is returned at its real length, alone in its buffer.
  return out.length === entry.size ? out : out.slice();
}

function snapshotFrom(
  manifest: ReturnType<typeof parseManifest>,
  history: ReadonlyMap<string, ArrayBuffer>,
  readTile: (path: string) => Tile,
): DocumentSnapshot {
  return {
    width: manifest.width,
    height: manifest.height,
    activeLayerId: manifest.activeLayerId,
    journal: manifest.journal,
    history,
    paper: manifest.paper,
    ...(manifest.root === undefined ? {} : { root: manifest.root, groups: manifest.groups }),
    ...manifest.counters,
    layers: manifest.layers.map(({ mask, tiles: keys, ...layer }) => {
      const read = (names: readonly number[], pathFor: (id: number, key: number) => string) => {
        const tiles: TileMap = new Map();
        for (const key of names) tiles.set(key, readTile(pathFor(layer.id, key)));
        return tiles;
      };
      return {
        ...layer,
        tiles: read(keys, tilePath),
        mask: mask === null ? null : { ...mask, tiles: read(mask.tiles, maskTilePath) },
      };
    }),
  };
}

const historyName = (path: string) => path.slice(HISTORY_PREFIX.length).replace("-", ":");

/**
 * Reads a project the quick way: each tile is inflated once, into its own buffer, and the bytes it
 * came from are kept, so saving the painting into this browser does not compress it all again.
 */
function decodeDirectly(bytes: Uint8Array): DocumentSnapshot {
  const entries = readDirectory(bytes);
  const manifestEntry = entries.get(MANIFEST_PATH);
  if (manifestEntry === undefined || manifestEntry.size > MAXIMUM_MANIFEST_BYTES) {
    throw new ProjectFileError(INVALID);
  }
  const manifest = parseManifest(JSON.parse(strFromU8(readEntry(bytes, manifestEntry))));
  const history = new Map<string, ArrayBuffer>();
  for (const [name, entry] of entries) {
    if (name.startsWith(HISTORY_PREFIX))
      history.set(historyName(name), readEntry(bytes, entry).buffer);
  }
  const readTile = createTileReader();
  return snapshotFrom(manifest, history, (path) => {
    const entry = entries.get(path);
    if (entry === undefined || entry.size !== TILE_BYTES) throw new ProjectFileError(INVALID);
    const packed = bytes.subarray(entry.start, entry.start + entry.packedSize);
    if (entry.compression === STORED) {
      if (entry.packedSize !== TILE_BYTES) throw new ProjectFileError(INVALID);
      return new Uint8ClampedArray(packed.slice().buffer) as Tile;
    }
    if (entry.compression !== DEFLATED) throw new ProjectFileError(INVALID);
    // From a copy of its own, or one tile in use would keep the whole file in memory.
    return readTile(packed.slice());
  });
}

/** Reads a project with a general zip reader, which is slower and accepts anything a zip can be. */
export function decodeProjectFileGenerally(bytes: Uint8Array): DocumentSnapshot {
  const manifestOnly = unzipSync(bytes, {
    filter: ({ name, originalSize }) =>
      name === MANIFEST_PATH && originalSize <= MAXIMUM_MANIFEST_BYTES,
  });
  const text = manifestOnly[MANIFEST_PATH];
  if (text === undefined) throw new ProjectFileError(INVALID);
  const manifest = parseManifest(JSON.parse(strFromU8(text)));
  const expected = new Set(
    manifest.layers.flatMap((layer) => [
      ...layer.tiles.map((key) => tilePath(layer.id, key)),
      ...(layer.mask?.tiles ?? []).map((key) => maskTilePath(layer.id, key)),
    ]),
  );
  const entries = unzipSync(bytes, {
    filter: ({ name, originalSize }) =>
      (expected.has(name) && originalSize === TILE_BYTES) || name.startsWith(HISTORY_PREFIX),
  });
  const history = new Map(
    Object.keys(entries)
      .filter((name) => name.startsWith(HISTORY_PREFIX))
      .map((name) => [historyName(name), (entries[name] as Uint8Array).slice().buffer]),
  );
  return snapshotFrom(manifest, history, (path) => {
    const data = entries[path];
    if (data === undefined || data.length !== TILE_BYTES) throw new ProjectFileError(INVALID);
    return new Uint8ClampedArray(data.slice().buffer) as Tile;
  });
}

/** Reads a project file, which is untrusted input: nothing is allocated beyond what fits the format. */
export function decodeProjectFile(bytes: Uint8Array): DocumentSnapshot {
  try {
    return decodeDirectly(bytes);
  } catch {
    // Whatever stopped the quick way, the reader every earlier version used has the last word, so a
    // file that ever opened still opens, and one that never could is refused for the same reason.
  }
  try {
    return decodeProjectFileGenerally(bytes);
  } catch (error) {
    if (error instanceof ProjectFileError) throw error;
    throw new ProjectFileError(INVALID);
  }
}

interface ParsedLayer {
  readonly id: number;
  readonly name: string;
  readonly visible: boolean;
  readonly opacity: number;
  readonly blend: BlendMode;
  readonly clipped: boolean;
  readonly locked: boolean;
  readonly alphaLocked: boolean;
  readonly mask: {
    readonly fill: 0 | 255;
    readonly enabled: boolean;
    readonly tiles: readonly number[];
  } | null;
  readonly folder: string | null;
  readonly folderHidden: boolean;
  readonly tiles: readonly number[];
}

/** Deep enough for anything real, and small enough that a hostile file cannot overflow the stack. */
const MAXIMUM_GROUP_NESTING = 1024;

/** The order of the layer list, or nothing if the file has every layer on the top level. */
function parseStructure(value: Record<string, unknown>, layerIds: ReadonlySet<number>) {
  const { root, groups } = value;
  if (root === undefined && groups === undefined) return { root: undefined, groups: undefined };
  if (!Array.isArray(root) || !Array.isArray(groups)) throw new ProjectFileError(INVALID);
  const seen = new Set<number>();
  const parsed: GroupSnapshot[] = groups.map((group: unknown) => {
    if (!isRecord(group)) throw new ProjectFileError(INVALID);
    const {
      id,
      name,
      visible,
      opacity,
      blend,
      locked = false,
      collapsed = false,
      children,
    } = group;
    if (
      !Number.isSafeInteger(id) ||
      (id as number) < 1 ||
      layerIds.has(id as number) ||
      seen.has(id as number) ||
      typeof name !== "string" ||
      name.length > 200 ||
      typeof visible !== "boolean" ||
      typeof opacity !== "number" ||
      !(opacity >= 0 && opacity <= 1) ||
      !isGroupBlend(blend) ||
      typeof locked !== "boolean" ||
      typeof collapsed !== "boolean" ||
      !Array.isArray(children)
    ) {
      throw new ProjectFileError(INVALID);
    }
    seen.add(id as number);
    return {
      id: id as number,
      name,
      visible,
      opacity,
      blend,
      locked,
      collapsed,
      children: children as number[],
    };
  });
  // Every layer and group must appear exactly once, or a cycle could hang the app.
  const byId = new Map(parsed.map((group) => [group.id, group]));
  const placed = new Set<number>();
  const visit = (ids: readonly unknown[], depth: number) => {
    if (depth > MAXIMUM_GROUP_NESTING) throw new ProjectFileError(INVALID);
    for (const id of ids) {
      if (typeof id !== "number" || placed.has(id)) throw new ProjectFileError(INVALID);
      placed.add(id);
      if (layerIds.has(id)) continue;
      const group = byId.get(id);
      if (group === undefined) throw new ProjectFileError(INVALID);
      visit(group.children, depth + 1);
    }
  };
  visit(root, 0);
  if (placed.size !== layerIds.size + parsed.length) throw new ProjectFileError(INVALID);
  return { root: root as number[], groups: parsed };
}

function isGroupBlend(value: unknown): value is BlendMode | "pass-through" {
  return value === "pass-through" || isBlendMode(value);
}

function parseCounters(value: Record<string, unknown>) {
  const counter = (entry: unknown): number | undefined =>
    Number.isSafeInteger(entry) && (entry as number) >= 1 ? (entry as number) : undefined;
  const nextLayerId = counter(value.nextLayerId);
  const nextLayerNumber = counter(value.nextLayerNumber);
  const nextGroupNumber = counter(value.nextGroupNumber);
  return {
    ...(nextLayerId === undefined ? {} : { nextLayerId }),
    ...(nextLayerNumber === undefined ? {} : { nextLayerNumber }),
    ...(nextGroupNumber === undefined ? {} : { nextGroupNumber }),
  };
}

function parsePaper(value: unknown): readonly [number, number, number] | null {
  if (value === null) return null;
  const isChannel = (channel: unknown) =>
    Number.isInteger(channel) && (channel as number) >= 0 && (channel as number) <= 255;
  if (Array.isArray(value) && value.length === 3 && value.every(isChannel)) {
    return value as unknown as readonly [number, number, number];
  }
  return [255, 255, 255];
}

function parseManifest(value: unknown) {
  if (!isRecord(value) || value.format !== FORMAT) throw new ProjectFileError(INVALID);
  // A later version that adds something this one would get wrong lists it in `needs`, so that this
  // one can say so. Anything it can do without needs no mention.
  if (value.version !== FORMAT_VERSION || (Array.isArray(value.needs) && value.needs.length > 0)) {
    throw new ProjectFileError(NEWER);
  }
  const { width, height, activeLayerId, layers } = value;
  if (
    value.colorMode !== COLOR_MODE ||
    value.tileSize !== TILE_SIZE ||
    !isSide(width) ||
    !isSide(height) ||
    !Array.isArray(layers) ||
    layers.length === 0 ||
    layers.length > MAXIMUM_LAYERS_READ
  ) {
    throw new ProjectFileError(INVALID);
  }
  const columns = Math.ceil(width / TILE_SIZE);
  const rows = Math.ceil(height / TILE_SIZE);
  const ids = new Set<number>();
  const parsed: ParsedLayer[] = layers.map((layer: unknown) => {
    if (!isRecord(layer)) throw new ProjectFileError(INVALID);
    if (typeof layer.blend === "string" && !isBlendMode(layer.blend)) {
      throw new ProjectFileError(NEWER);
    }
    // Files from before blend modes and clipping leave these out.
    const {
      id,
      name,
      visible,
      opacity,
      blend = "normal",
      clipped = false,
      locked = false,
      alphaLocked = false,
      mask = null,
      folder = null,
      folderHidden = false,
      tiles,
    } = layer;
    if (
      !Number.isSafeInteger(id) ||
      (id as number) < 1 ||
      ids.has(id as number) ||
      typeof name !== "string" ||
      name.length > 200 ||
      typeof visible !== "boolean" ||
      typeof opacity !== "number" ||
      !(opacity >= 0 && opacity <= 1) ||
      !isBlendMode(blend) ||
      typeof clipped !== "boolean" ||
      typeof locked !== "boolean" ||
      typeof alphaLocked !== "boolean" ||
      typeof folderHidden !== "boolean" ||
      !(folder === null || (typeof folder === "string" && folder.length <= 200)) ||
      !Array.isArray(tiles)
    ) {
      throw new ProjectFileError(INVALID);
    }
    ids.add(id as number);
    const checkKeys = (keys: readonly unknown[]) => {
      const seen = new Set<number>();
      for (const key of keys) {
        const column = (key as number) % 65536;
        const row = Math.floor((key as number) / 65536);
        if (
          !Number.isSafeInteger(key) ||
          column >= columns ||
          row >= rows ||
          (key as number) < 0 ||
          seen.has(key as number) ||
          tileKey(column, row) !== key
        ) {
          throw new ProjectFileError(INVALID);
        }
        seen.add(key as number);
      }
    };
    checkKeys(tiles as unknown[]);
    let parsedMask: ParsedLayer["mask"] = null;
    if (mask !== null) {
      if (!isRecord(mask) || !Array.isArray(mask.tiles)) throw new ProjectFileError(INVALID);
      if ((mask.fill !== 0 && mask.fill !== 255) || typeof mask.enabled !== "boolean") {
        throw new ProjectFileError(INVALID);
      }
      checkKeys(mask.tiles as unknown[]);
      parsedMask = { fill: mask.fill, enabled: mask.enabled, tiles: mask.tiles as number[] };
    }
    return {
      id: id as number,
      name,
      visible,
      opacity,
      blend,
      clipped,
      locked,
      alphaLocked,
      mask: parsedMask,
      folder: folder as string | null,
      folderHidden,
      tiles: tiles as number[],
    };
  });
  if (typeof activeLayerId !== "number" || !ids.has(activeLayerId)) {
    throw new ProjectFileError(INVALID);
  }
  // A damaged history is not worth losing a painting over, so it just goes unread.
  const journal = Array.isArray(value.journal) ? value.journal.filter(isJournalEntry) : [];
  const paper = parsePaper(value.paper);
  const counters = parseCounters(value);
  return {
    width,
    height,
    activeLayerId,
    layers: parsed,
    journal,
    paper,
    counters,
    ...parseStructure(value, ids),
  };
}
