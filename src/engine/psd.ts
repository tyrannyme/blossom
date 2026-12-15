import {
  initializeCanvas,
  readPsd,
  writePsdUint8Array,
  type BlendMode as PsdBlendMode,
  type Layer as PsdLayer,
  type PixelData,
  type Psd,
} from "ag-psd";

import type { BlendMode } from "./blend";
import { premultiply } from "./image";
import {
  blankMaskTile,
  isMaskTileBlank,
  maskTileBounds,
  multiplyMasks,
  type LayerMask,
  type MaskFill,
} from "./mask";
import { PASS_THROUGH, type GroupBlend } from "./painting";
import type { DocumentSnapshot, GroupSnapshot, LayerSnapshot, MaskSnapshot } from "./project-file";
import { forEachTile, TILE_SIZE, tileKey, tilesFromImage, type Tile, type TileMap } from "./tiles";

// The library only needs a canvas for thumbnails, which are skipped, and for blank pixels. Providing
// those directly keeps this working in a worker, and with no browser at all.
initializeCanvas(
  () => {
    throw new Error("PSD thumbnails are not used.");
  },
  (width, height) => ({
    width,
    height,
    data: new Uint8ClampedArray(width * height * 4),
    colorSpace: "srgb",
  }),
);

export function readPsdFile(bytes: ArrayBuffer | Uint8Array): Psd {
  const buffer =
    bytes instanceof Uint8Array
      ? bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
      : bytes;
  return readPsd(buffer as ArrayBuffer, {
    useImageData: true,
    skipThumbnail: true,
    skipLinkedFilesData: true,
  });
}

export function writePsdFile(psd: Psd): Uint8Array {
  return writePsdUint8Array(psd, { generateThumbnail: false, noBackground: true });
}

const TO_PSD: Readonly<Record<BlendMode, PsdBlendMode>> = {
  normal: "normal",
  multiply: "multiply",
  screen: "screen",
  overlay: "overlay",
  "soft-light": "soft light",
  "hard-light": "hard light",
  "color-dodge": "color dodge",
  "color-burn": "color burn",
  add: "linear dodge",
  darken: "darken",
  lighten: "lighten",
  color: "color",
  luminosity: "luminosity",
};

const FROM_PSD = new Map<PsdBlendMode, BlendMode>(
  (Object.entries(TO_PSD) as [BlendMode, PsdBlendMode][]).map(([ours, theirs]) => [theirs, ours]),
);

/** A colored background would otherwise be lost, since Photoshop only shows the layers. */
function paperLayer({ width, height, paper }: DocumentSnapshot): readonly PsdLayer[] {
  if (paper === undefined || paper === null || paper.every((channel) => channel === 255)) return [];
  const data = new Uint8ClampedArray(width * height * 4).fill(255);
  for (let at = 0; at < data.length; at += 4) data.set(paper, at);
  return [
    {
      name: "Background",
      left: 0,
      top: 0,
      right: width,
      bottom: height,
      imageData: { width, height, data },
    },
  ];
}

/** A layer's painted pixels, tightly cropped, with ordinary rather than premultiplied alpha. */
function layerToPsd(
  { name, visible, folderHidden, opacity, blend, clipped, alphaLocked, mask, tiles }: LayerSnapshot,
  documentWidth: number,
  documentHeight: number,
): PsdLayer {
  const layer: PsdLayer = {
    name,
    hidden: !visible || folderHidden === true,
    opacity,
    blendMode: TO_PSD[blend],
    clipping: clipped,
    ...(alphaLocked === true ? { protected: { transparency: true } } : {}),
    ...(mask === undefined || mask === null
      ? {}
      : { mask: maskToPsd(mask, documentWidth, documentHeight) }),
  };
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const [key, tile] of tiles) {
    const column = key % 65536;
    const row = Math.floor(key / 65536);
    for (let y = 0; y < TILE_SIZE; y += 1) {
      for (let x = 0; x < TILE_SIZE; x += 1) {
        if (tile[(y * TILE_SIZE + x) * 4 + 3] === 0) continue;
        left = Math.min(left, column * TILE_SIZE + x);
        right = Math.max(right, column * TILE_SIZE + x + 1);
        top = Math.min(top, row * TILE_SIZE + y);
        bottom = Math.max(bottom, row * TILE_SIZE + y + 1);
      }
    }
  }
  if (right < left) return layer;
  const width = right - left;
  const height = bottom - top;
  const data = new Uint8ClampedArray(width * height * 4);
  forEachTile({ x: left, y: top, width, height }, (column, row, x0, y0, x1, y1) => {
    const tile = tiles.get(tileKey(column, row));
    if (tile === undefined) return;
    for (let y = y0; y < y1; y += 1) {
      let source = ((y - row * TILE_SIZE) * TILE_SIZE + (x0 - column * TILE_SIZE)) * 4;
      let target = ((y - top) * width + (x0 - left)) * 4;
      for (let x = x0; x < x1; x += 1, source += 4, target += 4) {
        const alpha = tile[source + 3] as number;
        if (alpha === 0) continue;
        data[target] = ((tile[source] as number) * 255) / alpha;
        data[target + 1] = ((tile[source + 1] as number) * 255) / alpha;
        data[target + 2] = ((tile[source + 2] as number) * 255) / alpha;
        data[target + 3] = alpha;
      }
    }
  });
  return { ...layer, left, top, right, bottom, imageData: { width, height, data } };
}

function maskToPsd(mask: MaskSnapshot, width: number, height: number): PsdLayer["mask"] {
  const shared = { defaultColor: mask.fill, disabled: !mask.enabled };
  const bounds = maskTileBounds(mask, width, height);
  if (bounds === null) return { ...shared, left: 0, top: 0, right: 0, bottom: 0 };
  const data = new Uint8ClampedArray(bounds.width * bounds.height * 4);
  const blank = blankMaskTile(mask.fill);
  forEachTile(bounds, (column, row, left, top, right, bottom) => {
    const tile = mask.tiles.get(tileKey(column, row)) ?? blank;
    for (let y = top; y < bottom; y += 1) {
      for (let x = left; x < right; x += 1) {
        const value = tile[
          ((y - row * TILE_SIZE) * TILE_SIZE + (x - column * TILE_SIZE)) * 4
        ] as number;
        const at = ((y - bounds.y) * bounds.width + (x - bounds.x)) * 4;
        data[at] = value;
        data[at + 1] = value;
        data[at + 2] = value;
        data[at + 3] = 255;
      }
    }
  });
  return {
    ...shared,
    left: bounds.x,
    top: bounds.y,
    right: bounds.x + bounds.width,
    bottom: bounds.y + bounds.height,
    imageData: { width: bounds.width, height: bounds.height, data },
  };
}

function groupBlendToPsd(blend: GroupBlend): PsdBlendMode {
  return blend === PASS_THROUGH ? "pass through" : TO_PSD[blend];
}

/** Bottom layer first, which is also how the PSD library orders them. */
export function snapshotToPsd(
  snapshot: DocumentSnapshot,
  composite: { readonly width: number; readonly height: number; readonly data: Uint8ClampedArray },
): Psd {
  const { width, height } = snapshot;
  const layers = new Map(snapshot.layers.map((layer) => [layer.id, layer]));
  const groups = new Map(snapshot.groups?.map((group) => [group.id, group]));
  const toPsd = (id: number): PsdLayer => {
    const group = groups.get(id);
    if (group === undefined) return layerToPsd(layers.get(id) as LayerSnapshot, width, height);
    return {
      name: group.name,
      hidden: !group.visible,
      opacity: group.opacity,
      blendMode: groupBlendToPsd(group.blend),
      opened: !group.collapsed,
      children: group.children.map(toPsd),
    };
  };
  return {
    width,
    height,
    imageData: composite,
    children: [
      ...paperLayer(snapshot),
      ...(snapshot.root ?? snapshot.layers.map((layer) => layer.id)).map(toPsd),
    ],
  };
}

/** Anything can arrive in a file. The rest of the engine only understands eight bits. */
function toBytes(pixels: PixelData): Uint8ClampedArray {
  const { data } = pixels;
  if (data instanceof Uint8ClampedArray) return data;
  const output = new Uint8ClampedArray(data.length);
  if (data instanceof Uint8Array) output.set(data);
  else if (data instanceof Uint16Array) {
    for (let index = 0; index < data.length; index += 1) {
      output[index] = (data[index] as number) / 257;
    }
  } else {
    for (let index = 0; index < data.length; index += 1) {
      output[index] = (data[index] as number) * 255;
    }
  }
  return output;
}

/** A mask from the file, kept whole, so it can still be repainted. */
function readMask(
  layer: PsdLayer,
  documentWidth: number,
  documentHeight: number,
): LayerMask | null {
  const { mask } = layer;
  if (mask === undefined) return null;
  const fill: MaskFill = (mask.defaultColor ?? 255) >= 128 ? 255 : 0;
  const enabled = mask.disabled !== true;
  const pixels = mask.imageData;
  const tiles: TileMap = new Map();
  if (pixels === undefined) {
    return fill === 255 && enabled ? null : { tiles, fill, enabled };
  }
  const left = Math.max(0, mask.left ?? 0);
  const top = Math.max(0, mask.top ?? 0);
  const right = Math.min(documentWidth, (mask.left ?? 0) + pixels.width);
  const bottom = Math.min(documentHeight, (mask.top ?? 0) + pixels.height);
  if (right <= left || bottom <= top) return { tiles, fill, enabled };
  const bytes = toBytes(pixels);
  const maskLeft = mask.left ?? 0;
  const maskTop = mask.top ?? 0;
  forEachTile(
    { x: left, y: top, width: right - left, height: bottom - top },
    (column, row, x0, y0, x1, y1) => {
      const tile = blankMaskTile(fill).slice() as Tile;
      for (let y = y0; y < y1; y += 1) {
        for (let x = x0; x < x1; x += 1) {
          const value = bytes[((y - maskTop) * pixels.width + x - maskLeft) * 4] as number;
          const at = ((y - row * TILE_SIZE) * TILE_SIZE + (x - column * TILE_SIZE)) * 4;
          tile[at] = value;
          tile[at + 1] = value;
          tile[at + 2] = value;
        }
      }
      if (!isMaskTileBlank(tile, fill)) tiles.set(tileKey(column, row), tile);
    },
  );
  return { tiles, fill, enabled };
}

function layerTiles(layer: PsdLayer, documentWidth: number, documentHeight: number): TileMap {
  const pixels = layer.imageData;
  if (pixels === undefined) return new Map();
  const { width, height } = pixels;
  const source = toBytes(pixels);
  const data = source.slice();
  premultiply(data);
  const left = layer.left ?? 0;
  const top = layer.top ?? 0;
  const x0 = Math.max(0, left);
  const y0 = Math.max(0, top);
  const x1 = Math.min(documentWidth, left + width);
  const y1 = Math.min(documentHeight, top + height);
  if (x1 <= x0 || y1 <= y0) return new Map();
  const croppedWidth = x1 - x0;
  const croppedHeight = y1 - y0;
  const rect = { x: x0, y: y0, width: croppedWidth, height: croppedHeight };
  if (croppedWidth === width && croppedHeight === height) return tilesFromImage(data, rect);
  const cropped = new Uint8ClampedArray(croppedWidth * croppedHeight * 4);
  for (let row = 0; row < croppedHeight; row += 1) {
    const from = ((row + y0 - top) * width + (x0 - left)) * 4;
    cropped.set(data.subarray(from, from + croppedWidth * 4), row * croppedWidth * 4);
  }
  return tilesFromImage(cropped, rect);
}

export interface ImportedPsd {
  readonly snapshot: DocumentSnapshot;
  /** What did not come across exactly, in words fit to show the artist. */
  readonly notes: readonly string[];
}

function groupBlendFromPsd(mode: PsdBlendMode, notes: Set<string>): GroupBlend {
  if (mode === "pass through") return PASS_THROUGH;
  const blend = FROM_PSD.get(mode);
  if (blend !== undefined) return blend;
  notes.add(`the blend mode “${mode}” became Pass through`);
  return PASS_THROUGH;
}

export function psdToSnapshot(psd: Psd): ImportedPsd {
  const { width, height } = psd;
  const layers: LayerSnapshot[] = [];
  const groups: GroupSnapshot[] = [];
  const root: number[] = [];
  const notes = new Set<string>();
  let nextId = 1;
  const claim = () => {
    const id = nextId;
    nextId += 1;
    return id;
  };
  const addAll = (
    children: readonly PsdLayer[],
    into: number[],
    groupMask: LayerMask | null,
  ): void => {
    children.forEach((child, index) => {
      if (child.children !== undefined) {
        const id = claim();
        const contents: number[] = [];
        const own = readMask(child, width, height);
        if (own !== null) notes.add("each group mask was copied onto the layers inside it");
        const inherited =
          own === null ? groupMask : groupMask === null ? own : multiplyMasks(groupMask, own);
        addAll(child.children, contents, inherited);
        groups.push({
          id,
          name: (child.name ?? `Group ${groups.length + 1}`).slice(0, 200),
          visible: child.hidden !== true,
          opacity: Math.max(0, Math.min(1, child.opacity ?? 1)),
          blend: groupBlendFromPsd(child.blendMode ?? "pass through", notes),
          locked: false,
          collapsed: child.opened === false,
          children: contents,
        });
        into.push(id);
        return;
      }
      if (child.adjustment !== undefined) {
        notes.add("adjustment layers were left out");
        return;
      }
      if (child.text !== undefined) notes.add("text came across as pixels");
      if (child.vectorMask !== undefined) notes.add("vector masks were left out");
      if (child.effects !== undefined) notes.add("layer effects were left out");
      const psdBlend = child.blendMode ?? "normal";
      const blend = FROM_PSD.get(psdBlend) ?? "normal";
      if (!FROM_PSD.has(psdBlend) && psdBlend !== "pass through") {
        notes.add(`the blend mode “${psdBlend}” became Normal`);
      }
      const own = readMask(child, width, height);
      const combined =
        groupMask === null ? own : own === null ? groupMask : multiplyMasks(own, groupMask);
      const clippedToGroup = child.clipping === true && children[index - 1]?.children !== undefined;
      if (clippedToGroup) notes.add("a layer clipped to a whole group stopped being clipped");
      const id = claim();
      layers.push({
        id,
        name: (child.name ?? `Layer ${layers.length + 1}`).slice(0, 200),
        visible: child.hidden !== true,
        opacity: Math.max(0, Math.min(1, child.opacity ?? 1)),
        blend,
        locked: false,
        alphaLocked: child.protected?.transparency === true,
        mask: combined,
        clipped: child.clipping === true && !clippedToGroup,
        tiles: layerTiles(child, width, height),
      });
      into.push(id);
    });
  };
  addAll(psd.children ?? [], root, null);
  // The file's list is bottom to top, as it is here, but layers are claimed in reading order.
  const order: LayerSnapshot[] = [];
  const byId = new Map(layers.map((layer) => [layer.id, layer]));
  const groupsById = new Map(groups.map((group) => [group.id, group]));
  const walk = (ids: readonly number[]) => {
    for (const id of ids) {
      const group = groupsById.get(id);
      if (group !== undefined) walk(group.children);
      else order.push(byId.get(id) as LayerSnapshot);
    }
  };
  walk(root);
  layers.length = 0;
  layers.push(...order);

  if (layers.length === 0 && psd.imageData !== undefined) {
    notes.add("this file has no layers, so it arrived flattened");
    layers.push({
      id: 1,
      name: "Background",
      visible: true,
      opacity: 1,
      blend: "normal",
      clipped: false,
      locked: false,
      tiles: layerTiles({ imageData: psd.imageData }, width, height),
    });
    root.push(1);
  }
  if (layers.length === 0) {
    layers.push({
      id: 1,
      name: "Layer 1",
      visible: true,
      opacity: 1,
      blend: "normal",
      clipped: false,
      locked: false,
      tiles: new Map(),
    });
    root.push(1);
  }
  return {
    snapshot: {
      width,
      height,
      activeLayerId: (layers.at(-1) as LayerSnapshot).id,
      layers,
      ...(groups.length === 0 ? {} : { root, groups }),
    },
    notes: [...notes],
  };
}
