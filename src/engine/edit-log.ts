import { deflateSync, inflateSync, strFromU8, strToU8 } from "fflate";

import type { Adjustment } from "./adjust";
import type { BlendMode } from "./blend";
import type { Sample, StrokeSettings } from "./brush";
import type { Rect } from "./geometry";
import {
  Painting,
  WHITE_PAPER,
  type FillOptions,
  type GroupBlend,
  type GroupId,
  type LayerId,
  type Paper,
} from "./painting";
import { inflateInto } from "./pixel-inflate";
import type { DocumentSnapshot, LayerSnapshot } from "./project-file";
import {
  combineSelections,
  featherSelection,
  growSelection,
  invertSelection,
  selectAll,
  selectionFromPolygon,
  translateSelection,
  type SelectionMode,
} from "./selection";
import type { Selection } from "./selection";
import { isPacked, joinDeflate, packPiece, packTile, packTilePiece } from "./tile-codec";
import { TILE_BYTES, type Tile, type TileMap } from "./tiles";
import type { Affine } from "./transform";

export type LayerFieldEdit =
  | { readonly field: "name"; readonly value: string }
  | { readonly field: "visible"; readonly value: boolean }
  | { readonly field: "opacity"; readonly value: number }
  | { readonly field: "blend"; readonly value: BlendMode }
  | { readonly field: "clipped"; readonly value: boolean }
  | { readonly field: "locked"; readonly value: boolean }
  | { readonly field: "alphaLocked"; readonly value: boolean }
  /** Only found in logs from before there were groups. */
  | { readonly field: "folder"; readonly value: string | null }
  | { readonly field: "folderHidden"; readonly value: boolean };

export type GroupFieldEdit =
  | { readonly field: "name"; readonly value: string }
  | { readonly field: "visible"; readonly value: boolean }
  | { readonly field: "opacity"; readonly value: number }
  | { readonly field: "blend"; readonly value: GroupBlend }
  | { readonly field: "locked"; readonly value: boolean };

/**
 * Everything that changes a painting, in a form that can be stored and applied again. Live editing
 * and replay go through `applyEdit`, so what a timelapse repaints is what was painted.
 */
export type Edit =
  | { readonly type: "undo" }
  | { readonly type: "redo" }
  | {
      readonly type: "selection.set";
      readonly polygon: readonly number[];
      readonly mode: SelectionMode;
    }
  | { readonly type: "selection.all" }
  | { readonly type: "selection.invert" }
  | { readonly type: "selection.deselect" }
  | { readonly type: "selection.erase" }
  | {
      readonly type: "selection.wand";
      readonly x: number;
      readonly y: number;
      readonly tolerance: number;
      readonly contiguous: boolean;
      readonly allLayers: boolean;
      readonly mode: SelectionMode;
    }
  | { readonly type: "selection.layer"; readonly id: LayerId; readonly mode: SelectionMode }
  | { readonly type: "selection.move"; readonly dx: number; readonly dy: number }
  | {
      readonly type: "selection.edge";
      readonly change: "feather" | "grow" | "shrink";
      readonly amount: number;
    }
  | { readonly type: "layer.add" }
  | { readonly type: "layer.remove"; readonly id: LayerId }
  | { readonly type: "layer.duplicate"; readonly id: LayerId }
  | { readonly type: "layer.merge"; readonly id: LayerId }
  | { readonly type: "layer.move"; readonly id: LayerId; readonly to: number }
  | { readonly type: "layer.select"; readonly id: LayerId; readonly mask?: boolean }
  | { readonly type: "layer.whiteToTransparent"; readonly id: LayerId }
  | {
      readonly type: "layer.field";
      readonly id: LayerId;
      readonly change: LayerFieldEdit;
      readonly gesture: number | null;
    }
  | {
      readonly type: "layers.arrange";
      readonly ids: readonly LayerId[];
      readonly to: number;
      readonly folder?: string | null;
    }
  | {
      readonly type: "layers.field";
      readonly ids: readonly LayerId[];
      readonly change: LayerFieldEdit;
    }
  | { readonly type: "layers.remove"; readonly ids: readonly LayerId[] }
  | { readonly type: "layers.merge"; readonly ids: readonly LayerId[] }
  | { readonly type: "layers.duplicate"; readonly ids: readonly LayerId[] }
  | { readonly type: "layers.clean" }
  /**
   * Folders became groups here. Only a log from before there were groups needs this. The id it
   * carries is what the live painting counted from, so a replay hands out the same ids.
   */
  | { readonly type: "layers.migrate"; readonly nextLayerId: number }
  | {
      readonly type: "layers.place";
      readonly ids: readonly number[];
      readonly parent: GroupId | null;
      readonly index: number;
    }
  | { readonly type: "group.create"; readonly ids: readonly number[]; readonly name?: string }
  | {
      readonly type: "group.field";
      readonly id: GroupId;
      readonly change: GroupFieldEdit;
      readonly gesture: number | null;
    }
  | { readonly type: "group.collapse"; readonly id: GroupId; readonly collapsed: boolean }
  | { readonly type: "group.ungroup"; readonly id: GroupId }
  | { readonly type: "group.merge"; readonly id: GroupId }
  | { readonly type: "mask.add"; readonly id: LayerId }
  | { readonly type: "mask.remove"; readonly id: LayerId }
  | { readonly type: "mask.apply"; readonly id: LayerId }
  | { readonly type: "mask.invert"; readonly id: LayerId }
  | { readonly type: "mask.enable"; readonly id: LayerId; readonly enabled: boolean }
  | ({ readonly type: "fill"; readonly x: number; readonly y: number } & FillOptions)
  | { readonly type: "paper"; readonly paper: Paper }
  | { readonly type: "layer.adjust"; readonly id: LayerId; readonly adjustment: Adjustment }
  | {
      readonly type: "canvas.size";
      readonly width: number;
      readonly height: number;
      readonly offsetX: number;
      readonly offsetY: number;
    }
  | {
      readonly type: "canvas.scale";
      readonly width: number;
      readonly height: number;
      readonly smooth: boolean;
    };

/** What is kept in the log: edits, plus the three kinds that carry their own stroke or pixels. */
export type LoggedEdit =
  | Edit
  | { readonly type: "transform.commit"; readonly matrix: Affine }
  | {
      readonly type: "stroke";
      readonly settings: StrokeSettings;
      /** Packed by `packStroke`. */
      readonly samples: Uint8Array;
      readonly sampleCount?: number;
    }
  | {
      readonly type: "raster";
      readonly kind: "import" | "paste";
      readonly name: string;
      readonly blob: number;
    }
  | {
      readonly type: "accept";
      readonly name: string;
      readonly opacity: number;
      readonly edit: Rect;
      readonly blob: number;
    }
  /** Recording resumed here, so the replay picks up from this picture of the whole painting. */
  | { readonly type: "rebase"; readonly blob: number }
  /** The painting was closed and opened here, which ends its undo steps and its selection. */
  | { readonly type: "reopened" };

const EDIT_TYPES = new Set<string>([
  "undo",
  "redo",
  "selection.set",
  "selection.all",
  "selection.invert",
  "selection.deselect",
  "selection.erase",
  "selection.wand",
  "selection.layer",
  "selection.move",
  "selection.edge",
  "layer.add",
  "layer.remove",
  "layer.duplicate",
  "layer.merge",
  "layer.move",
  "layer.select",
  "layer.whiteToTransparent",
  "layer.field",
  "layers.arrange",
  "layers.field",
  "layers.remove",
  "layers.merge",
  "layers.duplicate",
  "layers.clean",
  "layers.migrate",
  "layers.place",
  "group.create",
  "group.field",
  "group.collapse",
  "group.ungroup",
  "group.merge",
  "mask.add",
  "mask.remove",
  "mask.apply",
  "mask.invert",
  "mask.enable",
  "fill",
  "paper",
  "layer.adjust",
  "canvas.size",
  "canvas.scale",
]);

export function isEdit(command: { readonly type: string }): command is Edit {
  return EDIT_TYPES.has(command.type);
}

/** Applies one edit, returning what needs redrawing. */
export function applyEdit(painting: Painting, edit: Edit): Rect | null {
  const { width, height, bounds } = painting;
  switch (edit.type) {
    case "undo":
      return painting.undo();
    case "redo":
      return painting.redo();
    case "selection.set":
      painting.setSelection(
        combineSelections(
          painting.selection,
          selectionFromPolygon(edit.polygon, width, height),
          edit.mode,
        ),
      );
      return null;
    case "selection.all":
      painting.setSelection(selectAll(width, height));
      return null;
    case "selection.invert":
      painting.setSelection(invertSelection(painting.selection, width, height));
      return null;
    case "selection.deselect":
      painting.setSelection(null);
      return null;
    case "selection.erase":
      return painting.clearSelected();
    case "selection.wand": {
      const { x, y, tolerance, contiguous, allLayers, mode } = edit;
      const picked = painting.colorSelection(x, y, tolerance, contiguous, allLayers);
      if (picked !== null) {
        painting.setSelection(combineSelections(painting.selection, picked, mode));
      }
      return null;
    }
    case "selection.layer": {
      const picked = painting.paintSelection(edit.id);
      if (picked !== null) {
        painting.setSelection(combineSelections(painting.selection, picked, edit.mode));
      }
      return null;
    }
    case "selection.move": {
      const moved =
        painting.selection === null
          ? null
          : translateSelection(painting.selection, edit.dx, edit.dy, width, height);
      if (moved !== null) painting.setSelection(moved);
      return null;
    }
    case "selection.edge": {
      if (painting.selection === null) return null;
      const changed =
        edit.change === "feather"
          ? featherSelection(painting.selection, edit.amount, width, height)
          : growSelection(
              painting.selection,
              edit.change === "grow" ? edit.amount : -edit.amount,
              width,
              height,
            );
      if (changed !== null) painting.setSelection(changed);
      return null;
    }
    case "layer.add":
      painting.addLayer();
      return null;
    case "layer.remove":
      painting.removeLayer(edit.id);
      return bounds;
    case "layer.duplicate":
      painting.duplicateLayer(edit.id);
      return bounds;
    case "layer.merge":
      return painting.mergeDown(edit.id);
    case "layer.move":
      painting.moveLayer(edit.id, edit.to);
      return bounds;
    case "layer.select":
      painting.selectLayer(edit.id, edit.mask === true);
      return null;
    case "layer.whiteToTransparent":
      return painting.whiteToTransparent(edit.id);
    case "layer.field":
      painting.setLayerField(edit.id, edit.change.field, edit.change.value, edit.gesture);
      return edit.change.field === "name" ? null : bounds;
    case "layers.arrange":
      painting.arrangeLayers(edit.ids, edit.to, edit.folder);
      return bounds;
    case "layers.field":
      painting.setLayersField(edit.ids, edit.change.field, edit.change.value);
      return bounds;
    case "layers.remove":
      painting.removeLayers(edit.ids);
      return bounds;
    case "layers.merge":
      return painting.mergeLayers(edit.ids);
    case "layers.duplicate":
      painting.duplicateLayers(edit.ids);
      return bounds;
    case "layers.clean":
      painting.removeEmptyLayers();
      return bounds;
    case "layers.migrate":
      painting.layerCounters = { ...painting.layerCounters, nextLayerId: edit.nextLayerId };
      painting.migrateFolders();
      return bounds;
    case "layers.place":
      painting.placeNodes(edit.ids, edit.parent, edit.index);
      return bounds;
    case "group.create":
      painting.groupNodes(edit.ids, edit.name);
      return bounds;
    case "group.field":
      painting.setGroupField(edit.id, edit.change.field, edit.change.value, edit.gesture);
      return edit.change.field === "name" ? null : bounds;
    case "group.collapse":
      painting.setGroupCollapsed(edit.id, edit.collapsed);
      return null;
    case "group.ungroup":
      painting.ungroup(edit.id);
      return bounds;
    case "group.merge":
      return painting.mergeGroup(edit.id);
    case "mask.add":
      painting.addMask(edit.id);
      return bounds;
    case "mask.remove":
      painting.removeMask(edit.id);
      return bounds;
    case "mask.apply":
      painting.applyMask(edit.id);
      return bounds;
    case "mask.invert":
      return painting.invertMask(edit.id);
    case "mask.enable":
      painting.setMaskEnabled(edit.id, edit.enabled);
      return bounds;
    case "fill": {
      const { x, y, color, opacity, tolerance, expand, allLayers } = edit;
      return painting.fill(x, y, { color, opacity, tolerance, expand, allLayers });
    }
    case "paper":
      return painting.setPaper(edit.paper);
    case "layer.adjust":
      return painting.adjustLayer(edit.id, edit.adjustment);
    case "canvas.size":
      return painting.resizeCanvas(edit.width, edit.height, edit.offsetX, edit.offsetY);
    case "canvas.scale":
      return painting.scaleCanvas(edit.width, edit.height, edit.smooth);
  }
}

// Pen samples

const COORDINATE_STEPS = 32;
const PRESSURE_STEPS = 1023;
const TILT_STEPS = 255;
const AZIMUTH_STEPS = 1023;
const TURN = Math.PI * 2;

type SampleInts = readonly [number, number, number, number, number];

/** Missing tilt and azimuth are stored as zero, so real values start at one. */
function toInts({ x, y, pressure, tilt, azimuth }: Sample): SampleInts {
  const turned = azimuth === undefined ? 0 : ((azimuth % TURN) + TURN) % TURN;
  return [
    Math.round(x * COORDINATE_STEPS),
    Math.round(y * COORDINATE_STEPS),
    Math.round(pressure * PRESSURE_STEPS),
    tilt === undefined ? 0 : Math.round(tilt * TILT_STEPS) + 1,
    azimuth === undefined ? 0 : Math.round((turned / TURN) * AZIMUTH_STEPS) + 1,
  ];
}

function fromInts([x, y, pressure, tilt, azimuth]: SampleInts): Sample {
  const sample: { x: number; y: number; pressure: number; tilt?: number; azimuth?: number } = {
    x: x / COORDINATE_STEPS,
    y: y / COORDINATE_STEPS,
    pressure: pressure / PRESSURE_STEPS,
  };
  if (tilt !== 0) sample.tilt = (tilt - 1) / TILT_STEPS;
  if (azimuth !== 0) sample.azimuth = ((azimuth - 1) / AZIMUTH_STEPS) * TURN;
  return sample;
}

/**
 * Rounds samples to what the log can hold, finer than anything a pen can resolve. Live painting
 * uses the rounded values too, so that a replay repaints exactly the same marks.
 */
export function quantizeSamples(samples: readonly Sample[]): readonly Sample[] {
  return samples.map((sample) => fromInts(toInts(sample)));
}

function writeVarint(out: number[], value: number): void {
  let rest = value >= 0 ? value * 2 : -value * 2 - 1;
  while (rest >= 128) {
    out.push((rest % 128) + 128);
    rest = Math.floor(rest / 128);
  }
  out.push(rest);
}

class Reader {
  readonly #bytes: Uint8Array;
  #at = 0;

  constructor(bytes: Uint8Array) {
    this.#bytes = bytes;
  }

  varint(): number {
    let value = 0;
    let scale = 1;
    for (;;) {
      const byte = this.#bytes[this.#at] as number;
      this.#at += 1;
      value += (byte & 127) * scale;
      if (byte < 128) break;
      scale *= 128;
    }
    return value % 2 === 0 ? value / 2 : -(value + 1) / 2;
  }
}

/** Packs a stroke's samples, keeping how they arrived, since brushes step from batch to batch. */
export function packStroke(batches: readonly (readonly Sample[])[]): Uint8Array {
  const out: number[] = [];
  writeVarint(out, batches.length);
  const previous = [0, 0, 0, 0, 0];
  for (const batch of batches) {
    writeVarint(out, batch.length);
    for (const sample of batch) {
      toInts(sample).forEach((value, field) => {
        writeVarint(out, value - (previous[field] as number));
        previous[field] = value;
      });
    }
  }
  return Uint8Array.from(out);
}

export function unpackStroke(bytes: Uint8Array): Sample[][] {
  const reader = new Reader(bytes);
  const previous: [number, number, number, number, number] = [0, 0, 0, 0, 0];
  const batches: Sample[][] = [];
  const count = reader.varint();
  for (let index = 0; index < count; index += 1) {
    const size = reader.varint();
    const batch: Sample[] = [];
    for (let item = 0; item < size; item += 1) {
      for (let field = 0; field < 5; field += 1) {
        previous[field] = (previous[field] as number) + reader.varint();
      }
      batch.push(fromInts(previous));
    }
    batches.push(batch);
  }
  return batches;
}

// Storage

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

/**
 * Inflates a header and what follows it. The header says how much follows, so it is read first,
 * and the whole is then inflated once into a buffer of exactly the right size. Left to guess, an
 * inflater copies a picture of a whole painting several times over as it grows.
 */
function inflateJoined(
  packed: Uint8Array,
  bodySize: (header: unknown) => number,
): { header: unknown; body: Uint8Array } {
  try {
    const prefix = new Uint8Array(4);
    inflateInto(packed, prefix, true);
    const headerSize = 4 + new DataView(prefix.buffer).getUint32(0, true);
    const start = new Uint8Array(headerSize);
    if (inflateInto(packed, start, true) === headerSize) {
      const { header } = split(start);
      const all = new Uint8Array(headerSize + bodySize(header));
      if (inflateInto(packed, all) === all.length)
        return { header, body: all.subarray(headerSize) };
    }
  } catch {
    // Anything unexpected is left to the general inflater, which reads whatever is really there.
  }
  return split(inflateSync(packed));
}

function concatenate(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** One stored run of edits. The JSON says where each stroke's samples are in the bytes after it. */
export function encodeChunk(edits: readonly LoggedEdit[]): Uint8Array<ArrayBuffer> {
  const parts: Uint8Array[] = [];
  let offset = 0;
  const header = edits.map((edit) => {
    if (edit.type !== "stroke") return edit;
    const { samples, ...rest } = edit;
    const located = { ...rest, samples: [offset, samples.length] };
    parts.push(samples);
    offset += samples.length;
    return located;
  });
  return deflateSync(joined(header, concatenate(parts)), { level: 6 }) as Uint8Array<ArrayBuffer>;
}

export function decodeChunk(packed: Uint8Array): readonly LoggedEdit[] {
  const { header, body } = split(inflateSync(packed));
  return (header as (LoggedEdit | { type: "stroke"; samples: [number, number] })[]).map((edit) => {
    if (edit.type !== "stroke") return edit;
    const [offset, length] = edit.samples as unknown as [number, number];
    return { ...edit, samples: body.slice(offset, offset + length) } as LoggedEdit;
  });
}

/** How much a stroke counts for when spreading video frames over a session. */
export function sampleCount(bytes: Uint8Array): number {
  return unpackStroke(bytes).reduce((sum, batch) => sum + batch.length, 0);
}

/**
 * Pixels the log keeps, as one DEFLATE stream of a header and then every tile. Each tile is
 * compressed apart and the pieces joined, so a tile the autosave already compressed is not
 * compressed again, and the other way round.
 */
export function packTiles(tiles: TileMap): Uint8Array<ArrayBuffer> {
  const keys = [...tiles.keys()];
  const pieces = [packPiece(joined(keys, new Uint8Array(0)))];
  for (const tile of tiles.values()) pieces.push(packTilePiece(tile));
  return joinDeflate(pieces);
}

/** Compresses whatever has not been yet, a tile at a time, so `pause` can let painting go on. */
async function packAhead(tiles: Iterable<Tile>, pause: () => Promise<void>): Promise<void> {
  for (const tile of tiles) {
    if (isPacked(tile)) continue;
    packTile(tile);
    await pause();
  }
}

/** `packTiles`, giving way between tiles. Committed tiles never change, so waiting is safe. */
export async function packTilesGently(
  tiles: TileMap,
  pause: () => Promise<void>,
): Promise<Uint8Array<ArrayBuffer>> {
  await packAhead(tiles.values(), pause);
  return packTiles(tiles);
}

export function unpackTiles(packed: Uint8Array): TileMap {
  const { header, body } = inflateJoined(
    packed,
    (keys) => (keys as readonly number[]).length * TILE_BYTES,
  );
  const tiles: TileMap = new Map();
  (header as number[]).forEach((key, index) => {
    tiles.set(key, new Uint8ClampedArray(body.slice(index * TILE_BYTES, (index + 1) * TILE_BYTES)));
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

/** Everything `packBase` needs, taken in an instant, so the compressing can happen later. */
export interface BaseCapture {
  readonly header: BaseHeader;
  readonly tiles: readonly Tile[];
  readonly selection: Selection | null;
}

/**
 * Notes the state a log starts from. Tiles and selections are never changed once made, so what is
 * captured stays true while painting goes on.
 */
export function captureBase(painting: Painting): BaseCapture {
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
      for (const tile of map.values()) tiles.push(tile);
      if (mask === undefined || mask === null)
        return { ...layer, keys: [...map.keys()], mask: null };
      for (const tile of mask.tiles.values()) tiles.push(tile);
      return {
        ...layer,
        keys: [...map.keys()],
        mask: { keys: [...mask.tiles.keys()], fill: mask.fill, enabled: mask.enabled },
      };
    }),
  };
  return { header, tiles, selection };
}

/** One DEFLATE stream of the header, every tile, and then the selection's coverage. */
function packCapture({ header, tiles, selection }: BaseCapture): Uint8Array<ArrayBuffer> {
  const pieces = [packPiece(joined(header, new Uint8Array(0)))];
  for (const tile of tiles) pieces.push(packTilePiece(tile));
  if (selection !== null) pieces.push(packPiece(selection.mask));
  return joinDeflate(pieces);
}

/** The state a log starts from, for a painting that existed before it was being recorded. */
export function packBase(painting: Painting): Uint8Array<ArrayBuffer> {
  return packCapture(captureBase(painting));
}

/**
 * `packBase` for the thread that paints. Opening a painting used to freeze it for as long as every
 * tile took to compress. This gives way between tiles, and skips any already compressed.
 */
export async function packBaseGently(
  capture: BaseCapture,
  pause: () => Promise<void>,
): Promise<Uint8Array<ArrayBuffer>> {
  await packAhead(capture.tiles, pause);
  return packCapture(capture);
}

function baseBodySize(header: unknown): number {
  const base = header as BaseHeader;
  let tiles = 0;
  for (const layer of base.layers) tiles += layer.keys.length + (layer.mask?.keys.length ?? 0);
  const selection = base.selection === undefined ? 0 : base.selection.width * base.selection.height;
  return tiles * TILE_BYTES + selection;
}

export function unpackBase(packed: Uint8Array): Painting {
  const { header, body } = inflateJoined(packed, baseBodySize);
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
          tiles.set(key, new Uint8ClampedArray(body.slice(at, at + TILE_BYTES)));
          at += TILE_BYTES;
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

/** Applies a logged edit to a painting that was rebuilt from the log. */
export function replayEdit(
  painting: Painting,
  edit: LoggedEdit,
  tiles: TileMap | null,
  onBatch?: (dirty: Rect | null, samples: number) => void,
): Rect | null {
  if (edit.type === "rebase" || edit.type === "reopened") return null;
  switch (edit.type) {
    case "stroke": {
      if (!painting.beginStroke(edit.settings)) return null;
      for (const batch of unpackStroke(edit.samples)) {
        const dirty = painting.addSamples(batch);
        onBatch?.(dirty, batch.length);
      }
      return painting.endStroke();
    }
    case "transform.commit":
      painting.beginTransform();
      return painting.commitTransform(edit.matrix);
    case "raster":
      if (tiles === null) return null;
      if (edit.kind === "paste") painting.pasteLayer(edit.name, tiles);
      else painting.addRasterLayer(edit.name, tiles);
      return painting.bounds;
    case "accept":
      if (tiles === null) return null;
      painting.setProposal({ edit: edit.edit, tiles, opacity: edit.opacity });
      return painting.acceptProposal(edit.name);
    default:
      return applyEdit(painting, edit);
  }
}

/** A new, empty painting, as a log with no starting image begins. */
export function emptyPainting(width: number, height: number, paper: Paper): Painting {
  const painting = new Painting(width, height);
  painting.paper = paper ?? null;
  return painting;
}

export { WHITE_PAPER };
