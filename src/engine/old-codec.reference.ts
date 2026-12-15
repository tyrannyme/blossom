import { deflateSync, inflateSync, strFromU8, strToU8, Zip, ZipPassThrough } from "fflate";

import { Painting, type Paper } from "./painting";
import type { Rect } from "./geometry";
import type { DocumentSnapshot, LayerSnapshot } from "./project-file";
import { TILE_BYTES, TILE_SIZE, type Tile, type TileMap } from "./tiles";

/**
 * How tiles, projects, and timelapse images were written and read before tiles were compressed
 * once and shared. Nothing in the app uses this. It is kept, exactly as it was, so that tests and
 * benchmarks can hold the present code to it: what this wrote must still open, and what is written
 * now must still open with this.
 */

const FORMAT = "blossom";
const FORMAT_VERSION = 1;
const COLOR_MODE = "srgb-rgba8-premultiplied";
const MANIFEST_PATH = "manifest.json";
const HISTORY_PREFIX = "history/";

function tilePath(layerId: number, key: number): string {
  return `layers/${layerId}/${key}.rgba`;
}

function maskTilePath(layerId: number, key: number): string {
  return `masks/${layerId}/${key}.rgba`;
}

/** One tile as the autosave stored it. */
export function oldPackTile(tile: Tile): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(tile.buffer, tile.byteOffset, tile.byteLength);
  return deflateSync(bytes, { level: 1 }) as Uint8Array<ArrayBuffer>;
}

/** One tile as reopening the app read it. */
export function oldUnpackTile(packed: Uint8Array): Tile {
  const raw = inflateSync(packed);
  if (raw.length !== TILE_BYTES) throw new Error("A saved tile is damaged.");
  return new Uint8ClampedArray(raw.slice().buffer) as Tile;
}

/** A zip entry compressed in one go, because fflate's streaming deflate corrupts some tiles. */
class TileEntry extends ZipPassThrough {
  override compression = 8;

  protected override process(chunk: Uint8Array<ArrayBuffer>, final: boolean): void {
    this.ondata(null, deflateSync(chunk, { level: 1 }) as Uint8Array<ArrayBuffer>, final);
  }
}

export async function oldEncodeProjectFile(
  snapshot: DocumentSnapshot,
  pause: () => Promise<void>,
  history: readonly { name: string; read: () => Promise<ArrayBuffer | undefined> }[] = [],
): Promise<Uint8Array<ArrayBuffer>> {
  const chunks: Uint8Array[] = [];
  let failure: Error | null = null;
  const archive = new Zip((error, chunk) => {
    if (error !== null) failure = error;
    else chunks.push(chunk);
  });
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
  const manifestEntry = new ZipPassThrough(MANIFEST_PATH);
  archive.add(manifestEntry);
  manifestEntry.push(strToU8(JSON.stringify(manifest)), true);
  for (const layer of snapshot.layers) {
    for (const [key, tile] of layer.tiles) {
      const entry = new TileEntry(tilePath(layer.id, key));
      archive.add(entry);
      entry.push(tile as Uint8ClampedArray as unknown as Uint8Array, true);
      await pause();
    }
    for (const [key, tile] of layer.mask?.tiles ?? []) {
      const entry = new TileEntry(maskTilePath(layer.id, key));
      archive.add(entry);
      entry.push(tile as Uint8ClampedArray as unknown as Uint8Array, true);
      await pause();
    }
  }
  for (const { name, read } of history) {
    const bytes = await read();
    if (bytes === undefined) continue;
    // These are already compressed, so compressing them again would only cost time.
    const entry = new ZipPassThrough(`${HISTORY_PREFIX}${name.replace(":", "-")}`);
    archive.add(entry);
    entry.push(new Uint8Array(bytes), true);
    await pause();
  }
  archive.end();
  if (failure !== null) throw failure;
  let size = 0;
  for (const chunk of chunks) size += chunk.length;
  const output = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    output.set(chunk, at);
    at += chunk.length;
  }
  return output;
}

function joined(header: unknown, body: Uint8Array): Uint8Array {
  const json = strToU8(JSON.stringify(header));
  const out = new Uint8Array(4 + json.length + body.length);
  new DataView(out.buffer).setUint32(0, json.length, true);
  out.set(json, 4);
  out.set(body, 4 + json.length);
  return out;
}

function split(bytes: Uint8Array): { header: unknown; body: Uint8Array } {
  const size = new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true);
  return {
    header: JSON.parse(strFromU8(bytes.subarray(4, 4 + size))),
    body: bytes.subarray(4 + size),
  };
}

export function oldPackTiles(tiles: TileMap): Uint8Array<ArrayBuffer> {
  const keys = [...tiles.keys()];
  const body = new Uint8Array(keys.length * TILE_BYTES);
  keys.forEach((key, index) => body.set(tiles.get(key) as Tile, index * TILE_BYTES));
  return deflateSync(joined(keys, body), { level: 1 }) as Uint8Array<ArrayBuffer>;
}

export function oldUnpackTiles(packed: Uint8Array): TileMap {
  const { header, body } = split(inflateSync(packed));
  const tiles: TileMap = new Map();
  (header as number[]).forEach((key, index) => {
    const tile = new Uint8ClampedArray(TILE_BYTES);
    tile.set(body.subarray(index * TILE_BYTES, (index + 1) * TILE_BYTES));
    tiles.set(key, tile as Tile);
  });
  return tiles;
}

interface BaseHeader {
  /** Where the selection's coverage sits, which is stored after the tiles. */
  readonly selection?: Rect;
  readonly editingMask?: boolean;
  readonly width: number;
  readonly height: number;
  readonly activeLayerId: number;
  readonly paper: Paper;
  readonly nextLayerId: number;
  readonly nextLayerNumber: number;
  readonly nextGroupNumber?: number;
  readonly root?: DocumentSnapshot["root"];
  readonly groups?: DocumentSnapshot["groups"];
  readonly layers: readonly (Omit<LayerSnapshot, "tiles" | "mask"> & {
    readonly keys: readonly number[];
    readonly mask?: {
      readonly keys: readonly number[];
      readonly fill: 0 | 255;
      readonly enabled: boolean;
    } | null;
  })[];
}

export function oldPackBase(painting: Painting): Uint8Array<ArrayBuffer> {
  const snapshot = painting.snapshot();
  const tiles: Tile[] = [];
  const { selection } = painting;
  const header: BaseHeader = {
    ...(selection === null ? {} : { selection: selection.bounds }),
    ...(painting.editingMask ? { editingMask: true } : {}),
    width: snapshot.width,
    height: snapshot.height,
    activeLayerId: snapshot.activeLayerId,
    paper: painting.paper,
    ...painting.layerCounters,
    ...(snapshot.root === undefined ? {} : { root: snapshot.root, groups: snapshot.groups }),
    layers: snapshot.layers.map(({ tiles: map, mask, ...layer }) => {
      tiles.push(...map.values());
      if (mask === undefined || mask === null)
        return { ...layer, keys: [...map.keys()], mask: null };
      tiles.push(...mask.tiles.values());
      return {
        ...layer,
        keys: [...map.keys()],
        mask: { keys: [...mask.tiles.keys()], fill: mask.fill, enabled: mask.enabled },
      };
    }),
  };
  const body = new Uint8Array(tiles.length * TILE_BYTES + (selection?.mask.length ?? 0));
  tiles.forEach((tile, index) => body.set(tile, index * TILE_BYTES));
  if (selection !== null) body.set(selection.mask, tiles.length * TILE_BYTES);
  return deflateSync(joined(header, body), { level: 1 }) as Uint8Array<ArrayBuffer>;
}

export function oldUnpackBase(packed: Uint8Array): Painting {
  const { header, body } = split(inflateSync(packed));
  const base = header as BaseHeader;
  let at = 0;
  const snapshot: DocumentSnapshot = {
    width: base.width,
    height: base.height,
    activeLayerId: base.activeLayerId,
    paper: base.paper,
    ...(base.root === undefined ? {} : { root: base.root, groups: base.groups ?? [] }),
    layers: base.layers.map(({ keys, mask, ...layer }) => {
      const read = (names: readonly number[]) => {
        const tiles: TileMap = new Map();
        for (const key of names) {
          const tile = new Uint8ClampedArray(TILE_BYTES);
          tile.set(body.subarray(at, at + TILE_BYTES));
          at += TILE_BYTES;
          tiles.set(key, tile as Tile);
        }
        return tiles;
      };
      const tiles = read(keys);
      return {
        ...layer,
        tiles,
        mask:
          mask === undefined || mask === null
            ? null
            : { tiles: read(mask.keys), fill: mask.fill, enabled: mask.enabled },
      };
    }),
  };
  const painting = Painting.fromSnapshot(snapshot);
  painting.layerCounters = base;
  // Neither is part of a saved painting, and both decide what the next edit in the log changes.
  if (base.selection !== undefined) {
    const { width, height } = base.selection;
    painting.selection = { bounds: base.selection, mask: body.slice(at, at + width * height) };
  }
  if (base.editingMask === true) painting.selectLayer(base.activeLayerId, true);
  return painting;
}
