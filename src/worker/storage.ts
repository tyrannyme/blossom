import type { BlendMode } from "../engine/blend";
import type { JournalEntry } from "../engine/journal";
import type { DocumentSnapshot, GroupSnapshot, LayerSnapshot } from "../engine/project-file";
import { createTileReader, isPacked, packTile } from "../engine/tile-codec";
import type { Tile, TileMap } from "../engine/tiles";
import type { LogPosition } from "./history";

const DATABASE = "blossom";
const TILES = "tiles";
const DOCUMENTS = "documents";
const FRAMES = "timelapse";
const HISTORY = "history";
const PAINTINGS = "paintings";
/** The one painting from before there were several. Its log keeps its unprefixed keys. */
const LEGACY_ID = "current";
const RECORD_VERSION = 1;
/** Compression gives way this often, so painting right after a save does not stutter. */
const SLICE_MS = 4;

interface StoredLayer {
  readonly id: number;
  readonly name: string;
  readonly visible: boolean;
  readonly opacity: number;
  /** Missing from paintings saved before blend modes and clipping. */
  readonly blend?: BlendMode;
  readonly clipped?: boolean;
  /** Missing from paintings saved before layers could be locked. */
  readonly locked?: boolean;
  readonly alphaLocked?: boolean;
  /** Missing from paintings saved before there were masks. */
  readonly mask?: {
    readonly fill: 0 | 255;
    readonly enabled: boolean;
    readonly tiles: readonly (readonly [number, number])[];
  } | null;
  /** Only paintings from before there were groups have these. */
  readonly folder?: string | null;
  readonly folderHidden?: boolean;
  /** Pairs of tile key and stored tile id. */
  readonly tiles: readonly (readonly [number, number])[];
}

interface StoredDocument {
  readonly version: number;
  readonly width: number;
  readonly height: number;
  readonly activeLayerId: number;
  readonly layers: readonly StoredLayer[];
  /** Missing from paintings saved before there were groups. */
  readonly root?: readonly number[];
  readonly groups?: readonly GroupSnapshot[];
  readonly nextLayerId?: number;
  readonly nextLayerNumber?: number;
  readonly nextGroupNumber?: number;
  readonly journal?: readonly JournalEntry[];
  /** Which recorded edits this save includes. Older ones do not say. */
  readonly logPosition?: LogPosition;
  /** Null is transparent. Paintings from before there was a choice leave it out, meaning white. */
  readonly paper?: readonly [number, number, number] | null;
}

function promised<Result>(request: IDBRequest<Result>): Promise<Result> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed."));
  });
}

export interface PaintingEntry {
  readonly id: string;
  readonly name: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly width: number;
  readonly height: number;
  /** A small PNG, or null until the painting has been shown once. */
  readonly thumbnail: ArrayBuffer | null;
  /** When it was last opened, which is where a visit picks up. Older entries have none. */
  readonly openedAt?: number;
}

function open(): Promise<IDBDatabase> {
  const request = indexedDB.open(DATABASE, 4);
  request.onupgradeneeded = () => {
    for (const name of [TILES, DOCUMENTS, HISTORY, PAINTINGS]) {
      if (!request.result.objectStoreNames.contains(name)) request.result.createObjectStore(name);
    }
    // Frames only ever existed in test builds, before timelapses became replays.
    if (request.result.objectStoreNames.contains(FRAMES)) {
      request.result.deleteObjectStore(FRAMES);
    }
  };
  return promised(request);
}

const newPaintingId = () => `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

/** Every painting in this browser. Each one's contents are reached through `store`. */
export class Library {
  readonly #database: IDBDatabase;
  #nextTile: number;

  private constructor(database: IDBDatabase, nextTile: number) {
    this.#database = database;
    this.#nextTile = nextTile;
  }

  static async open(): Promise<Library> {
    const database = await open();
    const tiles = database.transaction(TILES, "readonly").objectStore(TILES);
    const last = await promised(tiles.openKeyCursor(null, "prev"));
    const library = new Library(database, typeof last?.key === "number" ? last.key + 1 : 1);
    await library.#adoptLegacy();
    await library.#bringBackSetAside();
    return library;
  }

  /** The painting from before there was a Sketchbook becomes its first page. */
  async #adoptLegacy(): Promise<void> {
    const transaction = this.#database.transaction([DOCUMENTS, PAINTINGS], "readwrite");
    const record = (await promised(transaction.objectStore(DOCUMENTS).get(LEGACY_ID))) as
      | StoredDocument
      | undefined;
    if (record === undefined) return;
    const paintings = transaction.objectStore(PAINTINGS);
    if ((await promised(paintings.getKey(LEGACY_ID))) !== undefined) return;
    const now = Date.now();
    const entry: PaintingEntry = {
      id: LEGACY_ID,
      name: "Untitled",
      createdAt: now,
      updatedAt: now,
      width: record.width,
      height: record.height,
      thumbnail: null,
    };
    paintings.put(entry, LEGACY_ID);
    await done(transaction);
  }

  /**
   * Earlier versions hid a painting that failed to open under another key, where nothing could reach
   * it. Often only the reading had failed, so they go back in the Sketchbook.
   */
  async #bringBackSetAside(): Promise<void> {
    const prefix = "damaged:";
    const transaction = this.#database.transaction([DOCUMENTS, PAINTINGS], "readwrite");
    const documents = transaction.objectStore(DOCUMENTS);
    const paintings = transaction.objectStore(PAINTINGS);
    const range = IDBKeyRange.bound(prefix, `${prefix}\uffff`);
    for (const key of (await promised(documents.getAllKeys(range))) as string[]) {
      const id = key.slice(prefix.length);
      const record = (await promised(documents.get(key))) as StoredDocument | undefined;
      if (record === undefined || (await promised(documents.getKey(id))) !== undefined) continue;
      const entry: PaintingEntry = {
        id,
        name: "Recovered painting",
        createdAt: 0,
        updatedAt: 0,
        width: record.width,
        height: record.height,
        thumbnail: null,
      };
      documents.put(record, id);
      documents.delete(key);
      paintings.put(entry, id);
    }
    await done(transaction);
  }

  claimTileId(): number {
    const id = this.#nextTile;
    this.#nextTile += 1;
    return id;
  }

  /** Newest first, so the first one is what the artist was last working on. */
  async list(): Promise<readonly PaintingEntry[]> {
    const store = this.#database.transaction(PAINTINGS, "readonly").objectStore(PAINTINGS);
    const entries = (await promised(store.getAll())) as PaintingEntry[];
    return entries.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async create(name: string, width: number, height: number): Promise<string> {
    const id = newPaintingId();
    const now = Date.now();
    const entry: PaintingEntry = {
      id,
      name,
      createdAt: now,
      updatedAt: now,
      width,
      height,
      thumbnail: null,
    };
    const transaction = this.#database.transaction(PAINTINGS, "readwrite");
    transaction.objectStore(PAINTINGS).put(entry, id);
    await done(transaction);
    return id;
  }

  store(id: string): PaintingStore {
    return new PaintingStore(this.#database, this, id);
  }

  async #changeEntry(id: string, change: Partial<PaintingEntry>): Promise<void> {
    const transaction = this.#database.transaction(PAINTINGS, "readwrite");
    const paintings = transaction.objectStore(PAINTINGS);
    const entry = (await promised(paintings.get(id))) as PaintingEntry | undefined;
    if (entry === undefined) return;
    paintings.put({ ...entry, ...change }, id);
    await done(transaction);
  }

  rename(id: string, name: string): Promise<void> {
    return this.#changeEntry(id, { name });
  }

  setThumbnail(id: string, thumbnail: ArrayBuffer): Promise<void> {
    return this.#changeEntry(id, { thumbnail });
  }

  noteOpened(id: string): Promise<void> {
    return this.#changeEntry(id, { openedAt: Date.now() });
  }

  /** Where the artist left off, which is the last painting opened or changed. */
  async latest(except?: string): Promise<PaintingEntry | undefined> {
    const when = ({ openedAt = 0, updatedAt }: PaintingEntry) => Math.max(openedAt, updatedAt);
    const others = (await this.list()).filter(({ id }) => id !== except);
    return others.sort((a, b) => when(b) - when(a))[0];
  }

  /** Tiles, the document, and the log all go in one transaction, so nothing is left behind. */
  async remove(id: string): Promise<void> {
    const keys = await this.store(id).historyStoreKeys();
    const transaction = this.#database.transaction(
      [TILES, DOCUMENTS, HISTORY, PAINTINGS],
      "readwrite",
    );
    const documents = transaction.objectStore(DOCUMENTS);
    const record = (await promised(documents.get(id))) as StoredDocument | undefined;
    const tiles = transaction.objectStore(TILES);
    for (const layer of record?.layers ?? []) {
      for (const [, tile] of layer.tiles) tiles.delete(tile);
      for (const [, tile] of layer.mask?.tiles ?? []) tiles.delete(tile);
    }
    documents.delete(id);
    const history = transaction.objectStore(HISTORY);
    for (const key of keys) history.delete(key);
    transaction.objectStore(PAINTINGS).delete(id);
    await done(transaction);
  }

  /** The copy gets tiles of its own, so changing or deleting either one cannot touch the other. */
  async duplicate(id: string, name: string): Promise<string> {
    const transaction = this.#database.transaction([TILES, DOCUMENTS, PAINTINGS], "readwrite");
    const documents = transaction.objectStore(DOCUMENTS);
    const paintings = transaction.objectStore(PAINTINGS);
    const tiles = transaction.objectStore(TILES);
    const record = (await promised(documents.get(id))) as StoredDocument | undefined;
    const entry = (await promised(paintings.get(id))) as PaintingEntry | undefined;
    if (entry === undefined) throw new Error("That painting is gone.");
    const copyId = newPaintingId();
    const now = Date.now();
    paintings.put({ ...entry, id: copyId, name, createdAt: now, updatedAt: now }, copyId);
    if (record !== undefined) {
      const layers: StoredLayer[] = [];
      // Every tile is asked for at once, and written as it arrives, so the copy takes one trip to
      // the database and not one per tile. A failure aborts the transaction, and so the whole copy.
      const copyTiles = (source: readonly (readonly [number, number])[]) =>
        source.map(([key, tile]) => {
          const fresh = this.claimTileId();
          const request = tiles.get(tile);
          request.onsuccess = () => tiles.put(request.result, fresh);
          return [key, fresh] as const;
        });
      for (const layer of record.layers) {
        layers.push({
          ...layer,
          tiles: copyTiles(layer.tiles),
          mask:
            layer.mask === undefined || layer.mask === null
              ? null
              : { ...layer.mask, tiles: copyTiles(layer.mask.tiles) },
        });
      }
      documents.put({ ...record, layers, journal: [] }, copyId);
    }
    await done(transaction);
    return copyId;
  }
}

/**
 * Keeps one painting across reloads. Tiles and the document that names them commit in one
 * transaction, so what is on disk is always one complete save, never a partial one. Committed tiles
 * never change, so each save writes only the tiles the last one did not have.
 */
export class PaintingStore {
  readonly #database: IDBDatabase;
  readonly #library: Library;
  readonly #id: string;
  readonly #prefix: string;
  readonly #ids = new WeakMap<Tile, number>();
  #stored = new Set<number>();
  /** Where the log was when the painting last loaded was saved. */
  logPosition: LogPosition | null = null;

  constructor(database: IDBDatabase, library: Library, id: string) {
    this.#database = database;
    this.#library = library;
    this.#id = id;
    this.#prefix = id === LEGACY_ID ? "" : `${id}/`;
  }

  async load(): Promise<DocumentSnapshot | null> {
    const transaction = this.#database.transaction([TILES, DOCUMENTS], "readonly");
    const record = (await promised(transaction.objectStore(DOCUMENTS).get(this.#id))) as
      | StoredDocument
      | undefined;
    if (record === undefined) return null;
    if (record.version !== RECORD_VERSION) {
      throw new Error("It was saved by a newer version of Blossom. Reload the page to update.");
    }
    const tileStore = transaction.objectStore(TILES);
    const readTile = createTileReader();
    const readTiles = (entries: readonly (readonly [number, number])[]) =>
      Promise.all(
        entries.map(async ([key, id]) => {
          const packed = (await promised(tileStore.get(id))) as ArrayBuffer | undefined;
          if (packed === undefined) throw new Error("A saved tile is missing.");
          // Read straight into the tile, and kept as they are, so that saving this painting to a
          // file later has nothing left to compress.
          return [key, id, readTile(new Uint8Array(packed))] as const;
        }),
      );
    const resolved = await Promise.all(
      record.layers.map(
        async (layer) =>
          [await readTiles(layer.tiles), await readTiles(layer.mask?.tiles ?? [])] as const,
      ),
    );

    const stored = new Set<number>();
    const collect = (entries: readonly (readonly [number, number, Tile])[]) => {
      const tiles: TileMap = new Map();
      for (const [key, id, tile] of entries) {
        tiles.set(key, tile);
        this.#ids.set(tile, id);
        stored.add(id);
      }
      return tiles;
    };
    const layers: LayerSnapshot[] = record.layers.map((layer, index) => {
      const [paint = [], shape = []] = resolved[index] ?? [];
      const tiles = collect(paint);
      return {
        id: layer.id,
        name: layer.name,
        visible: layer.visible,
        opacity: layer.opacity,
        blend: layer.blend ?? "normal",
        clipped: layer.clipped ?? false,
        locked: layer.locked ?? false,
        alphaLocked: layer.alphaLocked ?? false,
        mask:
          layer.mask === undefined || layer.mask === null
            ? null
            : { fill: layer.mask.fill, enabled: layer.mask.enabled, tiles: collect(shape) },
        folder: layer.folder ?? null,
        folderHidden: layer.folderHidden ?? false,
        tiles,
      };
    });
    this.#stored = stored;
    this.logPosition = record.logPosition ?? null;
    return {
      width: record.width,
      height: record.height,
      activeLayerId: record.activeLayerId,
      journal: record.journal ?? [],
      ...(record.paper === undefined ? {} : { paper: record.paper }),
      ...(record.root === undefined ? {} : { root: record.root, groups: record.groups ?? [] }),
      ...(record.nextLayerId === undefined ? {} : { nextLayerId: record.nextLayerId }),
      ...(record.nextLayerNumber === undefined ? {} : { nextLayerNumber: record.nextLayerNumber }),
      ...(record.nextGroupNumber === undefined ? {} : { nextGroupNumber: record.nextGroupNumber }),
      layers,
    };
  }

  // The edit log lives apart from the painting, since losing some of it costs only a timelapse.

  async historyGet(key: string): Promise<unknown> {
    const store = this.#database.transaction(HISTORY, "readonly").objectStore(HISTORY);
    return promised(store.get(this.#prefix + key));
  }

  /** The keys as the database holds them, which only this class and the library need. */
  async historyStoreKeys(): Promise<readonly string[]> {
    const store = this.#database.transaction(HISTORY, "readonly").objectStore(HISTORY);
    if (this.#prefix !== "") {
      const range = IDBKeyRange.bound(this.#prefix, `${this.#prefix}\uffff`);
      return (await promised(store.getAllKeys(range))) as string[];
    }
    const all = (await promised(store.getAllKeys())) as string[];
    return all.filter((key) => !key.includes("/"));
  }

  async historyKeys(): Promise<readonly string[]> {
    const keys = await this.historyStoreKeys();
    return keys.map((key) => key.slice(this.#prefix.length));
  }

  async historyWrite(entries: readonly (readonly [string, unknown])[]): Promise<void> {
    const transaction = this.#database.transaction(HISTORY, "readwrite");
    const store = transaction.objectStore(HISTORY);
    for (const [key, value] of entries) store.put(value, this.#prefix + key);
    await done(transaction);
  }

  async historyDelete(keys: readonly string[]): Promise<void> {
    const transaction = this.#database.transaction(HISTORY, "readwrite");
    const store = transaction.objectStore(HISTORY);
    for (const key of keys) store.delete(this.#prefix + key);
    await done(transaction);
  }

  async historyClear(): Promise<void> {
    const keys = await this.historyStoreKeys();
    const transaction = this.#database.transaction(HISTORY, "readwrite");
    const store = transaction.objectStore(HISTORY);
    for (const key of keys) store.delete(key);
    await done(transaction);
  }

  async save(snapshot: DocumentSnapshot, logPosition?: LogPosition): Promise<void> {
    const additions: (readonly [number, ArrayBuffer])[] = [];
    const current = new Set<number>();
    const layers: StoredLayer[] = [];
    let sliceStarted = performance.now();
    const store = async (source: TileMap) => {
      const tiles: (readonly [number, number])[] = [];
      for (const [key, tile] of source) {
        let id = this.#ids.get(tile);
        if (id === undefined) {
          id = this.#library.claimTileId();
          this.#ids.set(tile, id);
        }
        if (!this.#stored.has(id) && !current.has(id)) {
          // A tile that a file or the timelapse log already compressed costs nothing here.
          const waited = !isPacked(tile);
          additions.push([id, packTile(tile).stream.buffer]);
          if (waited && performance.now() - sliceStarted > SLICE_MS) {
            await new Promise((resolve) => setTimeout(resolve, 0));
            sliceStarted = performance.now();
          }
        }
        current.add(id);
        tiles.push([key, id]);
      }
      return tiles;
    };
    for (const layer of snapshot.layers) {
      const tiles = await store(layer.tiles);
      const mask =
        layer.mask === undefined || layer.mask === null
          ? null
          : {
              fill: layer.mask.fill,
              enabled: layer.mask.enabled,
              tiles: await store(layer.mask.tiles),
            };
      layers.push({
        id: layer.id,
        name: layer.name,
        visible: layer.visible,
        opacity: layer.opacity,
        blend: layer.blend,
        clipped: layer.clipped,
        locked: layer.locked,
        alphaLocked: layer.alphaLocked ?? false,
        mask,
        ...(layer.folder === undefined || layer.folder === null ? {} : { folder: layer.folder }),
        ...(layer.folderHidden === true ? { folderHidden: true } : {}),
        tiles,
      });
    }
    const record: StoredDocument = {
      version: RECORD_VERSION,
      width: snapshot.width,
      height: snapshot.height,
      activeLayerId: snapshot.activeLayerId,
      journal: snapshot.journal ?? [],
      ...(logPosition === undefined ? {} : { logPosition }),
      paper: snapshot.paper === undefined ? [255, 255, 255] : snapshot.paper,
      ...(snapshot.root === undefined
        ? {}
        : { root: snapshot.root, groups: snapshot.groups ?? [] }),
      ...(snapshot.nextLayerId === undefined ? {} : { nextLayerId: snapshot.nextLayerId }),
      ...(snapshot.nextLayerNumber === undefined
        ? {}
        : { nextLayerNumber: snapshot.nextLayerNumber }),
      ...(snapshot.nextGroupNumber === undefined
        ? {}
        : { nextGroupNumber: snapshot.nextGroupNumber }),
      layers,
    };

    const transaction = this.#database.transaction([TILES, DOCUMENTS, PAINTINGS], "readwrite");
    const tiles = transaction.objectStore(TILES);
    for (const [id, packed] of additions) tiles.put(packed, id);
    transaction.objectStore(DOCUMENTS).put(record, this.#id);
    for (const id of this.#stored) {
      if (!current.has(id)) tiles.delete(id);
    }
    const paintings = transaction.objectStore(PAINTINGS);
    const entry = (await promised(paintings.get(this.#id))) as PaintingEntry | undefined;
    // Without its page in the Sketchbook a painting could never be found again, so it is not saved.
    if (entry === undefined) {
      transaction.abort();
      throw new Error("This painting is no longer in the Sketchbook.");
    }
    paintings.put(
      { ...entry, updatedAt: Date.now(), width: snapshot.width, height: snapshot.height },
      this.#id,
    );
    await done(transaction);
    this.#stored = current;
  }
}

function done(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error ?? new Error("The save was aborted."));
    transaction.onerror = () => reject(transaction.error ?? new Error("The save failed."));
  });
}
