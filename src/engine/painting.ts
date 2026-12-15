import { adjustColors, blurReach, blurTiles, isNeutral, type Adjustment } from "./adjust";
import { blendColor, blendRun as blendColors, type BlendMode } from "./blend";
import { COVERAGE_MAP_SHIFT, Stroke, type Rgb, type Sample, type StrokeSettings } from "./brush";
import { documentRect, expandRect, intersectRect, unionRect, type Rect } from "./geometry";
import {
  finishFill,
  flatSource,
  floodRegion,
  floodSource,
  pourRegion,
  tileSource,
  type PixelSource,
} from "./fill";
import { MAXIMUM_JOURNAL_ENTRIES, type JournalEntry } from "./journal";
import {
  blankMaskTile,
  invertMask,
  isMaskTileBlank,
  maskFromSelection,
  maskValue,
  type LayerMask,
} from "./mask";
import type { DocumentSnapshot } from "./project-file";
import {
  clipToSelection,
  coverageAt,
  selectionFromPaint,
  selectionFromSource,
  type Selection,
} from "./selection";
import { offsetMask, offsetTiles, scaleMask, scaleTiles } from "./resample";
import { SmudgeTip } from "./smudge";
import { eraseSelected, hideSelected, whiteToClear } from "./tile-ops";
import {
  createTile,
  forEachTile,
  isTileEmpty,
  TILE_BYTES,
  TILE_SIZE,
  tileKey,
  type Tile,
  type TileMap,
} from "./tiles";
import {
  contentFrame,
  FloatingImage,
  IDENTITY,
  isIdentity,
  liftMask,
  liftPaint,
  TransformPreview,
  transformSelection,
  type Raster,
  type Affine,
} from "./transform";
import { ALPHA, ALPHA_SHIFT, wordsOf } from "./words";

export type LayerId = number;

/** What is under all the layers: a color, or nothing at all. */
export type Paper = Rgb | null;
export const WHITE_PAPER: Rgb = [255, 255, 255];

export type GroupId = number;

/** How a group combines with what is below it. Pass through lets its layers blend on their own. */
export const PASS_THROUGH = "pass-through";
export type GroupBlend = BlendMode | typeof PASS_THROUGH;

/** Deep enough for any painting, and shallow enough to always fit in the layers panel. */
export const MAXIMUM_GROUP_DEPTH = 8;

export interface Layer {
  readonly id: LayerId;
  name: string;
  visible: boolean;
  opacity: number;
  blend: BlendMode;
  /** Shows only where the nearest unclipped layer below has paint. */
  clipped: boolean;
  /** Refuses paint, so finished work cannot be changed by accident. */
  locked: boolean;
  /** Painting changes only pixels that already have paint. */
  alphaLocked: boolean;
  /** Hides part of the layer without changing its paint. */
  mask: LayerMask | null;
  /** The name of a folder from before there were groups. Only an old log replays this. */
  folder: string | null;
  /** Hidden along with a folder, from before there were groups. Only an old log replays this. */
  folderHidden: boolean;
  parent: Group;
  tiles: TileMap;
}

export interface Group {
  readonly id: GroupId;
  name: string;
  visible: boolean;
  opacity: number;
  blend: GroupBlend;
  /** Refuses paint on everything inside. */
  locked: boolean;
  /** Whether its contents are folded away in the layer list. */
  collapsed: boolean;
  /** Null only for the painting's own root, which is never shown. */
  parent: Group | null;
  /** Bottom to top, as on the painting. */
  readonly children: LayerNode[];
}

export type LayerNode = Layer | Group;

export function isGroup(node: LayerNode): node is Group {
  return "children" in node;
}

export interface FillOptions {
  readonly color: Rgb;
  readonly opacity: number;
  /** How far a channel can differ from the pressed pixel and still fill, from 0 to 255. */
  readonly tolerance: number;
  /** How many pixels the fill spreads past its edge, to tuck under a line. */
  readonly expand: number;
  /** Reads the region from every visible layer, rather than the active one. */
  readonly allLayers: boolean;
}

export interface LayerInfo {
  readonly id: LayerId;
  readonly name: string;
  readonly visible: boolean;
  readonly opacity: number;
  readonly blend: BlendMode;
  readonly clipped: boolean;
  readonly locked: boolean;
  readonly alphaLocked: boolean;
  readonly mask: { readonly enabled: boolean } | null;
  /** Which group this layer is in. Null is the top of the list. */
  readonly parent: GroupId | null;
  /** Actually on the painting, which also needs every group it is in to be showing. */
  readonly shown: boolean;
  /** Locked, or inside a locked group. */
  readonly frozen: boolean;
}

export interface GroupInfo {
  readonly id: GroupId;
  readonly name: string;
  readonly visible: boolean;
  readonly opacity: number;
  readonly blend: GroupBlend;
  readonly locked: boolean;
  readonly collapsed: boolean;
  readonly parent: GroupId | null;
  /** Layers and groups, bottom to top. */
  readonly children: readonly number[];
  /** Whether it and every group it is in are showing. */
  readonly shown: boolean;
}

/** One entry in compositing order. The engine and the GPU both draw exactly this. */
export interface CompositeLayer {
  readonly kind: "layer";
  readonly tiles: TileMap;
  readonly opacity: number;
  readonly blend: BlendMode;
  readonly mask: { readonly tiles: TileMap; readonly fill: 0 | 255 } | null;
  readonly clip: {
    readonly tiles: TileMap;
    readonly opacity: number;
    readonly mask: { readonly tiles: TileMap; readonly fill: 0 | 255 } | null;
  } | null;
  /** Shown on screen without changing the layer, while an adjustment is being chosen. */
  readonly adjust?: { readonly adjustment: Adjustment; readonly selection: Selection | null };
}

/** A look at an adjustment before it is applied. It changes only what the display draws. */
export interface AdjustPreview {
  readonly layerId: LayerId;
  /** A shader can show this one directly. */
  readonly adjustment: Adjustment | null;
  /** Worked out in advance, replacing the layer's tiles. Blur needs nearby pixels, so it does. */
  readonly tiles: TileMap | null;
}

/**
 * A group that cannot simply be read as its layers. An isolated one is composited on its own and
 * then blended in. Pass through at partial opacity composites onto a copy of what is below, and
 * fades between that and the original, so its layers blend as they would without it.
 */
export interface CompositeGroup {
  readonly kind: "group";
  readonly children: readonly CompositeNode[];
  readonly opacity: number;
  readonly blend: GroupBlend;
}

export type CompositeNode = CompositeLayer | CompositeGroup;

export interface Proposal {
  readonly edit: Rect;
  readonly tiles: TileMap;
  opacity: number;
}

type LayerField =
  | "name"
  | "visible"
  | "opacity"
  | "blend"
  | "clipped"
  | "locked"
  | "alphaLocked"
  | "folder"
  | "folderHidden";

export type GroupField = "name" | "visible" | "opacity" | "blend" | "locked";

type TileChange = readonly [number, Tile | null, Tile | null];

/** Everything a change of canvas size rewrites, on either side of it. */
interface CanvasState {
  readonly width: number;
  readonly height: number;
  readonly tiles: ReadonlyMap<LayerId, TileMap>;
  readonly masks: ReadonlyMap<LayerId, TileMap>;
  readonly selection: Selection | null;
}

type Step =
  | { readonly kind: "paper"; readonly before: Paper; readonly after: Paper }
  | { readonly kind: "canvas"; readonly before: CanvasState; readonly after: CanvasState }
  | {
      readonly kind: "tiles";
      readonly layerId: LayerId;
      /** Which of the layer's two surfaces these tiles belong to. */
      readonly mask: boolean;
      readonly changes: readonly TileChange[];
      readonly bounds: Rect;
    }
  | {
      readonly kind: "selection";
      readonly before: Selection | null;
      readonly after: Selection | null;
    }
  | {
      readonly kind: "mask";
      readonly layerId: LayerId;
      readonly before: LayerMask | null;
      readonly after: LayerMask | null;
    }
  | {
      readonly kind: "add";
      readonly node: LayerNode;
      readonly parent: Group;
      readonly index: number;
    }
  | {
      readonly kind: "remove";
      readonly node: LayerNode;
      readonly parent: Group;
      readonly index: number;
    }
  | {
      readonly kind: "move";
      readonly node: LayerNode;
      readonly fromParent: Group;
      readonly fromIndex: number;
      readonly toParent: Group;
      readonly toIndex: number;
    }
  | {
      readonly kind: "field";
      readonly layerId: LayerId;
      readonly field: LayerField;
      readonly before: string | boolean | number | null;
      after: string | boolean | number | null;
      readonly gesture: number | null;
    }
  | {
      readonly kind: "groupField";
      readonly groupId: GroupId;
      readonly field: GroupField;
      readonly before: string | boolean | number;
      after: string | boolean | number;
      readonly gesture: number | null;
    };

interface HistoryEntry {
  readonly steps: readonly Step[];
  readonly activeBefore: LayerId;
  readonly activeAfter: LayerId;
  readonly maskBefore: boolean;
  readonly maskAfter: boolean;
  readonly bytes: number;
}

/** The pixels an edit lands on: a layer's paint, or its mask. */
interface Surface {
  readonly owner: { tiles: TileMap };
  readonly mask: boolean;
  /** What an unpainted tile holds. Paint has none, so it is simply absent. */
  readonly blank: Tile | null;
  readonly fill: 0 | 255;
}

interface ActiveStroke {
  readonly stroke: Stroke;
  readonly layer: Layer;
  readonly surface: Surface;
  /** The committed tile each touched tile started from. `null` means it did not exist. */
  readonly bases: Map<number, Tile | null>;
  readonly selection: Selection | null;
  bounds: Rect | null;
  /** Where the stroke has new coverage that is not on the layer yet. */
  unsettled: Rect | null;
}

/** One surface's share of a transform. */
interface TransformPart {
  readonly surface: Surface;
  /** The surface's committed tiles, which saving keeps using until the transform is committed. */
  readonly original: TileMap;
  /** The lifted artwork, and the tiles it is drawn into on every frame of a drag. */
  readonly preview: TransformPreview;
}

/**
 * Artwork lifted off a layer. The layer shows `base` with the floating image drawn into it, so the
 * preview is exactly what committing produces, including at partial layer opacity. A layer's mask
 * rides along with its paint, so the two stay lined up.
 */
interface ActiveTransform {
  readonly layer: Layer;
  readonly parts: readonly TransformPart[];
  readonly frame: Rect;
  matrix: Affine;
}

const DEFAULT_HISTORY_BYTES = 768 * 1024 * 1024;

/**
 * The document, with no browser dependencies. Every pixel on screen, in an export, and in a request
 * to a model comes from `composite`, so what the artist sees and what they get cannot disagree.
 */
export class Painting {
  /** Changes only through `resizeCanvas` and `scaleCanvas`, as ordinary undoable edits. */
  #width: number;
  #height: number;
  activeLayerId: LayerId;
  proposal: Proposal | null = null;
  #batching: Step[] | null = null;
  /** Set when a painting is created, and changeable afterward as an ordinary edit. */
  paper: Paper = WHITE_PAPER;
  /** What has happened to this painting. It is a record, so undo does not change it. */
  journal: JournalEntry[] = [];
  selection: Selection | null = null;
  /** Bounds of the marks made since the last Assist capture. */
  recentBounds: Rect | null = null;
  /** Called when a stroke writes into a tile, with the changed area in tile coordinates. */
  onTileWrite: ((tile: Tile, area: Rect) => void) | null = null;

  /** How much undo may hold before the oldest steps go. Smaller on devices with less memory. */
  historyBytes: number;
  #undo: HistoryEntry[] = [];
  #redo: HistoryEntry[] = [];
  #stroke: ActiveStroke | null = null;
  #transform: ActiveTransform | null = null;
  /** Layers and groups share one sequence of ids, so anything can name either. */
  #nextLayerId = 1;
  #nextLayerNumber = 1;
  #nextGroupNumber = 1;
  /** Never shown, so a painting's top level has the same shape as a group. */
  readonly #root: Group = {
    id: 0,
    name: "",
    visible: true,
    opacity: 1,
    blend: PASS_THROUGH,
    locked: false,
    collapsed: false,
    parent: null,
    children: [],
  };
  #flat: Layer[] | null = null;
  /** Whether strokes land on the active layer's mask rather than its paint. */
  #editingMask = false;
  /** The mask target as of the last recorded edit, for undo to go back to. */
  #committedMask = false;

  constructor(width: number, height: number, historyBytes = DEFAULT_HISTORY_BYTES) {
    this.#width = width;
    this.#height = height;
    this.historyBytes = historyBytes;
    const layer = this.#createLayer();
    this.#root.children.push(layer);
    this.activeLayerId = layer.id;
  }

  /** Every paint layer, bottom to top, whatever groups they are in. */
  get layers(): readonly Layer[] {
    this.#settleStroke();
    this.#flat ??= flatten(this.#root);
    return this.#flat;
  }

  /** Every group, in order from the bottom of the stack up. */
  get groups(): readonly Group[] {
    const groups: Group[] = [];
    const visit = (group: Group) => {
      for (const child of group.children) {
        if (isGroup(child)) {
          groups.push(child);
          visit(child);
        }
      }
    };
    visit(this.#root);
    return groups;
  }

  get editingMask(): boolean {
    return this.#editingMask;
  }

  #structureChanged(): void {
    this.#flat = null;
  }

  /** Rebuilds a painting from saved state. Undo history does not outlive a session. */
  static fromSnapshot(snapshot: DocumentSnapshot, historyBytes = DEFAULT_HISTORY_BYTES): Painting {
    const painting = new Painting(snapshot.width, snapshot.height, historyBytes);
    const root = painting.#root;
    root.children.length = 0;
    let highest = 0;
    const layers = new Map<number, Layer>();
    for (const { tiles, ...layer } of snapshot.layers) {
      highest = Math.max(highest, layer.id);
      layers.set(layer.id, {
        ...layer,
        alphaLocked: layer.alphaLocked ?? false,
        mask:
          layer.mask === undefined || layer.mask === null
            ? null
            : { ...layer.mask, tiles: new Map(layer.mask.tiles) },
        folder: layer.folder ?? null,
        folderHidden: layer.folderHidden ?? false,
        parent: root,
        tiles: new Map(tiles),
      });
    }
    const groups = new Map(snapshot.groups?.map((group) => [group.id, group]));
    for (const id of groups.keys()) highest = Math.max(highest, id);
    const place = (id: number, parent: Group) => {
      const layer = layers.get(id);
      if (layer !== undefined) {
        layer.parent = parent;
        parent.children.push(layer);
        layers.delete(id);
        return;
      }
      const saved = groups.get(id);
      if (saved === undefined) return;
      groups.delete(id);
      const group: Group = { ...saved, parent, children: [] };
      parent.children.push(group);
      for (const child of saved.children) place(child, group);
    };
    for (const id of snapshot.root ?? snapshot.layers.map((layer) => layer.id)) place(id, root);
    // A layer no group mentions still belongs to the painting.
    for (const id of layers.keys()) place(id, root);
    painting.activeLayerId = snapshot.activeLayerId;
    painting.journal = [...(snapshot.journal ?? [])];
    painting.paper = snapshot.paper === undefined ? WHITE_PAPER : (snapshot.paper as Paper);
    painting.#nextLayerId = Math.max(highest + 1, snapshot.nextLayerId ?? 0);
    painting.#nextLayerNumber = snapshot.nextLayerNumber ?? highest + 1;
    painting.#nextGroupNumber = snapshot.nextGroupNumber ?? 1;
    return painting;
  }

  get width(): number {
    return this.#width;
  }

  get height(): number {
    return this.#height;
  }

  /**
   * Turns folders from before there were groups into groups. A folder was only ever a label, so each
   * becomes a group that passes through at full opacity, which is drawn exactly as it was.
   * Answers whether there was anything to do.
   */
  migrateFolders(): boolean {
    const layers = [...this.layers];
    if (layers.every((layer) => layer.folder === null && !layer.folderHidden)) return false;
    this.#root.children.length = 0;
    for (let index = 0; index < layers.length; index += 1) {
      const layer = layers[index] as Layer;
      if (layer.folder === null) {
        layer.parent = this.#root;
        this.#root.children.push(layer);
        continue;
      }
      const members = [layer];
      while (layers[index + 1]?.folder === layer.folder) {
        index += 1;
        members.push(layers[index] as Layer);
      }
      const group = this.#createGroup(layer.folder.slice(0, 80));
      group.parent = this.#root;
      this.#root.children.push(group);
      // A folder hidden as a whole hides as a whole. Anything else has to keep looking the same.
      group.visible = !members.every(({ folderHidden }) => folderHidden);
      for (const member of members) {
        member.parent = group;
        group.children.push(member);
      }
    }
    for (const layer of layers) {
      if (layer.folderHidden && layer.parent.visible) layer.visible = false;
      layer.folder = null;
      layer.folderHidden = false;
    }
    this.#structureChanged();
    return true;
  }

  /** Numbering for new layers, which a log has to resume exactly for its edits to find them. */
  get layerCounters(): {
    readonly nextLayerId: number;
    readonly nextLayerNumber: number;
    readonly nextGroupNumber: number;
  } {
    return {
      nextLayerId: this.#nextLayerId,
      nextLayerNumber: this.#nextLayerNumber,
      nextGroupNumber: this.#nextGroupNumber,
    };
  }

  set layerCounters({
    nextLayerId,
    nextLayerNumber,
    nextGroupNumber,
  }: {
    readonly nextLayerId: number;
    readonly nextLayerNumber: number;
    readonly nextGroupNumber?: number;
  }) {
    this.#nextLayerId = nextLayerId;
    this.#nextLayerNumber = nextLayerNumber;
    this.#nextGroupNumber = nextGroupNumber ?? 1;
  }

  /** The committed painting. A stroke in progress and an unaccepted proposal are not part of it. */
  snapshot(): DocumentSnapshot {
    const committed = (layer: Layer, surface: "paint" | "mask"): TileMap => {
      const owner = surface === "mask" ? (layer.mask as LayerMask) : layer;
      const part =
        this.#transform?.layer === layer
          ? this.#transform.parts.find(({ surface: { mask } }) => mask === (surface === "mask"))
          : undefined;
      const tiles = new Map(part?.original ?? owner.tiles);
      const active = this.#stroke;
      if (
        active !== null &&
        active.layer === layer &&
        active.surface.mask === (surface === "mask")
      ) {
        for (const [key, base] of active.bases) {
          if (base === null) tiles.delete(key);
          else tiles.set(key, base);
        }
      }
      return tiles;
    };
    const groups = this.groups;
    return {
      width: this.width,
      height: this.height,
      activeLayerId: this.activeLayerId,
      journal: this.journal,
      paper: this.paper,
      ...this.layerCounters,
      ...(groups.length === 0
        ? {}
        : {
            root: this.#root.children.map((node) => node.id),
            groups: groups.map(
              ({ id, name, visible, opacity, blend, locked, collapsed, children }) => ({
                id,
                name,
                visible,
                opacity,
                blend,
                locked,
                collapsed,
                children: children.map((node) => node.id),
              }),
            ),
          }),
      layers: this.layers.map((layer) => {
        const { id, name, visible, opacity, blend, clipped, locked, alphaLocked, mask } = layer;
        return {
          id,
          name,
          visible,
          opacity,
          blend,
          clipped,
          locked,
          alphaLocked,
          mask: mask === null ? null : { ...mask, tiles: committed(layer, "mask") },
          ...(layer.folder === null && !layer.folderHidden
            ? {}
            : { folder: layer.folder, folderHidden: layer.folderHidden }),
          tiles: committed(layer, "paint"),
        };
      }),
    };
  }

  get canUndo(): boolean {
    return this.#undo.length > 0;
  }

  get canRedo(): boolean {
    return this.#redo.length > 0;
  }

  get undoDepth(): number {
    return this.#undo.length;
  }

  get redoDepth(): number {
    return this.#redo.length;
  }

  get strokeActive(): boolean {
    return this.#stroke !== null;
  }

  get transformActive(): boolean {
    return this.#transform !== null;
  }

  /** Only one thing may rewrite the layers at a time. */
  get #busy(): boolean {
    return this.#stroke !== null || this.#transform !== null;
  }

  get bounds(): Rect {
    return documentRect(this.width, this.height);
  }

  layerInfo(): readonly LayerInfo[] {
    return this.layers.map((layer) => ({
      id: layer.id,
      name: layer.name,
      visible: layer.visible,
      opacity: layer.opacity,
      blend: layer.blend,
      clipped: layer.clipped,
      locked: layer.locked,
      alphaLocked: layer.alphaLocked,
      mask: layer.mask === null ? null : { enabled: layer.mask.enabled },
      parent: layer.parent === this.#root ? null : layer.parent.id,
      shown: isShown(layer),
      frozen: isFrozen(layer),
    }));
  }

  groupInfo(): readonly GroupInfo[] {
    return this.groups.map((group) => ({
      id: group.id,
      name: group.name,
      visible: group.visible,
      opacity: group.opacity,
      blend: group.blend,
      locked: group.locked,
      collapsed: group.collapsed,
      parent: group.parent === this.#root ? null : (group.parent as Group).id,
      children: group.children.map((child) => child.id),
      shown: ancestorsShown(group),
    }));
  }

  /** The top level of the list, bottom to top. */
  rootOrder(): readonly number[] {
    return this.#root.children.map((node) => node.id);
  }

  // Strokes

  beginStroke(settings: StrokeSettings): boolean {
    const layer = this.#layer(this.activeLayerId);
    if (this.#busy || layer === undefined || !isShown(layer) || isFrozen(layer)) return false;
    const surface = this.#surfaceOf(layer, this.#editingMask && layer.mask !== null);
    // An eraser can only change how much paint there is, which is what alpha lock protects.
    if (settings.tool === "erase" && layer.alphaLocked && !surface.mask) return false;
    const bases = new Map<number, Tile | null>();
    const stamp =
      settings.tool === "smudge" ? this.#smudgeStamp(settings, layer, surface, bases) : null;
    this.#stroke = {
      stroke: new Stroke(settings, this.width, this.height, stamp),
      layer,
      surface,
      bases,
      selection: this.selection,
      bounds: null,
      unsettled: null,
    };
    return true;
  }

  #surfaceOf(layer: Layer, onMask: boolean): Surface {
    if (onMask && layer.mask !== null) {
      return {
        owner: layer.mask,
        mask: true,
        blank: blankMaskTile(layer.mask.fill),
        fill: layer.mask.fill,
      };
    }
    return { owner: layer, mask: false, blank: null, fill: 0 };
  }

  #smudgeStamp(
    settings: StrokeSettings,
    layer: Layer,
    surface: Surface,
    bases: Map<number, Tile | null>,
  ) {
    const { owner, blank } = surface;
    const tip = new SmudgeTip(
      {
        read: (key) => owner.tiles.get(key) ?? blank ?? undefined,
        original: (key) => {
          if (!bases.has(key)) return owner.tiles.get(key) ?? blank ?? undefined;
          return bases.get(key) ?? blank ?? undefined;
        },
        write: (key) => {
          if (!bases.has(key)) {
            const base = owner.tiles.get(key) ?? null;
            bases.set(key, base);
            owner.tiles.set(key, (base ?? blank ?? createTile()).slice() as Tile);
          }
          return owner.tiles.get(key) as Tile;
        },
        wrote: (tile, area) => this.onTileWrite?.(tile, area),
      },
      this.selection,
      settings.opacity,
      // The soft tip's radius at full pressure, and half again for a pen on its side.
      settings.size * 0.75,
      this.width,
      this.height,
      layer.alphaLocked && !surface.mask,
    );
    return (x: number, y: number, radius: number, pressure: number) =>
      tip.dab(x, y, radius, pressure);
  }

  addSamples(samples: readonly Sample[]): Rect | null {
    const active = this.#stroke;
    if (active === null) return null;
    return this.#noteCoverage(active, active.stroke.add(samples));
  }

  endStroke(): Rect | null {
    const active = this.#stroke;
    if (active === null) return null;
    const dirty = this.#noteCoverage(active, active.stroke.finish());
    this.#settleStroke();
    this.#stroke = null;

    const { surface } = active;
    const changes: TileChange[] = [];
    for (const [key, base] of active.bases) {
      const painted = surface.owner.tiles.get(key) ?? null;
      if (painted !== null && isSurfaceBlank(surface, painted)) {
        surface.owner.tiles.delete(key);
        if (base !== null) changes.push([key, base, null]);
      } else if (painted !== null) {
        changes.push([key, base, painted]);
      }
    }
    if (changes.length > 0 && active.bounds !== null) {
      this.recentBounds = unionRect(this.recentBounds, active.bounds);
      this.#record([
        {
          kind: "tiles",
          layerId: active.layer.id,
          mask: surface.mask,
          changes,
          bounds: active.bounds,
        },
      ]);
    }
    return dirty;
  }

  cancelStroke(): Rect | null {
    const active = this.#stroke;
    if (active === null) return null;
    this.#stroke = null;
    const { owner } = active.surface;
    for (const [key, base] of active.bases) {
      if (base === null) owner.tiles.delete(key);
      else owner.tiles.set(key, base);
    }
    return active.bounds;
  }

  /**
   * Marks made, but not yet on the layer. Working out a mark's coverage has to keep up with the pen,
   * while putting it on the layer only has to happen before something looks. When samples arrive
   * faster than frames are drawn, several batches then share one pass over the pixels.
   */
  #noteCoverage(active: ActiveStroke, dirty: Rect | null): Rect | null {
    if (dirty === null) return null;
    active.bounds = unionRect(active.bounds, dirty);
    // A smudge has already changed the layer as it went.
    if (active.stroke.settings.tool !== "smudge") {
      active.unsettled = unionRect(active.unsettled, dirty);
    }
    return dirty;
  }

  /** Puts everything the stroke has marked onto its layer. Anything that reads tiles calls this. */
  #settleStroke(): void {
    const active = this.#stroke;
    if (active === null || active.unsettled === null) return;
    const dirty = active.unsettled;
    active.unsettled = null;
    const { layer, bases, stroke, selection, surface } = active;
    const { settings } = stroke;
    const area = selection === null ? dirty : intersectRect(dirty, selection.bounds);
    if (area !== null) {
      const { owner, blank } = surface;
      // On a mask, the eraser hides, and everything else paints the grey its color comes to.
      const gray = !surface.mask ? 0 : settings.tool === "erase" ? 0 : maskValue(settings.color);
      const erase = settings.tool === "erase" && !surface.mask;
      const [red, green, blue] = surface.mask ? [gray, gray, gray] : settings.color;
      const opacity = settings.opacity / 65535;
      const coverageMap = stroke.coverageMap;
      const lockAlpha = layer.alphaLocked && !surface.mask;
      const how = erase ? ERASE : lockAlpha ? RECOLOR : PAINT;
      const plain = how === PAINT && coverageMap === null && selection === null;
      const { changedFrom, changedTo } = stroke;
      const areaRight = area.x + area.width;
      const areaBottom = area.y + area.height;
      const lastColumn = Math.floor((areaRight - 1) / TILE_SIZE);
      const lastRow = Math.floor((areaBottom - 1) / TILE_SIZE);
      for (let row = Math.floor(area.y / TILE_SIZE); row <= lastRow; row += 1) {
        const originY = row * TILE_SIZE;
        const top = Math.max(area.y, originY);
        const bottom = Math.min(areaBottom, originY + TILE_SIZE);
        for (let column = Math.floor(area.x / TILE_SIZE); column <= lastColumn; column += 1) {
          const key = tileKey(column, row);
          const mask = stroke.mask.get(key);
          if (mask === undefined) continue;
          const originX = column * TILE_SIZE;
          const left = Math.max(area.x, originX);
          const right = Math.min(areaRight, originX + TILE_SIZE);
          let under: Tile | null = null;
          let target: Tile | null = null;
          let wroteLeft = right;
          let wroteRight = left;
          let wroteTop = -1;
          let wroteBottom = -1;
          for (let y = top; y < bottom; y += 1) {
            // Only what this batch of marks changed needs putting on the layer again.
            const from = Math.max(left, changedFrom[y] as number);
            const to = Math.min(right, changedTo[y] as number);
            if (to <= from) continue;
            if (target === null) {
              let base = bases.get(key);
              if (base === undefined) {
                base = owner.tiles.get(key) ?? null;
                // Alpha lock has nothing to change where there is no paint.
                if (base === null && lockAlpha) break;
                bases.set(key, base);
                owner.tiles.set(key, (base ?? blank ?? createTile()).slice() as Tile);
              }
              // The base is what gets blended onto, so a stroke can never build up past its opacity.
              under = base ?? blank;
              target = owner.tiles.get(key) as Tile;
            }
            const pixel = (y - originY) * TILE_SIZE + (from - originX);
            if (plain) {
              paintRun(target, under, mask, pixel, to - from, red, green, blue, opacity);
            } else {
              blendRun(
                target,
                under,
                mask,
                pixel,
                to - from,
                red,
                green,
                blue,
                opacity,
                how,
                coverageMap,
                selection === null ? null : selection.mask,
                selection === null
                  ? 0
                  : (y - selection.bounds.y) * selection.bounds.width + (from - selection.bounds.x),
              );
            }
            if (from < wroteLeft) wroteLeft = from;
            if (to > wroteRight) wroteRight = to;
            if (wroteTop < 0) wroteTop = y;
            wroteBottom = y + 1;
          }
          if (target !== null && wroteTop >= 0) {
            this.onTileWrite?.(target, {
              x: wroteLeft - originX,
              y: wroteTop - originY,
              width: wroteRight - wroteLeft,
              height: wroteBottom - wroteTop,
            });
          }
        }
      }
    }
    stroke.forgetChanges(dirty.y, dirty.y + dirty.height);
  }

  // Layers

  addLayer(): void {
    if (this.#busy) return;
    this.#insertAboveActive(this.#createLayer());
  }

  /** New layers go right above the active one, in whatever group it is in. */
  #insertAboveActive(layer: Layer): void {
    const active = this.#layer(this.activeLayerId) as Layer;
    const parent = active.parent;
    const index = parent.children.indexOf(active) + 1;
    layer.parent = parent;
    parent.children.splice(index, 0, layer);
    this.#structureChanged();
    const before = this.activeLayerId;
    this.activeLayerId = layer.id;
    this.#record([{ kind: "add", node: layer, parent, index }], before);
  }

  /** Adds imported pixels as a new layer above the active one. */
  addRasterLayer(name: string, tiles: TileMap): void {
    if (this.#busy) return;
    const layer = this.#createLayer();
    layer.name = name;
    layer.tiles = tiles;
    this.#insertAboveActive(layer);
  }

  /** Tiles are immutable once committed, so a copy of a layer can share them. */
  duplicateLayer(id: LayerId): void {
    const source = this.#node(id);
    if (this.#busy || source === undefined || source.parent === null) return;
    const before = this.activeLayerId;
    const parent = source.parent;
    const index = parent.children.indexOf(source) + 1;
    const node = this.#clone(source, parent, true);
    parent.children.splice(index, 0, node);
    this.#structureChanged();
    const top = isGroup(node) ? flatten(node).at(-1) : node;
    if (top !== undefined) this.activeLayerId = top.id;
    this.#record([{ kind: "add", node, parent, index }], before);
  }

  #clone(source: LayerNode, parent: Group, top: boolean): LayerNode {
    const id = this.#nextLayerId;
    this.#nextLayerId += 1;
    const name = top ? `${source.name} copy`.slice(0, 80) : source.name;
    if (isGroup(source)) {
      const group: Group = { ...source, id, name, parent, children: [] };
      for (const child of source.children) group.children.push(this.#clone(child, group, false));
      return group;
    }
    return {
      ...source,
      id,
      name,
      parent,
      tiles: new Map(source.tiles),
      mask: source.mask === null ? null : { ...source.mask, tiles: new Map(source.mask.tiles) },
    };
  }

  /**
   * Combines a layer into the one below, looking the same as before. The result is at full opacity,
   * since what each layer's opacity did is now in the pixels. Hidden layers would have to appear or
   * vanish to do this, so they are refused.
   */
  mergeDown(id: LayerId): Rect | null {
    const upper = this.#layer(id);
    if (upper === undefined) return null;
    const { parent } = upper;
    const index = parent.children.indexOf(upper);
    const lower = parent.children[index - 1];
    if (this.#busy || lower === undefined || isGroup(lower)) return null;
    if (!isShown(upper) || !isShown(lower)) return null;
    const baked = [...this.#bakeMask(upper), ...this.#bakeMask(lower)];
    const changes: TileChange[] = [];
    const base = upper.clipped ? this.#clipBase(upper) : null;
    for (const key of new Set([...upper.tiles.keys(), ...lower.tiles.keys()])) {
      const top = upper.tiles.get(key);
      const bottom = lower.tiles.get(key);
      const before = bottom ?? null;
      if (top === undefined && lower.opacity === 1) continue;
      const merged = createTile();
      const mask = base?.tiles.get(key);
      const clipScale = base === null ? 1 : base.opacity;
      const clipMask = base?.mask?.enabled === true ? base.mask : null;
      const clipMaskTile = clipMask?.tiles.get(key);
      const plain = upper.blend === "normal";
      const aboveWords =
        base === null && top !== undefined && top.byteOffset % 4 === 0 ? wordsOf(top) : null;
      const belowWords =
        bottom !== undefined && bottom.byteOffset % 4 === 0 ? wordsOf(bottom) : null;
      const mergedWords = wordsOf(merged);
      for (let at = 0; at < merged.length; at += 4) {
        const topAlpha = top === undefined ? 0 : (top[at + 3] as number);
        const bottomAlpha = bottom === undefined ? 0 : (bottom[at + 3] as number);
        if (topAlpha === 0 && bottomAlpha === 0) continue;
        let as = 0;
        if (topAlpha !== 0) {
          let clip = base === null ? 1 : ((mask?.[at + 3] ?? 0) / 255) * clipScale;
          if (clipMask !== null) clip *= (clipMaskTile?.[at] ?? clipMask.fill) / 255;
          as = (topAlpha / 255) * upper.opacity * clip;
        }
        const ab = bottomAlpha === 0 ? 0 : (bottomAlpha / 255) * lower.opacity;
        if (as === 0 && ab === 0) continue;
        // Where only one of the two layers has paint, every other term of the sum below is zero.
        if (as === 0) {
          const below = bottom as Tile;
          merged[at] = 255 * (ab * ((below[at] as number) / bottomAlpha));
          merged[at + 1] = 255 * (ab * ((below[at + 1] as number) / bottomAlpha));
          merged[at + 2] = 255 * (ab * ((below[at + 2] as number) / bottomAlpha));
          merged[at + 3] = 255 * ab;
          continue;
        }
        const above = top as Tile;
        // Each layer's color without its alpha, which a blend mode needs to see.
        const sr = (above[at] as number) / topAlpha;
        const sg = (above[at + 1] as number) / topAlpha;
        const sb = (above[at + 2] as number) / topAlpha;
        if (ab === 0) {
          merged[at] = 255 * (as * sr);
          merged[at + 1] = 255 * (as * sg);
          merged[at + 2] = 255 * (as * sb);
          merged[at + 3] = 255 * as;
          continue;
        }
        const below = bottom as Tile;
        const br = (below[at] as number) / bottomAlpha;
        const bg = (below[at + 1] as number) / bottomAlpha;
        const bb = (below[at + 2] as number) / bottomAlpha;
        const onlyBelow = (1 - as) * ab;
        const onlyAbove = (1 - ab) * as;
        const both = as * ab;
        if (plain) {
          merged[at] = 255 * (onlyBelow * br + onlyAbove * sr + both * sr);
          merged[at + 1] = 255 * (onlyBelow * bg + onlyAbove * sg + both * sg);
          merged[at + 2] = 255 * (onlyBelow * bb + onlyAbove * sb + both * sb);
        } else {
          const blended = blendColor(upper.blend, br, bg, bb, sr, sg, sb);
          merged[at] = 255 * (onlyBelow * br + onlyAbove * sr + both * (blended[0] as number));
          merged[at + 1] = 255 * (onlyBelow * bg + onlyAbove * sg + both * (blended[1] as number));
          merged[at + 2] = 255 * (onlyBelow * bb + onlyAbove * sb + both * (blended[2] as number));
        }
        merged[at + 3] = 255 * (as + ab - both);

        // Flat colors often meet for a long stretch. Check occasionally so textured paint
        // pays little for the search. A clip would make the answer depend on a third pixel.
        if ((at & 31) === 0 && aboveWords !== null && belowWords !== null) {
          const start = at >> 2;
          const upperPixel = aboveWords[start];
          const lowerPixel = belowWords[start];
          const result = mergedWords[start] as number;
          let end = start + 1;
          while (
            end < mergedWords.length &&
            aboveWords[end] === upperPixel &&
            belowWords[end] === lowerPixel
          ) {
            mergedWords[end] = result;
            end += 1;
          }
          at = (end - 1) * 4;
        }
      }
      const after = isTileEmpty(merged) ? null : merged;
      if (after === null) lower.tiles.delete(key);
      else lower.tiles.set(key, after);
      if (before !== after) changes.push([key, before, after]);
    }
    const activeBefore = this.activeLayerId;
    const steps: Step[] = [
      ...baked,
      { kind: "tiles", layerId: lower.id, mask: false, changes, bounds: this.bounds },
      {
        kind: "field",
        layerId: lower.id,
        field: "opacity",
        before: lower.opacity,
        after: 1,
        gesture: null,
      },
      { kind: "remove", node: upper, parent, index },
    ];
    lower.opacity = 1;
    parent.children.splice(index, 1);
    this.#structureChanged();
    this.activeLayerId = lower.id;
    this.#record(steps, activeBefore);
    return this.bounds;
  }

  /** What is selected on the active layer, or all of it, without changing anything. */
  copySelected(): Raster | null {
    const layer = this.#layer(this.activeLayerId);
    if (this.#busy || layer === undefined) return null;
    const { selection } = this;
    const bounds = contentBounds(layer.tiles, selection, this.bounds);
    if (bounds === null) return null;
    const pixels = new Uint8ClampedArray(bounds.width * bounds.height * 4);
    copyTiles(layer.tiles, bounds, pixels);
    if (layer.mask?.enabled === true) applyMaskTo(pixels, bounds, layer.mask);
    if (selection !== null) clipToSelection(pixels, bounds, selection);
    return { bounds, pixels };
  }

  /** Puts pixels on a new layer above the active one. A selection would only get in their way. */
  pasteLayer(name: string, tiles: TileMap): void {
    if (this.#busy) return;
    const activeBefore = this.activeLayerId;
    const active = this.#layer(activeBefore) as Layer;
    const parent = active.parent;
    const index = parent.children.indexOf(active) + 1;
    const layer = this.#createLayer();
    layer.name = name;
    layer.tiles = tiles;
    layer.parent = parent;
    // Pasting takes no layer number, so the next new layer is still numbered in order.
    this.#nextLayerNumber -= 1;
    parent.children.splice(index, 0, layer);
    this.#structureChanged();
    this.activeLayerId = layer.id;
    const steps: Step[] = [{ kind: "add", node: layer, parent, index }];
    if (this.selection !== null) {
      steps.push({ kind: "selection", before: this.selection, after: null });
      this.selection = null;
    }
    this.#record(steps, activeBefore);
  }

  /** Removes a layer, or a group with everything in it. A painting always keeps one layer. */
  removeLayer(id: LayerId): void {
    const node = this.#node(id);
    if (this.#busy || node === undefined || node.parent === null) return;
    const removed = isGroup(node) ? flatten(node) : [node];
    if (removed.length >= this.layers.length) return;
    const start = this.layers.indexOf(removed[0] as Layer);
    const parent = node.parent;
    const index = parent.children.indexOf(node);
    const before = this.activeLayerId;
    parent.children.splice(index, 1);
    this.#structureChanged();
    if (removed.some((layer) => layer.id === before)) {
      this.activeLayerId = (this.layers[Math.max(0, start - 1)] as Layer).id;
    }
    this.#record([{ kind: "remove", node, parent, index }], before);
  }

  /**
   * Moves a layer by flat index. Logs from before there were groups use this, and they are all on the
   * top level, where a layer's place and its index are the same thing.
   */
  moveLayer(id: LayerId, to: number): void {
    const node = this.#layer(id);
    if (node === undefined) return;
    const { parent } = node;
    const from = parent.children.indexOf(node);
    const target = Math.max(0, Math.min(parent.children.length - 1, to));
    if (this.#busy || from === target) return;
    parent.children.splice(from, 1);
    parent.children.splice(target, 0, node);
    this.#structureChanged();
    this.#record([
      {
        kind: "move",
        node,
        fromParent: parent,
        fromIndex: from,
        toParent: parent,
        toIndex: target,
      },
    ]);
  }

  /** Logs from before there were groups use this too, for the same reason as `moveLayer`. */
  arrangeLayers(ids: readonly LayerId[], to: number, folder?: string | null): void {
    const moving = this.layers.filter((layer) => ids.includes(layer.id));
    if (this.#busy || moving.length === 0) return;
    const others = this.layers.filter((layer) => !ids.includes(layer.id));
    const at = Math.max(0, Math.min(others.length, to));
    const order = [...others.slice(0, at), ...moving, ...others.slice(at)];
    this.#batch(() => {
      // Only ever moves a layer down into place, so what is already placed stays put.
      order.forEach((layer, position) => {
        const from = this.layers.indexOf(layer);
        if (from !== position) this.moveLayer(layer.id, position);
      });
      if (folder !== undefined) {
        for (const layer of moving) this.setLayerField(layer.id, "folder", folder);
      }
    });
  }

  /**
   * Puts layers and groups side by side inside `parent`, at `index` counted among the others, keeping
   * their order. Moving a group moves everything in it.
   */
  placeNodes(ids: readonly number[], parentId: GroupId | null, index: number): void {
    const parent = this.#group(parentId);
    if (this.#busy || parent === undefined) return;
    // Something already moving with its group does not move separately.
    const moving = this.#inOrder(ids).filter(
      (node) => !this.#ancestors(node).some((group) => ids.includes(group.id)),
    );
    if (moving.length === 0) return;
    if (moving.some((node) => isGroup(node) && this.#isInside(parent, node))) return;
    if (moving.some((node) => groupDepth(parent) + nodeHeight(node) > MAXIMUM_GROUP_DEPTH)) return;
    const others = parent.children.filter((node) => !moving.includes(node));
    const at = Math.max(0, Math.min(others.length, index));
    const order = [...others.slice(0, at), ...moving, ...others.slice(at)];
    const steps: Step[] = [];
    // Everything before `position` is already in place, so moving the rest cannot disturb it.
    order.forEach((node, position) => {
      const fromParent = node.parent as Group;
      const fromIndex = fromParent.children.indexOf(node);
      if (fromParent === parent && fromIndex === position) return;
      fromParent.children.splice(fromIndex, 1);
      parent.children.splice(position, 0, node);
      node.parent = parent;
      steps.push({
        kind: "move",
        node,
        fromParent,
        fromIndex,
        toParent: parent,
        toIndex: position,
      });
    });
    this.#structureChanged();
    if (steps.length > 0) this.#record(steps);
  }

  /** Puts layers into a new group, where the topmost of them is. */
  groupNodes(ids: readonly number[], name?: string): GroupId | null {
    const chosen = this.#inOrder(ids).filter(
      (node) => !this.#ancestors(node).some((group) => ids.includes(group.id)),
    );
    const top = chosen.at(-1);
    if (this.#busy || top === undefined) return null;
    const parent = top.parent as Group;
    if (chosen.some((node) => groupDepth(parent) + nodeHeight(node) + 1 > MAXIMUM_GROUP_DEPTH)) {
      return null;
    }
    const group = this.#createGroup(name);
    const index = parent.children.indexOf(top) + 1;
    group.parent = parent;
    const steps: Step[] = [{ kind: "add", node: group, parent, index }];
    this.#batch(() => {
      parent.children.splice(index, 0, group);
      this.#structureChanged();
      this.#record(steps);
      this.placeNodes(
        chosen.map(({ id }) => id),
        group.id,
        0,
      );
    });
    return group.id;
  }

  /** Lifts a group's contents out in place. It keeps looking as close to the same as it can. */
  ungroup(id: GroupId): void {
    const group = this.#group(id);
    if (this.#busy || group === undefined || group === this.#root) return;
    const parent = group.parent as Group;
    const contents = [...group.children];
    const index = parent.children.indexOf(group);
    const fix = (layer: Layer, field: LayerField, value: boolean | number) => {
      if (layer[field] !== value) this.setLayerField(layer.id, field, value);
    };
    this.#batch(() => {
      if (contents.length > 0) {
        this.placeNodes(
          contents.map((node) => node.id),
          parent === this.#root ? null : parent.id,
          index + 1,
        );
      }
      const layers = contents.filter((node): node is Layer => !isGroup(node));
      if (!group.visible) for (const layer of layers) fix(layer, "visible", false);
      if (group.opacity < 1) {
        for (const layer of layers) fix(layer, "opacity", layer.opacity * group.opacity);
      }
      const at = parent.children.indexOf(group);
      parent.children.splice(at, 1);
      this.#structureChanged();
      this.#record([{ kind: "remove", node: group, parent, index: at }]);
    });
  }

  /** Flattens a group into one layer, keeping its opacity and, if it has one, its blend mode. */
  mergeGroup(id: GroupId): Rect | null {
    const group = this.#group(id);
    if (this.#busy || group === undefined || group === this.#root) return null;
    const members = flatten(group);
    if (members.length === 0 || !members.every(isShown)) return null;
    const parent = group.parent as Group;
    const index = parent.children.indexOf(group);
    const stack = this.#groupStack(group);
    const keys = new Set(members.flatMap(({ tiles }) => [...tiles.keys()]));
    const tiles: TileMap = new Map();
    const sums = sumsAtDepth(0);
    for (const key of keys) {
      sums.fill(0);
      renderTile(stack, key, sums, 1);
      const tile = tileFromSums(sums);
      if (tile !== null) tiles.set(key, tile);
    }
    const layer = this.#createLayer();
    layer.name = group.name;
    layer.opacity = group.opacity;
    if (group.blend !== PASS_THROUGH) layer.blend = group.blend;
    layer.tiles = tiles;
    layer.parent = parent;
    const before = this.activeLayerId;
    parent.children.splice(index, 1, layer);
    this.#structureChanged();
    this.activeLayerId = layer.id;
    this.#record(
      [
        { kind: "remove", node: group, parent, index },
        { kind: "add", node: layer, parent, index },
      ],
      before,
    );
    return this.bounds;
  }

  /** What a group's contents look like together, without the group's own opacity or blend mode. */
  #groupStack(group: Group): readonly CompositeNode[] {
    const out: CompositeNode[] = [];
    this.#collect(group.children, out, { base: null }, null);
    return out;
  }

  /** Whether a group's contents are shown is the artist's filing, and no part of the undo history. */
  setGroupCollapsed(id: GroupId, collapsed: boolean): void {
    const group = this.#group(id);
    if (group !== undefined && group !== this.#root) group.collapsed = collapsed;
  }

  /** A `gesture` merges a slider drag into one undo step. */
  setGroupField(
    id: GroupId,
    field: GroupField,
    value: string | boolean | number,
    gesture: number | null = null,
  ): void {
    const group = this.#group(id);
    if (this.#busy || group === undefined || group === this.#root || group[field] === value) return;
    const before = group[field];
    (group as unknown as Record<GroupField, string | boolean | number>)[field] = value;
    const top = this.#undo.at(-1)?.steps[0];
    if (
      gesture !== null &&
      top?.kind === "groupField" &&
      top.gesture === gesture &&
      top.groupId === id &&
      top.field === field
    ) {
      top.after = value;
      this.#redo = [];
      return;
    }
    this.#record([{ kind: "groupField", groupId: id, field, before, after: value, gesture }]);
  }

  setLayersField(
    ids: readonly LayerId[],
    field: LayerField,
    value: string | boolean | number | null,
  ): void {
    this.#batch(() => {
      for (const id of ids) this.setLayerField(id, field, value);
    });
  }

  removeLayers(ids: readonly LayerId[]): void {
    this.#batch(() => {
      for (const id of ids) this.removeLayer(id);
    });
  }

  /**
   * Combines layers into the lowest of them, as one step. Returns null if any is hidden, or if they
   * are not side by side in one group, because moving one across a group would change how it looks.
   */
  mergeLayers(ids: readonly LayerId[]): Rect | null {
    const chosen = this.layers.filter((layer) => ids.includes(layer.id));
    const lowest = chosen[0];
    if (this.#busy || chosen.length < 2 || lowest === undefined) return null;
    if (chosen.some((layer) => !isShown(layer) || layer.parent !== lowest.parent)) return null;
    let dirty: Rect | null = null;
    this.#batch(() => {
      // Layers between them stay in order, above the merged result.
      const { children } = lowest.parent;
      chosen.slice(1).forEach((layer, offset) => {
        const fromIndex = children.indexOf(layer);
        const toIndex = children.indexOf(lowest) + offset + 1;
        if (fromIndex === toIndex) return;
        children.splice(fromIndex, 1);
        children.splice(toIndex, 0, layer);
        this.#structureChanged();
        this.#record([
          {
            kind: "move",
            node: layer,
            fromParent: lowest.parent,
            fromIndex,
            toParent: lowest.parent,
            toIndex,
          },
        ]);
      });
      for (const layer of chosen.slice(1)) {
        dirty = unionRect(dirty, this.mergeDown(layer.id));
      }
    });
    return dirty;
  }

  duplicateLayers(ids: readonly LayerId[]): void {
    this.#batch(() => {
      for (const id of ids) this.duplicateLayer(id);
    });
  }

  addJournal(entries: readonly JournalEntry[]): void {
    this.journal.push(...entries);
    if (this.journal.length > MAXIMUM_JOURNAL_ENTRIES) {
      this.journal.splice(0, this.journal.length - MAXIMUM_JOURNAL_ENTRIES);
    }
  }

  /**
   * Pours color into the region around a point. Reading every layer means a color layer can be
   * filled up to line art on the layer above, which is how painting behind line art usually goes.
   */
  fill(x: number, y: number, options: FillOptions): Rect | null {
    const layer = this.#layer(this.activeLayerId);
    if (this.#busy || layer === undefined || !isShown(layer) || isFrozen(layer)) return null;
    const surface = this.#surfaceOf(layer, this.#editingMask && layer.mask !== null);
    const lockAlpha = layer.alphaLocked && !surface.mask;
    const column = Math.floor(x);
    const row = Math.floor(y);
    const { width, height } = this;
    if (column < 0 || row < 0 || column >= width || row >= height) return null;
    const { selection } = this;
    if (selection !== null && coverageAt(selection, column, row) === 0) return null;
    // No control can ask for part of a pixel or less than none, and the quick way cannot do it.
    if (
      !Number.isInteger(options.expand) ||
      options.expand < 0 ||
      !Number.isInteger(column + row)
    ) {
      return this.#fillSlowly(layer, surface, column, row, options);
    }
    // One layer is read where it lies. Only reading every layer needs a picture of them all.
    const source = options.allLayers
      ? this.#everyLayer()
      : tileSource(surface.owner.tiles, surface.blank, width, height);
    const region = floodSource(source, column, row, options.tolerance);
    if (region === null) return null;
    const { bounds, mask, stride, origin } = pourRegion(region, width, height, options.expand);
    const paint = surface.mask ? maskValue(options.color) : 0;
    const [red, green, blue] = surface.mask ? [paint, paint, paint] : options.color;
    // What each level of the shape pours: the color at that coverage, rounded as pixels are.
    const poured = new Uint8ClampedArray(256 * 4);
    for (let level = 0; level < 256; level += 1) {
      const coverage = (level / 255) * options.opacity;
      poured[level * 4] = red * coverage;
      poured[level * 4 + 1] = green * coverage;
      poured[level * 4 + 2] = blue * coverage;
      poured[level * 4 + 3] = 255 * coverage;
    }
    // Opaque color poured at full coverage replaces whatever is there, so whole runs of it are
    // written at once. A selection or alpha lock makes every pixel its own case.
    const solid = new Uint32Array(poured.buffer)[255] as number;
    const runs = poured[255 * 4 + 3] === 255 && !lockAlpha && selection === null;
    const maskWords = new Uint32Array(mask.buffer);
    const clipped = new Uint8ClampedArray(4);
    const changes: TileChange[] = [];
    forEachTile(bounds, (tileColumn, tileRow, left, top, right, bottom) => {
      const key = tileKey(tileColumn, tileRow);
      const before = surface.owner.tiles.get(key) ?? null;
      if (before === null && lockAlpha) return;
      const originX = tileColumn * TILE_SIZE;
      const originY = tileRow * TILE_SIZE;
      let next: Tile | null = null;
      let nextWords: Uint32Array | null = null;
      let touched = false;
      /** Pours one pixel of the shape, at mask index `from`, onto the tile at pixel `to`. */
      const pour = (from: number, to: number, px: number, py: number) => {
        const level = mask[from] as number;
        if (level === 0) return;
        let sourceRed = poured[level * 4] as number;
        let sourceGreen = poured[level * 4 + 1] as number;
        let sourceBlue = poured[level * 4 + 2] as number;
        let sourceAlpha = poured[level * 4 + 3] as number;
        if (selection !== null) {
          const coverage = coverageAt(selection, px, py);
          if (coverage !== 255) {
            const scale = coverage / 255;
            clipped[0] = sourceRed * scale;
            clipped[1] = sourceGreen * scale;
            clipped[2] = sourceBlue * scale;
            clipped[3] = sourceAlpha * scale;
            sourceRed = clipped[0] as number;
            sourceGreen = clipped[1] as number;
            sourceBlue = clipped[2] as number;
            sourceAlpha = clipped[3] as number;
          }
        }
        if (sourceAlpha === 0) return;
        if (next === null) {
          next = (before ?? surface.blank ?? createTile()).slice() as Tile;
          nextWords = new Uint32Array(next.buffer);
        }
        const at = to * 4;
        const keep = 1 - sourceAlpha / 255;
        if (lockAlpha) {
          // Only the color of existing paint changes, as with a brush under alpha lock.
          const paintAlpha = next[at + 3] as number;
          if (paintAlpha === 0) return;
          touched = true;
          next[at] = (sourceRed * paintAlpha) / 255 + (next[at] as number) * keep;
          next[at + 1] = (sourceGreen * paintAlpha) / 255 + (next[at + 1] as number) * keep;
          next[at + 2] = (sourceBlue * paintAlpha) / 255 + (next[at + 2] as number) * keep;
          return;
        }
        touched = true;
        next[at] = sourceRed + (next[at] as number) * keep;
        next[at + 1] = sourceGreen + (next[at + 1] as number) * keep;
        next[at + 2] = sourceBlue + (next[at + 2] as number) * keep;
        next[at + 3] = sourceAlpha + (next[at + 3] as number) * keep;
      };
      if (runs && right - left === TILE_SIZE && bottom - top === TILE_SIZE) {
        // A tile the shape covers completely just becomes the color, with nothing to keep of it.
        let covered = true;
        for (let py = top; py < bottom && covered; py += 1) {
          const from = ((py - bounds.y) * stride - origin + left) >> 2;
          for (let word = from; word < from + TILE_SIZE / 4; word += 1) {
            if (maskWords[word] !== 0xffffffff) {
              covered = false;
              break;
            }
          }
        }
        if (covered) {
          const flat = createTile();
          new Uint32Array(flat.buffer).fill(solid);
          surface.owner.tiles.set(key, flat);
          changes.push([key, before, flat]);
          return;
        }
      }
      for (let py = top; py < bottom; py += 1) {
        // Add a column to these for where it is in the shape and in the tile.
        const maskRow = (py - bounds.y) * stride - origin;
        const tileStart = (py - originY) * TILE_SIZE - originX;
        let px = left;
        // The shape and the tile both start rows on a multiple of four, so from the first such
        // column they can be read and written four pixels at a time.
        const firstWhole = Math.min(right, (left + 3) & ~3);
        const lastWhole = Math.max(firstWhole, right & ~3);
        for (; px < firstWhole; px += 1) pour(maskRow + px, tileStart + px, px, py);
        while (px < lastWhole) {
          const word = maskWords[(maskRow + px) >> 2] as number;
          if (word === 0) {
            px += 4;
          } else if (runs && word === 0xffffffff) {
            let end = px + 4;
            while (end < lastWhole && maskWords[(maskRow + end) >> 2] === 0xffffffff) end += 4;
            if (next === null) {
              next = (before ?? surface.blank ?? createTile()).slice() as Tile;
              nextWords = new Uint32Array(next.buffer);
            }
            (nextWords as Uint32Array).fill(solid, tileStart + px, tileStart + end);
            touched = true;
            px = end;
          } else {
            for (const end = px + 4; px < end; px += 1) pour(maskRow + px, tileStart + px, px, py);
          }
        }
        for (; px < right; px += 1) pour(maskRow + px, tileStart + px, px, py);
      }
      if (!touched || next === null) return;
      surface.owner.tiles.set(key, next);
      changes.push([key, before, next]);
    });
    if (changes.length === 0) return null;
    this.#record([{ kind: "tiles", layerId: layer.id, mask: surface.mask, changes, bounds }]);
    return bounds;
  }

  /** The same pour worked out one pixel at a time, for an `expand` that is not a whole number. */
  #fillSlowly(
    layer: Layer,
    surface: Surface,
    column: number,
    row: number,
    options: FillOptions,
  ): Rect | null {
    const { width, height, selection } = this;
    const lockAlpha = layer.alphaLocked && !surface.mask;
    const pixels = new Uint8ClampedArray(width * height * 4);
    // Empty canvas has to differ from white paint, so a transparent painting reads its real alpha.
    if (options.allLayers && this.paper === null) this.#compositeAlpha(this.bounds, pixels, false);
    else if (options.allLayers) this.composite(this.bounds, pixels, false);
    else {
      if (surface.blank !== null) {
        for (let at = 0; at < pixels.length; at += 4) {
          pixels.fill(surface.fill, at, at + 3);
          pixels[at + 3] = 255;
        }
      }
      copyTiles(surface.owner.tiles, this.bounds, pixels);
    }
    const region = floodRegion(pixels, width, height, column, row, options.tolerance);
    if (region === null) return null;
    const finished = finishFill(region, width, height, options.expand);
    if (finished === null) return null;
    const { bounds, mask } = finished;
    const paint = surface.mask ? maskValue(options.color) : 0;
    const [red, green, blue] = surface.mask ? [paint, paint, paint] : options.color;
    const raster = new Uint8ClampedArray(bounds.width * bounds.height * 4);
    for (let index = 0; index < mask.length; index += 1) {
      const coverage = ((mask[index] as number) / 255) * options.opacity;
      const at = index * 4;
      raster[at] = red * coverage;
      raster[at + 1] = green * coverage;
      raster[at + 2] = blue * coverage;
      raster[at + 3] = 255 * coverage;
    }
    if (selection !== null) clipToSelection(raster, bounds, selection);
    const changes: TileChange[] = [];
    forEachTile(bounds, (tileColumn, tileRow, left, top, right, bottom) => {
      const key = tileKey(tileColumn, tileRow);
      const before = surface.owner.tiles.get(key) ?? null;
      if (before === null && lockAlpha) return;
      const next = (before ?? surface.blank ?? createTile()).slice() as Tile;
      const originX = tileColumn * TILE_SIZE;
      const originY = tileRow * TILE_SIZE;
      let touched = false;
      for (let py = top; py < bottom; py += 1) {
        for (let px = left; px < right; px += 1) {
          const from = ((py - bounds.y) * bounds.width + px - bounds.x) * 4;
          const sourceAlpha = (raster[from + 3] as number) / 255;
          if (sourceAlpha === 0) continue;
          const to = ((py - originY) * TILE_SIZE + px - originX) * 4;
          const paintAlpha = next[to + 3] as number;
          if (lockAlpha) {
            // Only the color of existing paint changes, as with a brush under alpha lock.
            if (paintAlpha === 0) continue;
            touched = true;
            for (let channel = 0; channel < 3; channel += 1) {
              next[to + channel] =
                ((raster[from + channel] as number) * paintAlpha) / 255 +
                (next[to + channel] as number) * (1 - sourceAlpha);
            }
            continue;
          }
          touched = true;
          for (let channel = 0; channel < 4; channel += 1) {
            next[to + channel] =
              (raster[from + channel] as number) +
              (next[to + channel] as number) * (1 - sourceAlpha);
          }
        }
      }
      if (!touched) return;
      surface.owner.tiles.set(key, next);
      changes.push([key, before, next]);
    });
    if (changes.length === 0) return null;
    this.#record([{ kind: "tiles", layerId: layer.id, mask: surface.mask, changes, bounds }]);
    return bounds;
  }

  /** The area around a point in the active layer or everything showing, whatever color it is. */
  colorSelection(
    x: number,
    y: number,
    tolerance: number,
    contiguous: boolean,
    allLayers: boolean,
  ): Selection | null {
    const layer = this.#layer(this.activeLayerId);
    if (layer === undefined) return null;
    const { width, height } = this;
    // One layer is read where it lies. Only reading every layer needs a picture of them all.
    const source = allLayers ? this.#everyLayer() : tileSource(layer.tiles, null, width, height);
    return selectionFromSource(source, x, y, tolerance, contiguous);
  }

  /**
   * Everything showing, for the bucket and the wand to read. Each tile is composited when one of
   * them first looks at it, so a region in one corner never pays for the rest of the painting.
   */
  #everyLayer(): PixelSource {
    const { width, height, paper } = this;
    // Tiles being rewritten where they stand cannot be kept, so this is the one case done whole.
    if (this.#busy) {
      const pixels = new Uint8ClampedArray(width * height * 4);
      // Empty canvas has to differ from white paint, so a transparent painting reads its real alpha.
      if (paper === null) this.#compositeAlpha(this.bounds, pixels, false);
      else this.composite(this.bounds, pixels, false);
      return flatSource(pixels, width, height);
    }
    const stack = this.compositeStack(false);
    this.#useCache(stack, paper ?? "alpha");
    const composed = {
      get: (key: number) =>
        this.#composed(stack, key, key % 65536, Math.floor(key / 65536), paper) ?? undefined,
    };
    let bare: Tile | null = null;
    if (paper !== null) {
      bare = createTile();
      fillPaper(bare, TILE_BYTES, paper);
    }
    return tileSource(composed as TileMap, bare, width, height);
  }

  /** The paint on one layer, with its own soft edges, or null if nothing is painted there. */
  paintSelection(id: LayerId): Selection | null {
    const layer = this.#layer(id);
    if (layer === undefined) return null;
    return selectionFromPaint(layer.tiles, this.width, this.height);
  }

  /** Removes layers with nothing painted on them, keeping at least one. */
  removeEmptyLayers(): void {
    const empty = this.layers.filter((layer) => layer.tiles.size === 0).map(({ id }) => id);
    this.#batch(() => {
      this.removeLayers(this.layers.length === empty.length ? empty.slice(1) : empty);
      // A group left with nothing in it is empty too, innermost first.
      for (const group of [...this.groups].reverse()) {
        if (flatten(group).length === 0 && group.children.length === 0) this.removeLayer(group.id);
      }
    });
  }

  /** Turns the paper in scanned or imported art into transparency, keeping how it looks on white. */
  whiteToTransparent(id: LayerId): Rect | null {
    const layer = this.#layer(id);
    if (this.#busy || layer === undefined || isFrozen(layer)) return null;
    const changes: TileChange[] = [];
    for (const [key, tile] of layer.tiles) changes.push([key, tile, whiteToClear(tile)]);
    if (changes.length === 0) return null;
    for (const [key, , after] of changes) {
      if (after === null) layer.tiles.delete(key);
      else layer.tiles.set(key, after);
    }
    this.#record([{ kind: "tiles", layerId: id, mask: false, changes, bounds: this.bounds }]);
    return this.bounds;
  }

  // Masks

  /** Adds a mask that shows everything, or only the selection if there is one, and paints on it. */
  addMask(id: LayerId): void {
    const layer = this.#layer(id);
    if (this.#busy || layer === undefined || layer.mask !== null || isFrozen(layer)) return;
    const after: LayerMask =
      this.selection === null
        ? { tiles: new Map(), fill: 255, enabled: true }
        : maskFromSelection(this.selection);
    layer.mask = after;
    if (id === this.activeLayerId) this.#editingMask = true;
    this.#record([{ kind: "mask", layerId: id, before: null, after }]);
  }

  /** Takes the mask away. The layer's paint was never changed, so all of it comes back. */
  removeMask(id: LayerId): void {
    const layer = this.#layer(id);
    if (this.#busy || layer === undefined || layer.mask === null || isFrozen(layer)) return;
    const before = layer.mask;
    layer.mask = null;
    if (id === this.activeLayerId) this.#editingMask = false;
    this.#record([{ kind: "mask", layerId: id, before, after: null }]);
  }

  /** Turns what the mask hides into real erasing, and removes the mask. */
  applyMask(id: LayerId): void {
    const layer = this.#layer(id);
    if (this.#busy || layer === undefined || isFrozen(layer)) return;
    if (layer.mask === null || !layer.mask.enabled) return;
    if (id === this.activeLayerId) this.#editingMask = false;
    this.#record(this.#bakeMask(layer));
  }

  /** Applies a mask to the layer's paint and removes it. Answers with the steps to undo that. */
  #bakeMask(layer: Layer): Step[] {
    const mask = layer.mask;
    if (mask === null) return [];
    const steps: Step[] = [];
    if (mask.enabled) {
      const changes: TileChange[] = [];
      for (const [key, tile] of layer.tiles) {
        const shape = mask.tiles.get(key);
        if (shape === undefined && mask.fill === 255) continue;
        const next = createTile();
        if (shape !== undefined) {
          for (let at = 0; at < TILE_BYTES; at += 4) {
            const value = (shape[at] as number) / 255;
            next[at] = (tile[at] as number) * value;
            next[at + 1] = (tile[at + 1] as number) * value;
            next[at + 2] = (tile[at + 2] as number) * value;
            next[at + 3] = (tile[at + 3] as number) * value;
          }
        }
        const after = isTileEmpty(next) ? null : next;
        changes.push([key, tile, after]);
      }
      for (const [key, , after] of changes) {
        if (after === null) layer.tiles.delete(key);
        else layer.tiles.set(key, after);
      }
      if (changes.length > 0) {
        steps.push({ kind: "tiles", layerId: layer.id, mask: false, changes, bounds: this.bounds });
      }
    }
    layer.mask = null;
    steps.push({ kind: "mask", layerId: layer.id, before: mask, after: null });
    return steps;
  }

  /** Swaps what the mask shows and hides, only within the selection if there is one. */
  invertMask(id: LayerId): Rect | null {
    const layer = this.#layer(id);
    if (this.#busy || layer === undefined || layer.mask === null || isFrozen(layer)) return null;
    const { mask } = layer;
    if (this.selection === null) {
      const after = invertMask(mask);
      layer.mask = after;
      this.#record([{ kind: "mask", layerId: id, before: mask, after }]);
      return this.bounds;
    }
    const { selection } = this;
    const blank = blankMaskTile(mask.fill);
    const changes: TileChange[] = [];
    forEachTile(selection.bounds, (column, row, left, top, right, bottom) => {
      const key = tileKey(column, row);
      const before = mask.tiles.get(key) ?? null;
      const next = (before ?? blank).slice() as Tile;
      const originX = column * TILE_SIZE;
      const originY = row * TILE_SIZE;
      let touched = false;
      for (let y = top; y < bottom; y += 1) {
        for (let x = left; x < right; x += 1) {
          const coverage = coverageAt(selection, x, y);
          if (coverage === 0) continue;
          const at = ((y - originY) * TILE_SIZE + (x - originX)) * 4;
          const value = next[at] as number;
          const flipped = value + ((255 - 2 * value) * coverage) / 255;
          next[at] = flipped;
          next[at + 1] = flipped;
          next[at + 2] = flipped;
          touched = true;
        }
      }
      if (!touched) return;
      mask.tiles.set(key, next);
      changes.push([key, before, next]);
    });
    if (changes.length === 0) return null;
    this.#record([{ kind: "tiles", layerId: id, mask: true, changes, bounds: selection.bounds }]);
    return selection.bounds;
  }

  setMaskEnabled(id: LayerId, enabled: boolean): void {
    const layer = this.#layer(id);
    if (this.#busy || layer === undefined || layer.mask === null) return;
    if (layer.mask.enabled === enabled) return;
    const before = layer.mask;
    const after: LayerMask = { ...before, enabled };
    layer.mask = after;
    this.#record([{ kind: "mask", layerId: id, before, after }]);
  }

  /** Changes what the painting sits on, as one undo step. */
  setPaper(paper: Paper): Rect | null {
    if (this.#busy) return null;
    const before = this.paper;
    this.paper = paper;
    this.#record([{ kind: "paper", before, after: paper }]);
    return this.bounds;
  }

  /** Chooses where strokes land, and whether that is the layer's paint or its mask. */
  selectLayer(id: LayerId, mask = false): void {
    const layer = this.#layer(id);
    if (this.#busy || layer === undefined) return;
    this.activeLayerId = id;
    this.#editingMask = mask && layer.mask !== null;
    this.#committedMask = this.#editingMask;
  }

  /** A `gesture` merges a slider drag into one undo step. */
  setLayerField(
    id: LayerId,
    field: LayerField,
    value: string | boolean | number | null,
    gesture: number | null = null,
  ): void {
    const layer = this.#layer(id);
    if (this.#busy || layer === undefined || layer[field] === value) return;
    const before = layer[field];
    (layer as unknown as Record<LayerField, string | boolean | number | null>)[field] = value;

    const top = this.#undo.at(-1)?.steps[0];
    if (
      gesture !== null &&
      top?.kind === "field" &&
      top.gesture === gesture &&
      top.layerId === id &&
      top.field === field
    ) {
      top.after = value;
      this.#redo = [];
      return;
    }
    this.#record([{ kind: "field", layerId: id, field, before, after: value, gesture }]);
  }

  // Selection

  /** Selecting is an edit like any other, so undo steps back through it. */
  setSelection(selection: Selection | null): void {
    if (this.#busy || selection === this.selection) return;
    const before = this.selection;
    this.selection = selection;
    this.#record([{ kind: "selection", before, after: selection }]);
  }

  /** Removes the selected pixels from the active layer. */
  clearSelected(): Rect | null {
    const selection = this.selection;
    const layer = this.#layer(this.activeLayerId);
    if (
      this.#busy ||
      selection === null ||
      layer === undefined ||
      !isShown(layer) ||
      isFrozen(layer)
    ) {
      return null;
    }
    const surface = this.#surfaceOf(layer, this.#editingMask && layer.mask !== null);
    if (layer.alphaLocked && !surface.mask) return null;
    const changes = surface.mask
      ? this.#hideOnMask(layer.mask as LayerMask, selection)
      : this.#eraseSelected(layer, selection);
    if (changes.length === 0) return null;
    this.#record([
      { kind: "tiles", layerId: layer.id, mask: surface.mask, changes, bounds: selection.bounds },
    ]);
    return selection.bounds;
  }

  /** Erasing while on a mask hides, the way a stroke of the eraser does. */
  #hideOnMask(mask: LayerMask, selection: Selection): TileChange[] {
    const changes: TileChange[] = [];
    forEachTile(selection.bounds, (column, row, left, top, right, bottom) => {
      const key = tileKey(column, row);
      const before = mask.tiles.get(key) ?? null;
      if (before === null && mask.fill === 0) return;
      const next = hideSelected(
        before ?? blankMaskTile(mask.fill),
        selection,
        column * TILE_SIZE,
        row * TILE_SIZE,
        left,
        top,
        right,
        bottom,
      );
      if (next === null) return;
      if (isMaskTileBlank(next, mask.fill)) mask.tiles.delete(key);
      else mask.tiles.set(key, next);
      changes.push([key, before, mask.tiles.get(key) ?? null]);
    });
    return changes;
  }

  /** Removes what is selected from a layer's paint, and returns the tiles that changed. */
  #eraseSelected(layer: Layer, selection: Selection): TileChange[] {
    const changes: TileChange[] = [];
    forEachTile(selection.bounds, (column, row, left, top, right, bottom) => {
      const key = tileKey(column, row);
      const tile = layer.tiles.get(key);
      if (tile === undefined) return;
      const after = eraseSelected(
        tile,
        selection,
        column * TILE_SIZE,
        row * TILE_SIZE,
        left,
        top,
        right,
        bottom,
      );
      if (after === tile) return;
      if (after === null) layer.tiles.delete(key);
      else layer.tiles.set(key, after);
      changes.push([key, tile, after]);
    });
    return changes;
  }

  // Transform

  /**
   * Lifts the selected artwork, or the whole layer, off the active layer. Returns the frame around it,
   * or null if there is nothing there to lift.
   */
  beginTransform(): Rect | null {
    const layer = this.#layer(this.activeLayerId);
    if (this.#busy || layer === undefined || !isShown(layer) || isFrozen(layer)) return null;
    const onMask = this.#editingMask && layer.mask !== null;
    const parts: TransformPart[] = [];
    let frame: Rect | null;
    if (onMask) {
      frame = this.#maskFrame(layer.mask as LayerMask);
      if (frame === null) return null;
      parts.push(this.#liftMaskPart(layer, frame));
    } else {
      frame = contentFrame(layer.tiles, 3, 0, this.selection, this.bounds);
      if (frame === null) return null;
      parts.push(this.#liftPaintPart(layer, frame));
      // A mask rides along with the paint it hides, so nothing slips out from behind it.
      if (layer.mask !== null) {
        const reach = this.#maskFrame(layer.mask);
        if (reach !== null) parts.push(this.#liftMaskPart(layer, reach));
      }
    }
    this.#transform = { layer, parts, frame, matrix: IDENTITY };
    this.setTransform(IDENTITY);
    return frame;
  }

  /** The part of a mask that would be lifted: selected, and painted away from its fill. */
  #maskFrame(mask: LayerMask): Rect | null {
    return contentFrame(mask.tiles, 0, mask.fill, this.selection, this.bounds);
  }

  #liftPaintPart(layer: Layer, frame: Rect): TransformPart {
    const original = layer.tiles;
    const { pixels, base } = liftPaint(original, this.selection, frame);
    layer.tiles = new Map(base);
    const surface = this.#surfaceOf(layer, false);
    const floating = new FloatingImage({ bounds: frame, pixels });
    return { surface, original, preview: new TransformPreview(floating, base, surface.blank) };
  }

  #liftMaskPart(layer: Layer, frame: Rect): TransformPart {
    const mask = layer.mask as LayerMask;
    const original = mask.tiles;
    const { pixels, base } = liftMask(original, mask.fill, this.selection, frame);
    mask.tiles = new Map(base);
    const surface = this.#surfaceOf(layer, true);
    const floating = new FloatingImage({ bounds: frame, pixels });
    return { surface, original, preview: new TransformPreview(floating, base, surface.blank) };
  }

  /** Redraws the preview, and returns the area that changed. */
  setTransform(matrix: Affine): Rect | null {
    const active = this.#transform;
    if (active === null) return null;
    active.matrix = matrix;
    let dirty: Rect | null = null;
    for (const part of active.parts) dirty = unionRect(dirty, this.#renderPart(part, matrix));
    return dirty;
  }

  #renderPart({ preview, surface }: TransformPart, matrix: Affine): Rect | null {
    return preview.draw(matrix, this.bounds, surface.owner.tiles, this.onTileWrite);
  }

  /** Makes the transform one undoable edit. Not moving anything leaves no trace at all. */
  commitTransform(matrix: Affine): Rect | null {
    const active = this.#transform;
    if (active === null) return null;
    if (isIdentity(matrix)) return this.cancelTransform();
    let dirty = this.setTransform(matrix);
    this.#transform = null;
    const { layer } = active;
    const steps: Step[] = [];
    for (const { surface, original, preview } of active.parts) {
      const { floating, shown } = preview;
      dirty = unionRect(dirty, floating.bounds);
      const changes: TileChange[] = [];
      for (const key of new Set([...original.keys(), ...surface.owner.tiles.keys()])) {
        const before = original.get(key) ?? null;
        let after = surface.owner.tiles.get(key) ?? null;
        if (after !== null && isSurfaceBlank(surface, after)) {
          surface.owner.tiles.delete(key);
          after = null;
        }
        if (before !== after) changes.push([key, before, after]);
      }
      if (changes.length > 0) {
        steps.push({
          kind: "tiles",
          layerId: layer.id,
          mask: surface.mask,
          changes,
          bounds: dirty ?? floating.bounds,
        });
      }
      this.recentBounds = unionRect(this.recentBounds, shown);
    }
    const before = this.selection;
    if (before !== null) {
      this.selection = transformSelection(before, matrix, this.width, this.height);
      steps.push({ kind: "selection", before, after: this.selection });
    }
    if (steps.length > 0) this.#record(steps);
    return dirty;
  }

  cancelTransform(): Rect | null {
    const active = this.#transform;
    if (active === null) return null;
    this.#transform = null;
    let dirty: Rect | null = null;
    for (const { surface, original, preview } of active.parts) {
      surface.owner.tiles = original;
      dirty = unionRect(dirty, unionRect(preview.shown, preview.floating.bounds));
    }
    return dirty;
  }

  // Adjustments

  /**
   * Whether a layer's paint can be adjusted, so the worker can check before showing a preview. An
   * adjustment changes color and sharpness, which a mask has none of, so while the mask is what
   * brushes land on it refuses rather than quietly changing paint the artist did not pick.
   */
  canAdjustLayer(id: LayerId): boolean {
    const layer = this.#layer(id);
    if (this.#busy || layer === undefined || !isShown(layer) || isFrozen(layer)) return false;
    return !(this.#editingMask && id === this.activeLayerId && layer.mask !== null);
  }

  /** Changes one layer's color or sharpness, under the selection if there is one. */
  adjustLayer(id: LayerId, adjustment: Adjustment): Rect | null {
    const layer = this.#layer(id);
    if (layer === undefined || !this.canAdjustLayer(id)) return null;
    if (isNeutral(adjustment)) return null;
    const { selection } = this;
    let changes: readonly (readonly [number, Tile | null, Tile | null])[];
    let area: Rect;
    if (adjustment.kind === "blur") {
      changes = blurTiles(
        layer.tiles,
        this.width,
        this.height,
        selection,
        adjustment.radius,
        layer.alphaLocked,
      );
      const painted = selection?.bounds ?? expandRect(this.bounds, blurReach(adjustment.radius));
      area = intersectRect(painted, this.bounds) ?? this.bounds;
    } else {
      area = selection?.bounds ?? this.bounds;
      changes = adjustColors(layer.tiles, area, selection, adjustment);
    }
    if (changes.length === 0) return null;
    for (const [key, , after] of changes) {
      if (after === null) layer.tiles.delete(key);
      else layer.tiles.set(key, after);
    }
    this.#record([{ kind: "tiles", layerId: layer.id, mask: false, changes, bounds: area }]);
    return area;
  }

  // Canvas size

  /**
   * Gives the painting a new size, with the old canvas's top left at (offsetX, offsetY) on the new
   * one. Paint that lands off it is gone from the layers, though undo brings it back.
   */
  resizeCanvas(width: number, height: number, offsetX: number, offsetY: number): Rect | null {
    if (!validCanvas(width, height) || !Number.isInteger(offsetX) || !Number.isInteger(offsetY)) {
      return null;
    }
    if (width === this.width && height === this.height && offsetX === 0 && offsetY === 0) {
      return null;
    }
    const selection =
      this.selection === null
        ? null
        : transformSelection(
            this.selection,
            { ...IDENTITY, e: offsetX, f: offsetY },
            width,
            height,
          );
    return this.#changeCanvas(
      width,
      height,
      selection,
      (tiles) => offsetTiles(tiles, width, height, offsetX, offsetY),
      (mask) => offsetMask(mask, width, height, offsetX, offsetY),
    );
  }

  /** Resamples every layer to a new size. `smooth` is false for hard-edged pixel art. */
  scaleCanvas(width: number, height: number, smooth: boolean): Rect | null {
    if (!validCanvas(width, height) || (width === this.width && height === this.height)) {
      return null;
    }
    const sourceWidth = this.width;
    const sourceHeight = this.height;
    const selection =
      this.selection === null
        ? null
        : transformSelection(
            this.selection,
            { a: width / sourceWidth, b: 0, c: 0, d: height / sourceHeight, e: 0, f: 0 },
            width,
            height,
          );
    return this.#changeCanvas(
      width,
      height,
      selection,
      (tiles) => scaleTiles(tiles, sourceWidth, sourceHeight, width, height, smooth),
      (mask) => scaleMask(mask, sourceWidth, sourceHeight, width, height, smooth),
    );
  }

  #changeCanvas(
    width: number,
    height: number,
    selection: Selection | null,
    paintFor: (tiles: TileMap) => TileMap,
    maskFor: (mask: LayerMask) => TileMap,
  ): Rect | null {
    if (this.#busy) return null;
    const before = this.#canvasState(this.selection);
    for (const layer of this.layers) {
      replaceTiles(layer.tiles, paintFor(layer.tiles));
      if (layer.mask !== null) replaceTiles(layer.mask.tiles, maskFor(layer.mask));
    }
    this.#width = width;
    this.#height = height;
    this.selection = selection;
    const after = this.#canvasState(selection);
    this.proposal = null;
    this.recentBounds = null;
    this.#record([{ kind: "canvas", before, after }]);
    return this.bounds;
  }

  #canvasState(selection: Selection | null): CanvasState {
    const tiles = new Map<LayerId, TileMap>();
    const masks = new Map<LayerId, TileMap>();
    for (const layer of this.layers) {
      tiles.set(layer.id, new Map(layer.tiles));
      if (layer.mask !== null) masks.set(layer.id, new Map(layer.mask.tiles));
    }
    return { width: this.width, height: this.height, tiles, masks, selection };
  }

  /**
   * The state a canvas step goes back or forward to. Later edits never reach `state`. A map is
   * rewritten in place because other steps of the history hold on to the same mask object.
   */
  #restoreCanvas(state: CanvasState): void {
    this.#width = state.width;
    this.#height = state.height;
    this.selection = state.selection;
    this.proposal = null;
    this.recentBounds = null;
    for (const layer of this.layers) {
      replaceTiles(layer.tiles, state.tiles.get(layer.id) ?? new Map());
      if (layer.mask !== null)
        replaceTiles(layer.mask.tiles, state.masks.get(layer.id) ?? new Map());
    }
  }

  // Assist

  setProposal(proposal: Proposal | null): void {
    this.proposal = proposal;
  }

  /**
   * Commits the proposal as an ordinary layer above the stack, keeping its opacity so the result
   * matches the preview exactly. The artist's next strokes land above it, on the empty top layer if
   * there is one and on a new layer otherwise.
   */
  acceptProposal(name?: string): Rect | null {
    const proposal = this.proposal;
    if (proposal === null || this.#busy) return null;
    this.proposal = null;

    const before = this.activeLayerId;
    const patch = this.#createLayer();
    patch.name = name === undefined || name === "" ? `Suggestion ${patch.id}` : name.slice(0, 80);
    patch.opacity = proposal.opacity;
    patch.tiles = proposal.tiles;
    patch.parent = this.#root;

    const steps: Step[] = [];
    const root = this.#root;
    const top = root.children.at(-1) as LayerNode;
    if (!isGroup(top) && top.tiles.size === 0 && isShown(top)) {
      const index = root.children.length - 1;
      root.children.splice(index, 0, patch);
      steps.push({ kind: "add", node: patch, parent: root, index });
      this.activeLayerId = top.id;
    } else {
      root.children.push(patch);
      steps.push({ kind: "add", node: patch, parent: root, index: root.children.length - 1 });
      const paint = this.#createLayer();
      paint.parent = root;
      root.children.push(paint);
      steps.push({ kind: "add", node: paint, parent: root, index: root.children.length - 1 });
      this.activeLayerId = paint.id;
    }
    this.#structureChanged();
    this.#record(steps, before);
    return proposal.edit;
  }

  // History

  undo(): Rect | null {
    const entry = this.#busy ? undefined : this.#undo.pop();
    if (entry === undefined) return null;
    let dirty: Rect | null = null;
    for (let index = entry.steps.length - 1; index >= 0; index -= 1) {
      dirty = unionRect(dirty, this.#revert(entry.steps[index] as Step));
    }
    this.activeLayerId = entry.activeBefore;
    this.#editingMask = entry.maskBefore;
    this.#committedMask = entry.maskBefore;
    this.#redo.push(entry);
    return dirty;
  }

  redo(): Rect | null {
    const entry = this.#busy ? undefined : this.#redo.pop();
    if (entry === undefined) return null;
    let dirty: Rect | null = null;
    for (const step of entry.steps) dirty = unionRect(dirty, this.#apply(step));
    this.activeLayerId = entry.activeAfter;
    this.#editingMask = entry.maskAfter;
    this.#committedMask = entry.maskAfter;
    this.#undo.push(entry);
    return dirty;
  }

  /** Makes everything `action` does a single undo step. */
  #batch(action: () => void): void {
    if (this.#batching !== null) {
      action();
      return;
    }
    const activeBefore = this.activeLayerId;
    this.#batching = [];
    try {
      action();
    } finally {
      const steps = this.#batching;
      this.#batching = null;
      if (steps.length > 0) this.#record(steps, activeBefore);
    }
  }

  #record(steps: readonly Step[], activeBefore = this.activeLayerId): void {
    if (this.#batching !== null) {
      this.#batching.push(...steps);
      return;
    }
    let bytes = 256;
    for (const step of steps) {
      if (step.kind === "tiles") bytes += step.changes.length * TILE_BYTES;
      if (step.kind === "selection") bytes += step.after?.mask.length ?? 0;
      if (step.kind === "mask") bytes += (step.after?.tiles.size ?? 0) * TILE_BYTES;
      if (step.kind === "add" || step.kind === "remove") bytes += nodeBytes(step.node);
      if (step.kind === "canvas") {
        for (const tiles of step.after.tiles.values()) bytes += tiles.size * TILE_BYTES;
        for (const tiles of step.after.masks.values()) bytes += tiles.size * TILE_BYTES;
        bytes +=
          (step.before.selection?.mask.length ?? 0) + (step.after.selection?.mask.length ?? 0);
      }
    }
    // A layer without a mask has nothing to paint on but its paint, whatever was picked before.
    if (this.#editingMask && this.#layer(this.activeLayerId)?.mask == null) {
      this.#editingMask = false;
    }
    this.#undo.push({
      steps,
      activeBefore,
      activeAfter: this.activeLayerId,
      maskBefore: this.#committedMask,
      maskAfter: this.#editingMask,
      bytes,
    });
    this.#committedMask = this.#editingMask;
    this.#redo = [];
    let total = 0;
    for (const entry of this.#undo) total += entry.bytes;
    while (total > this.historyBytes && this.#undo.length > 1) {
      total -= (this.#undo.shift() as HistoryEntry).bytes;
    }
  }

  #apply(step: Step): Rect | null {
    switch (step.kind) {
      case "paper":
        this.paper = step.after;
        return this.bounds;
      case "canvas":
        this.#restoreCanvas(step.after);
        return this.bounds;
      case "selection":
        this.selection = step.after;
        return null;
      case "tiles": {
        const owner = this.#tilesOwner(step);
        for (const [key, , after] of step.changes) {
          if (after === null) owner.tiles.delete(key);
          else owner.tiles.set(key, after);
        }
        return step.bounds;
      }
      case "mask":
        (this.#layer(step.layerId) as Layer).mask = step.after;
        return this.bounds;
      case "add":
        step.node.parent = step.parent;
        step.parent.children.splice(step.index, 0, step.node);
        this.#structureChanged();
        return this.bounds;
      case "remove":
        step.parent.children.splice(step.index, 1);
        this.#structureChanged();
        return this.bounds;
      case "move":
        step.fromParent.children.splice(step.fromIndex, 1);
        step.toParent.children.splice(step.toIndex, 0, step.node);
        step.node.parent = step.toParent;
        this.#structureChanged();
        return this.bounds;
      case "field":
        this.#setField(step.layerId, step.field, step.after);
        return this.bounds;
      case "groupField":
        this.#setGroupFieldRaw(step.groupId, step.field, step.after);
        return this.bounds;
    }
  }

  #revert(step: Step): Rect | null {
    switch (step.kind) {
      case "paper":
        this.paper = step.before;
        return this.bounds;
      case "canvas":
        this.#restoreCanvas(step.before);
        return this.bounds;
      case "selection":
        this.selection = step.before;
        return null;
      case "tiles": {
        const owner = this.#tilesOwner(step);
        for (const [key, before] of step.changes) {
          if (before === null) owner.tiles.delete(key);
          else owner.tiles.set(key, before);
        }
        return step.bounds;
      }
      case "mask":
        (this.#layer(step.layerId) as Layer).mask = step.before;
        return this.bounds;
      case "add":
        step.parent.children.splice(step.index, 1);
        this.#structureChanged();
        return this.bounds;
      case "remove":
        step.node.parent = step.parent;
        step.parent.children.splice(step.index, 0, step.node);
        this.#structureChanged();
        return this.bounds;
      case "move":
        step.toParent.children.splice(step.toIndex, 1);
        step.fromParent.children.splice(step.fromIndex, 0, step.node);
        step.node.parent = step.fromParent;
        this.#structureChanged();
        return this.bounds;
      case "field":
        this.#setField(step.layerId, step.field, step.before);
        return this.bounds;
      case "groupField":
        this.#setGroupFieldRaw(step.groupId, step.field, step.before);
        return this.bounds;
    }
  }

  #tilesOwner(step: { readonly layerId: LayerId; readonly mask: boolean }): { tiles: TileMap } {
    const layer = this.#layer(step.layerId) as Layer;
    return step.mask ? (layer.mask as LayerMask) : layer;
  }

  #setField(id: LayerId, field: LayerField, value: string | boolean | number | null): void {
    const layer = this.#layer(id) as Layer;
    (layer as unknown as Record<LayerField, string | boolean | number | null>)[field] = value;
  }

  #setGroupFieldRaw(id: GroupId, field: GroupField, value: string | boolean | number): void {
    const group = this.#group(id) as Group;
    (group as unknown as Record<GroupField, string | boolean | number>)[field] = value;
  }

  #layer(id: LayerId): Layer | undefined {
    return this.layers.find((layer) => layer.id === id);
  }

  #node(id: number): LayerNode | undefined {
    return this.#layer(id) ?? this.groups.find((group) => group.id === id);
  }

  /** A group by id, where null means the painting's top level. */
  #group(id: GroupId | null): Group | undefined {
    if (id === null) return this.#root;
    return this.groups.find((group) => group.id === id);
  }

  #ancestors(node: LayerNode): Group[] {
    const out: Group[] = [];
    for (let group = node.parent; group !== null; group = group.parent) out.push(group);
    return out;
  }

  #isInside(group: Group, ancestor: Group): boolean {
    return group === ancestor || this.#ancestors(group).includes(ancestor);
  }

  /** These nodes, in the order they sit on the painting. */
  #inOrder(ids: readonly number[]): LayerNode[] {
    const out: LayerNode[] = [];
    const visit = (group: Group) => {
      for (const child of group.children) {
        if (ids.includes(child.id)) out.push(child);
        if (isGroup(child)) visit(child);
      }
    };
    visit(this.#root);
    return out;
  }

  /** The nearest group that composites apart from what is below it, or the painting itself. */
  #scopeOf(layer: Layer): Group {
    for (let group: Group | null = layer.parent; group !== null; group = group.parent) {
      if (group.blend !== PASS_THROUGH) return group;
    }
    return this.#root;
  }

  #createGroup(name?: string): Group {
    const id = this.#nextLayerId;
    this.#nextLayerId += 1;
    const number = this.#nextGroupNumber;
    this.#nextGroupNumber += 1;
    return {
      id,
      name: name ?? `Group ${number}`,
      visible: true,
      opacity: 1,
      blend: PASS_THROUGH,
      locked: false,
      collapsed: false,
      parent: this.#root,
      children: [],
    };
  }

  #createLayer(): Layer {
    const id = this.#nextLayerId;
    this.#nextLayerId += 1;
    const number = this.#nextLayerNumber;
    this.#nextLayerNumber += 1;
    return {
      id,
      name: `Layer ${number}`,
      visible: true,
      opacity: 1,
      blend: "normal",
      clipped: false,
      locked: false,
      alphaLocked: false,
      mask: null,
      folder: null,
      folderHidden: false,
      parent: this.#root,
      tiles: new Map(),
    };
  }

  // Compositing

  /** What to draw, bottom to top. Assist captures leave out the proposal. */
  compositeStack(
    includeProposal = true,
    preview: AdjustPreview | null = null,
  ): readonly CompositeNode[] {
    this.#settleStroke();
    const out: CompositeNode[] = [];
    this.#collect(this.#root.children, out, { base: null }, preview);
    if (includeProposal && this.proposal !== null) {
      const { tiles, opacity } = this.proposal;
      out.push({ kind: "layer", tiles, opacity, blend: "normal", clip: null, mask: null });
    }
    return out;
  }

  /**
   * `scope.base` is the layer a clipped layer shows through. A pass-through group is transparent to
   * clipping, because a folder always was. An isolated one has its own, and nothing clips across it.
   */
  #collect(
    nodes: readonly LayerNode[],
    out: CompositeNode[] | null,
    scope: { base: Layer | null },
    preview: AdjustPreview | null,
  ): void {
    // Only a blur has its own tiles. A clip reads the layer's alpha, which no other change alters.
    const shownTiles = (layer: Layer) =>
      preview?.layerId === layer.id && preview.tiles !== null ? preview.tiles : layer.tiles;
    for (const node of nodes) {
      if (isGroup(node)) {
        if (node.blend === PASS_THROUGH) {
          const inside: CompositeNode[] = [];
          this.#collect(node.children, node.visible ? inside : null, scope, preview);
          if (out === null || !node.visible || inside.length === 0) continue;
          if (node.opacity >= 1) out.push(...inside);
          else {
            out.push({
              kind: "group",
              children: inside,
              opacity: node.opacity,
              blend: PASS_THROUGH,
            });
          }
          continue;
        }
        const inside: CompositeNode[] = [];
        this.#collect(node.children, node.visible ? inside : null, { base: null }, preview);
        scope.base = null;
        if (out === null || !node.visible || inside.length === 0) continue;
        out.push({ kind: "group", children: inside, opacity: node.opacity, blend: node.blend });
        continue;
      }
      // A clipped layer with nothing below to clip to is an ordinary layer.
      if (!node.clipped || scope.base === null) scope.base = node;
      const base = scope.base;
      const clipped = node !== base;
      if (out === null || !isShown(node) || (clipped && !isShown(base))) continue;
      const adjustment = preview?.layerId === node.id ? preview.adjustment : null;
      out.push({
        kind: "layer",
        tiles: shownTiles(node),
        opacity: node.opacity,
        blend: node.blend,
        mask: compositeMask(node),
        ...(adjustment === null ? {} : { adjust: { adjustment, selection: this.selection } }),
        clip: clipped
          ? { tiles: shownTiles(base), opacity: base.opacity, mask: compositeMask(base) }
          : null,
      });
    }
  }

  /** The layer that a clipped layer shows through. */
  #clipBase(layer: Layer): Layer | null {
    const flat = this.layers;
    const scope = this.#scopeOf(layer);
    for (let below = flat.indexOf(layer) - 1; below >= 0; below -= 1) {
      const candidate = flat[below] as Layer;
      if (this.#scopeOf(candidate) !== scope) return null;
      if (!candidate.clipped) return candidate;
      const next = flat[below - 1];
      if (next === undefined || this.#scopeOf(next) !== scope) return candidate;
    }
    return null;
  }

  /**
   * Composites an area over white paper into opaque RGBA. This is the definition of the painting's
   * pixels: exports and model input use it, and the GPU's display copy is tested against it.
   */
  /**
   * The finished painting with no paper behind it, as straight-alpha RGBA of the whole document.
   * Each layer is merged the same way the paper version is, so it matches that over white.
   */
  compositeTransparent(output: Uint8ClampedArray): void {
    this.#compositeAlpha(this.bounds, output, false);
  }

  #compositeAlpha(rect: Rect, output: Uint8ClampedArray, includeProposal: boolean): void {
    output.fill(0, 0, rect.width * rect.height * 4);
    const area = intersectRect(rect, this.bounds);
    if (area === null) return;
    const stack = this.compositeStack(includeProposal);
    if (this.#busy) {
      forEachTile(area, (column, row, left, top, right, bottom) => {
        composeAlphaTile(stack, tileKey(column, row), SCRATCH_TILE);
        copyFromTile(SCRATCH_TILE, column, row, left, top, right, bottom, rect, output);
      });
      return;
    }
    this.#useCache(stack, "alpha");
    forEachTile(area, (column, row, left, top, right, bottom) => {
      const key = tileKey(column, row);
      const composed = this.#composed(stack, key, column, row, null);
      if (composed !== null) {
        copyFromTile(composed, column, row, left, top, right, bottom, rect, output);
      }
    });
  }

  /**
   * Composites of whole tiles, kept from one call to the next. Committed tiles never change, so a
   * tile's composite is still right for as long as the same tiles go into it. The bucket, the wand,
   * and the eyedropper read the whole painting, and then only pay for what has changed since.
   */
  readonly #cache = new Map<number, { sources: (Tile | undefined)[]; pixels: Tile }>();
  /** Everything else a composite depends on. Any change to it empties the cache. */
  #cacheSettings: readonly (string | number)[] = [];

  #useCache(stack: readonly CompositeNode[], paper: Paper | "alpha"): void {
    const settings: (string | number)[] = [this.width, this.height];
    if (paper === "alpha" || paper === null) settings.push(String(paper));
    else settings.push(paper[0], paper[1], paper[2]);
    describeStack(stack, settings);
    const before = this.#cacheSettings;
    if (
      before.length === settings.length &&
      before.every((value, index) => value === settings[index])
    ) {
      return;
    }
    this.#cache.clear();
    this.#cacheSettings = settings;
  }

  /** One tile of the painting, composited now or kept from before. Null where nothing is painted. */
  #composed(
    stack: readonly CompositeNode[],
    key: number,
    column: number,
    row: number,
    paper: Rgb | null,
  ): Tile | null {
    const sources: (Tile | undefined)[] = [];
    if (!gatherSources(stack, key, sources)) return null;
    const kept = this.#cache.get(key);
    if (
      kept !== undefined &&
      kept.sources.length === sources.length &&
      kept.sources.every((tile, index) => tile === sources[index])
    ) {
      // Used again, so it goes to the back of the line for being dropped.
      this.#cache.delete(key);
      this.#cache.set(key, kept);
      return kept.pixels;
    }
    const pixels = kept?.pixels ?? createTile();
    if (paper === null) composeAlphaTile(stack, key, pixels);
    else {
      const whole = {
        x: column * TILE_SIZE,
        y: row * TILE_SIZE,
        width: TILE_SIZE,
        height: TILE_SIZE,
      };
      fillPaper(pixels, TILE_BYTES, paper);
      composeOver(stack, intersectRect(whole, this.bounds) as Rect, whole, pixels);
    }
    this.#cache.delete(key);
    this.#cache.set(key, { sources, pixels });
    if (this.#cache.size > COMPOSITE_CACHE_TILES) {
      for (const oldest of this.#cache.keys()) {
        this.#cache.delete(oldest);
        break;
      }
    }
    return pixels;
  }

  /**
   * The painting on opaque paper. A transparent painting has none, so it is shown on white, which
   * is what a model or the eyedropper needs from it. `paper` overrides the painting's own.
   */
  composite(
    rect: Rect,
    output: Uint8ClampedArray,
    includeProposal = true,
    paper: Paper = this.paper,
  ): void {
    const count = rect.width * rect.height * 4;
    if (paper === null) {
      this.#compositeAlpha(rect, output, includeProposal);
      for (let at = 0; at < count; at += 4) {
        const alpha = (output[at + 3] as number) / 255;
        output[at] = (output[at] as number) * alpha + 255 * (1 - alpha);
        output[at + 1] = (output[at + 1] as number) * alpha + 255 * (1 - alpha);
        output[at + 2] = (output[at + 2] as number) * alpha + 255 * (1 - alpha);
        output[at + 3] = 255;
      }
      return;
    }
    fillPaper(output, count, paper);
    const area = intersectRect(rect, this.bounds);
    if (area === null) return;
    const stack = this.compositeStack(includeProposal);
    // A stroke or a transform is rewriting tiles where they stand, so nothing can be kept of them.
    if (this.#busy) {
      composeOver(stack, area, rect, output);
      return;
    }
    this.#useCache(stack, paper);
    forEachTile(area, (column, row, left, top, right, bottom) => {
      const composed = this.#composed(stack, tileKey(column, row), column, row, paper);
      if (composed !== null) {
        copyFromTile(composed, column, row, left, top, right, bottom, rect, output);
      }
    });
  }
}

/** How many composited tiles are kept: a 4096 by 4096 painting's worth, at 64 megabytes. */
const COMPOSITE_CACHE_TILES = 256;
const SCRATCH_TILE = createTile();

function fillPaper(output: Uint8ClampedArray, count: number, paper: Rgb): void {
  output.fill(255, 0, count);
  if (paper === WHITE_PAPER) return;
  for (let at = 0; at < count; at += 4) {
    output[at] = paper[0];
    output[at + 1] = paper[1];
    output[at + 2] = paper[2];
  }
}

/** Copies part of a composited tile to where it belongs in an image of `rect`. */
function copyFromTile(
  tile: Tile,
  column: number,
  row: number,
  left: number,
  top: number,
  right: number,
  bottom: number,
  rect: Rect,
  output: Uint8ClampedArray,
): void {
  const originX = column * TILE_SIZE;
  const originY = row * TILE_SIZE;
  for (let y = top; y < bottom; y += 1) {
    const from = ((y - originY) * TILE_SIZE + (left - originX)) * 4;
    output.set(
      tile.subarray(from, from + (right - left) * 4),
      ((y - rect.y) * rect.width + (left - rect.x)) * 4,
    );
  }
}

/** Everything about a stack that is not its tiles, written out flat so two can be compared. */
function describeStack(stack: readonly CompositeNode[], out: (string | number)[]): void {
  for (const node of stack) {
    if (node.kind === "group") {
      out.push("group", node.opacity, node.blend);
      describeStack(node.children, out);
      out.push("end");
      continue;
    }
    out.push(
      node.opacity,
      node.blend,
      node.mask === null ? -1 : node.mask.fill,
      node.clip === null ? -1 : node.clip.opacity,
      node.clip === null || node.clip.mask === null ? -1 : node.clip.mask.fill,
    );
  }
}

/** The tiles that go into one tile of a composite, in order. False if there are none at all. */
function gatherSources(
  stack: readonly CompositeNode[],
  key: number,
  out: (Tile | undefined)[],
): boolean {
  let any = false;
  for (const node of stack) {
    if (node.kind === "group") {
      if (gatherSources(node.children, key, out)) any = true;
      continue;
    }
    const tile = node.tiles.get(key);
    if (tile !== undefined) any = true;
    out.push(
      tile,
      node.mask?.tiles.get(key),
      node.clip?.tiles.get(key),
      node.clip?.mask?.tiles.get(key),
    );
  }
  return any;
}

/** One tile of the painting with no paper behind it, as straight-alpha RGBA. */
function composeAlphaTile(stack: readonly CompositeNode[], key: number, output: Tile): void {
  const sums = sumsAtDepth(0);
  sums.fill(0);
  renderTile(stack, key, sums, 1);
  for (let at = 0; at < TILE_SUMS; at += 4) {
    const alpha = sums[at + 3] as number;
    if (alpha <= 0) {
      output[at] = 0;
      output[at + 1] = 0;
      output[at + 2] = 0;
      output[at + 3] = 0;
      continue;
    }
    output[at] = ((sums[at] as number) / alpha) * 255;
    output[at + 1] = ((sums[at + 1] as number) / alpha) * 255;
    output[at + 2] = ((sums[at + 2] as number) / alpha) * 255;
    output[at + 3] = alpha * 255;
  }
}

const PAINT = 0;
const ERASE = 1;
const RECOLOR = 2;

/**
 * Puts a run of a stroke's coverage onto a layer, for the usual case of plain paint with no selection.
 * It is the same arithmetic as `blendRun`, which defines it, with the decisions made once outside.
 */
function paintRun(
  target: Tile,
  under: Tile | null,
  mask: Uint16Array,
  start: number,
  count: number,
  red: number,
  green: number,
  blue: number,
  opacity: number,
): void {
  const end = start + count;
  if (under === null) {
    for (let pixel = start; pixel < end; pixel += 1) {
      const stored = mask[pixel] as number;
      if (stored === 0) continue;
      const alpha = (stored * opacity * 255) / 255;
      const byte = pixel * 4;
      target[byte] = red * alpha;
      target[byte + 1] = green * alpha;
      target[byte + 2] = blue * alpha;
      target[byte + 3] = 255 * alpha;
    }
    return;
  }
  for (let pixel = start; pixel < end; pixel += 1) {
    const stored = mask[pixel] as number;
    if (stored === 0) continue;
    const alpha = (stored * opacity * 255) / 255;
    const keep = 1 - alpha;
    const byte = pixel * 4;
    target[byte] = red * alpha + (under[byte] as number) * keep;
    target[byte + 1] = green * alpha + (under[byte + 1] as number) * keep;
    target[byte + 2] = blue * alpha + (under[byte + 2] as number) * keep;
    target[byte + 3] = 255 * alpha + (under[byte + 3] as number) * keep;
  }
}

/** Puts a run of a stroke's coverage onto a layer, from the tile as it was before the stroke. */
function blendRun(
  target: Tile,
  under: Tile | null,
  mask: Uint16Array,
  start: number,
  count: number,
  red: number,
  green: number,
  blue: number,
  opacity: number,
  how: number,
  coverageMap: Uint16Array | null,
  selected: Uint8Array | null,
  selectedStart: number,
): void {
  const end = start + count;
  const toSelected = selectedStart - start;
  for (let pixel = start; pixel < end; pixel += 1) {
    const stored = mask[pixel] as number;
    if (stored === 0) continue;
    const coverage =
      coverageMap === null ? stored : (coverageMap[stored >> COVERAGE_MAP_SHIFT] as number);
    const clip = selected === null ? 255 : (selected[pixel + toSelected] as number);
    if (clip === 0) continue;
    const alpha = (coverage * opacity * clip) / 255;
    const keep = 1 - alpha;
    const byte = pixel * 4;
    const baseRed = under === null ? 0 : (under[byte] as number);
    const baseGreen = under === null ? 0 : (under[byte + 1] as number);
    const baseBlue = under === null ? 0 : (under[byte + 2] as number);
    const baseAlpha = under === null ? 0 : (under[byte + 3] as number);
    if (how === ERASE) {
      target[byte] = baseRed * keep;
      target[byte + 1] = baseGreen * keep;
      target[byte + 2] = baseBlue * keep;
      target[byte + 3] = baseAlpha * keep;
    } else if (how === RECOLOR) {
      // The color changes and the paint's own alpha stays. Colors here are premultiplied.
      if (baseAlpha === 0) continue;
      const amount = (alpha * baseAlpha) / 255;
      target[byte] = red * amount + baseRed * keep;
      target[byte + 1] = green * amount + baseGreen * keep;
      target[byte + 2] = blue * amount + baseBlue * keep;
    } else {
      target[byte] = red * alpha + baseRed * keep;
      target[byte + 1] = green * alpha + baseGreen * keep;
      target[byte + 2] = blue * alpha + baseBlue * keep;
      target[byte + 3] = 255 * alpha + baseAlpha * keep;
    }
  }
}

function flatten(group: Group): Layer[] {
  const out: Layer[] = [];
  for (const child of group.children) {
    if (isGroup(child)) out.push(...flatten(child));
    else out.push(child);
  }
  return out;
}

function ancestorsShown(node: LayerNode): boolean {
  for (let group: Group | null = node.parent; group !== null; group = group.parent) {
    if (!group.visible) return false;
  }
  return true;
}

function isShown(layer: Layer): boolean {
  return layer.visible && !layer.folderHidden && ancestorsShown(layer);
}

function isFrozen(layer: Layer): boolean {
  if (layer.locked) return true;
  for (let group: Group | null = layer.parent; group !== null; group = group.parent) {
    if (group.locked) return true;
  }
  return false;
}

function isSurfaceBlank(surface: Surface, tile: Tile): boolean {
  return surface.mask ? isMaskTileBlank(tile, surface.fill) : isTileEmpty(tile);
}

function compositeMask(layer: Layer): CompositeLayer["mask"] {
  if (layer.mask === null || !layer.mask.enabled) return null;
  return { tiles: layer.mask.tiles, fill: layer.mask.fill };
}

/** How many levels deep a group is. The painting's own root is level zero. */
function groupDepth(group: Group): number {
  let depth = 0;
  for (let parent = group.parent; parent !== null; parent = parent.parent) depth += 1;
  return depth;
}

/** How many levels of group a node adds, counting itself. A layer adds none. */
function nodeHeight(node: LayerNode): number {
  if (!isGroup(node)) return 0;
  return 1 + Math.max(0, ...node.children.map(nodeHeight));
}

function nodeBytes(node: LayerNode): number {
  if (isGroup(node)) return node.children.reduce((sum, child) => sum + nodeBytes(child), 0);
  return (node.tiles.size + (node.mask?.tiles.size ?? 0)) * TILE_BYTES;
}

/** Multiplies a raster's pixels by a mask, which is what copying what is on screen means. */
function applyMaskTo(pixels: Uint8ClampedArray, rect: Rect, mask: LayerMask): void {
  forEachTile(rect, (column, row, left, top, right, bottom) => {
    const tile = mask.tiles.get(tileKey(column, row));
    // Where nobody painted on a mask that shows everything, there is nothing to hide.
    if (tile === undefined && mask.fill === 255) return;
    for (let y = top; y < bottom; y += 1) {
      const to = ((y - rect.y) * rect.width + (left - rect.x)) * 4;
      if (tile === undefined) {
        pixels.fill(0, to, to + (right - left) * 4);
        continue;
      }
      let from = ((y - row * TILE_SIZE) * TILE_SIZE + (left - column * TILE_SIZE)) * 4;
      for (let at = to; at < to + (right - left) * 4; at += 4, from += 4) {
        const shown = tile[from] as number;
        if (shown === 255) continue;
        const value = shown / 255;
        pixels[at] = (pixels[at] as number) * value;
        pixels[at + 1] = (pixels[at + 1] as number) * value;
        pixels[at + 2] = (pixels[at + 2] as number) * value;
        pixels[at + 3] = (pixels[at + 3] as number) * value;
      }
    }
  });
}

// Rendering a tile's worth of a stack, for groups and for paintings with no paper.

const TILE_SUMS = TILE_SIZE * TILE_SIZE * 4;
/** One buffer per level of nesting, reused so a composite allocates nothing per tile. */
const SUMS: Float64Array[] = [];

function sumsAtDepth(depth: number): Float64Array {
  let sums = SUMS[depth];
  if (sums === undefined) {
    sums = new Float64Array(TILE_SUMS);
    SUMS[depth] = sums;
  }
  return sums;
}

/** Eight bits, as the GPU has at the same stage, so the two round the same way. */
function tileFromSums(sums: Float64Array): Tile | null {
  const tile = createTile();
  let occupied = false;
  for (let at = 0; at < TILE_SUMS; at += 4) {
    const alpha = sums[at + 3] as number;
    if (alpha <= 0) continue;
    occupied = true;
    tile[at] = (sums[at] as number) * 255;
    tile[at + 1] = (sums[at + 1] as number) * 255;
    tile[at + 2] = (sums[at + 2] as number) * 255;
    tile[at + 3] = alpha * 255;
  }
  return occupied ? tile : null;
}

/** Composites a stack into one tile of premultiplied values from 0 to 1. */
function renderTile(
  stack: readonly CompositeNode[],
  key: number,
  sums: Float64Array,
  depth: number,
): void {
  for (const node of stack) {
    if (node.kind === "group") {
      const inner = sumsAtDepth(depth);
      if (node.blend === PASS_THROUGH) {
        inner.set(sums);
        renderTile(node.children, key, inner, depth + 1);
        const keep = 1 - node.opacity;
        for (let at = 0; at < TILE_SUMS; at += 1) {
          sums[at] = (sums[at] as number) * keep + (inner[at] as number) * node.opacity;
        }
        continue;
      }
      inner.fill(0);
      renderTile(node.children, key, inner, depth + 1);
      const tile = tileFromSums(inner);
      if (tile !== null) {
        blendIntoSums(tile, null, null, node.opacity, node.blend, sums);
      }
      continue;
    }
    const tile = node.tiles.get(key);
    const clip = node.clip?.tiles.get(key);
    if (tile === undefined || (node.clip !== null && clip === undefined)) continue;
    const mask = maskTileFor(node.mask, key);
    if (mask === undefined) continue;
    let coverage: Float32Array | null = null;
    if (node.clip !== null && clip !== undefined) {
      const clipMask = maskTileFor(node.clip.mask, key);
      if (clipMask === undefined) continue;
      coverage = clipCoverage(clip, node.clip.opacity, clipMask);
    }
    blendIntoSums(tile, mask, coverage, node.opacity, node.blend, sums);
  }
}

/** The mask's tile here, null if it shows everything, and undefined if it hides everything. */
function maskTileFor(mask: CompositeLayer["mask"], key: number): Tile | null | undefined {
  if (mask === null) return null;
  const tile = mask.tiles.get(key);
  if (tile !== undefined) return tile;
  return mask.fill === 255 ? null : undefined;
}

const CLIP_COVERAGE = new Float32Array(TILE_SIZE * TILE_SIZE);

function clipCoverage(clip: Tile, opacity: number, mask: Tile | null): Float32Array {
  for (let index = 0; index < CLIP_COVERAGE.length; index += 1) {
    let value = (UNIT[clip[index * 4 + 3] as number] as number) * opacity;
    if (mask !== null) value *= UNIT[mask[index * 4] as number] as number;
    CLIP_COVERAGE[index] = value;
  }
  return CLIP_COVERAGE;
}

function blendIntoSums(
  tile: Tile,
  mask: Tile | null,
  coverage: Float32Array | null,
  opacity: number,
  blend: BlendMode,
  sums: Float64Array,
): void {
  if (blend === "normal") {
    for (let at = 0; at < TILE_SUMS; at += 4) {
      const tileAlpha = tile[at + 3] as number;
      if (tileAlpha === 0) continue;
      let alpha = (UNIT[tileAlpha] as number) * opacity;
      if (mask !== null) alpha *= UNIT[mask[at] as number] as number;
      if (coverage !== null) alpha *= coverage[at >> 2] as number;
      if (alpha === 0) continue;
      const keep = 1 - alpha;
      sums[at] = (sums[at] as number) * keep + ((tile[at] as number) / tileAlpha) * alpha;
      sums[at + 1] =
        (sums[at + 1] as number) * keep + ((tile[at + 1] as number) / tileAlpha) * alpha;
      sums[at + 2] =
        (sums[at + 2] as number) * keep + ((tile[at + 2] as number) / tileAlpha) * alpha;
      sums[at + 3] = alpha + (sums[at + 3] as number) * keep;
    }
    return;
  }
  // A row at a time, so the blend itself is one plain loop over the pixels that have something below.
  for (let rowStart = 0; rowStart < TILE_SUMS; rowStart += TILE_SIZE * 4) {
    const rowEnd = rowStart + TILE_SIZE * 4;
    let count = 0;
    for (let at = rowStart; at < rowEnd; at += 4) {
      const tileAlpha = tile[at + 3] as number;
      if (tileAlpha === 0) continue;
      let alpha = (UNIT[tileAlpha] as number) * opacity;
      if (mask !== null) alpha *= UNIT[mask[at] as number] as number;
      if (coverage !== null) alpha *= coverage[at >> 2] as number;
      if (alpha === 0) continue;
      const below = sums[at + 3] as number;
      const sr = (tile[at] as number) / tileAlpha;
      const sg = (tile[at + 1] as number) / tileAlpha;
      const sb = (tile[at + 2] as number) / tileAlpha;
      if (below > 0) {
        const to = count * 3;
        ROW_BACKDROP[to] = (sums[at] as number) / below;
        ROW_BACKDROP[to + 1] = (sums[at + 1] as number) / below;
        ROW_BACKDROP[to + 2] = (sums[at + 2] as number) / below;
        ROW_SOURCE[to] = sr;
        ROW_SOURCE[to + 1] = sg;
        ROW_SOURCE[to + 2] = sb;
        ROW_AMOUNT[count] = alpha;
        ROW_TARGET[count] = at;
        count += 1;
        continue;
      }
      // Nothing below means there is nothing to blend with, so the layer shows as it is.
      const keep = 1 - alpha;
      sums[at] = (sums[at] as number) * keep + sr * alpha;
      sums[at + 1] = (sums[at + 1] as number) * keep + sg * alpha;
      sums[at + 2] = (sums[at + 2] as number) * keep + sb * alpha;
      sums[at + 3] = alpha + below * keep;
    }
    if (count === 0) continue;
    blendColors(blend, ROW_BACKDROP, ROW_SOURCE, ROW_BLENDED, count);
    for (let index = 0; index < count; index += 1) {
      const at = ROW_TARGET[index] as number;
      const from = index * 3;
      const alpha = ROW_AMOUNT[index] as number;
      const keep = 1 - alpha;
      const below = sums[at + 3] as number;
      const bare = 1 - below;
      const mr = (ROW_BLENDED[from] as number) * below + (ROW_SOURCE[from] as number) * bare;
      const mg =
        (ROW_BLENDED[from + 1] as number) * below + (ROW_SOURCE[from + 1] as number) * bare;
      const mb =
        (ROW_BLENDED[from + 2] as number) * below + (ROW_SOURCE[from + 2] as number) * bare;
      sums[at] = (sums[at] as number) * keep + mr * alpha;
      sums[at + 1] = (sums[at + 1] as number) * keep + mg * alpha;
      sums[at + 2] = (sums[at + 2] as number) * keep + mb * alpha;
      sums[at + 3] = alpha + below * keep;
    }
  }
}

/** Draws a stack onto opaque paper, with the paper's own eight bits as it goes. */
function composeOver(
  stack: readonly CompositeNode[],
  area: Rect,
  outputRect: Rect,
  output: Uint8ClampedArray,
): void {
  for (const node of stack) {
    if (node.kind === "group") {
      composeGroupOver(node, area, outputRect, output);
    } else if (node.blend === "normal" && node.clip === null && node.mask === null) {
      blendTiles(node.tiles, node.opacity, area, outputRect, output);
    } else {
      blendSpecial(node, area, outputRect, output);
    }
  }
}

function composeGroupOver(
  group: CompositeGroup,
  area: Rect,
  outputRect: Rect,
  output: Uint8ClampedArray,
): void {
  if (group.blend === PASS_THROUGH) {
    const copy = output.slice();
    composeOver(group.children, area, outputRect, copy);
    const keep = 1 - group.opacity;
    for (let y = area.y; y < area.y + area.height; y += 1) {
      for (let x = area.x; x < area.x + area.width; x += 1) {
        const at = ((y - outputRect.y) * outputRect.width + (x - outputRect.x)) * 4;
        output[at] = (output[at] as number) * keep + (copy[at] as number) * group.opacity;
        output[at + 1] =
          (output[at + 1] as number) * keep + (copy[at + 1] as number) * group.opacity;
        output[at + 2] =
          (output[at + 2] as number) * keep + (copy[at + 2] as number) * group.opacity;
      }
    }
    return;
  }
  const tiles: TileMap = new Map();
  forEachTile(area, (column, row) => {
    const key = tileKey(column, row);
    const sums = sumsAtDepth(0);
    sums.fill(0);
    renderTile(group.children, key, sums, 1);
    const tile = tileFromSums(sums);
    if (tile !== null) tiles.set(key, tile);
  });
  if (group.blend === "normal") blendTiles(tiles, group.opacity, area, outputRect, output);
  else {
    blendSpecial(
      { kind: "layer", tiles, opacity: group.opacity, blend: group.blend, clip: null, mask: null },
      area,
      outputRect,
      output,
    );
  }
}

/** Rewrites a tile map where it stands. Tiles themselves are never changed. */
function replaceTiles(tiles: TileMap, next: TileMap): void {
  // A brush-sized edit never lands here, so copying a whole layer's list of tiles costs nothing.
  const entries = [...next];
  tiles.clear();
  for (const [key, tile] of entries) tiles.set(key, tile);
}

function validCanvas(width: number, height: number): boolean {
  return Number.isInteger(width) && Number.isInteger(height) && width >= 1 && height >= 1;
}

/** The smallest rectangle holding what would be lifted: selected, and actually painted. */
function contentBounds(tiles: TileMap, selection: Selection | null, document: Rect): Rect | null {
  return boundsOf(tiles, 3, 0, selection, document);
}

/**
 * The smallest rectangle holding every selected pixel whose `channel` is not `empty`. A row is only
 * searched in from each side as far as the best edge found so far, and through the middle only
 * when it would move the top or bottom, so a layer full of paint is hardly read at all.
 */
function boundsOf(
  tiles: TileMap,
  channel: number,
  empty: number,
  selection: Selection | null,
  document: Rect,
): Rect | null {
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  const chosen = selection?.mask ?? null;
  const chosenWidth = selection?.bounds.width ?? 0;
  forEachTile(selection?.bounds ?? document, (column, row, x0, y0, x1, y1) => {
    const tile = tiles.get(tileKey(column, row));
    if (tile === undefined) return;
    const originX = column * TILE_SIZE;
    const originY = row * TILE_SIZE;
    for (let y = y0; y < y1; y += 1) {
      // Add a column to these for its place in the tile and in the selection.
      const paint = ((y - originY) * TILE_SIZE - originX) * 4 + channel;
      const pick =
        selection === null ? 0 : (y - selection.bounds.y) * chosenWidth - selection.bounds.x;
      let found = y >= top && y <= bottom;
      const leftStop = Math.min(x1, left);
      for (let x = x0; x < leftStop; x += 1) {
        if (tile[paint + x * 4] === empty) continue;
        if (chosen !== null && chosen[pick + x] === 0) continue;
        left = x;
        if (x > right) right = x;
        found = true;
        break;
      }
      const rightStop = Math.max(x0 - 1, right);
      for (let x = x1 - 1; x > rightStop; x -= 1) {
        if (tile[paint + x * 4] === empty) continue;
        if (chosen !== null && chosen[pick + x] === 0) continue;
        right = x;
        if (x < left) left = x;
        found = true;
        break;
      }
      if (!found) {
        // Nothing past either edge, so the row only counts if something is between them.
        const stop = Math.min(x1 - 1, right);
        for (let x = Math.max(x0, left); x <= stop; x += 1) {
          if (tile[paint + x * 4] === empty) continue;
          if (chosen !== null && chosen[pick + x] === 0) continue;
          found = true;
          break;
        }
      }
      if (!found) continue;
      if (y < top) top = y;
      if (y > bottom) bottom = y;
    }
  });
  if (right < left) return null;
  return { x: left, y: top, width: right - left + 1, height: bottom - top + 1 };
}

function copyTiles(tiles: TileMap, rect: Rect, output: Uint8ClampedArray): void {
  forEachTile(rect, (column, row, left, top, right, bottom) => {
    const tile = tiles.get(tileKey(column, row));
    if (tile === undefined) return;
    for (let y = top; y < bottom; y += 1) {
      const from = ((y - row * TILE_SIZE) * TILE_SIZE + (left - column * TILE_SIZE)) * 4;
      const to = ((y - rect.y) * rect.width + (left - rect.x)) * 4;
      output.set(tile.subarray(from, from + (right - left) * 4), to);
    }
  });
}

/** A byte as a fraction, worked out once. Dividing is the slowest thing a composite does. */
const UNIT = Float64Array.from({ length: 256 }, (_, value) => value / 255);

/** How much of what is below shows through each alpha of a layer, at the layer's opacity. */
const KEEP = new Float64Array(256);

/** One row of one tile, between the steps of a blend: colors from 0 to 1, three to a pixel. */
const ROW_BACKDROP = new Float64Array(TILE_SIZE * 3);
const ROW_SOURCE = new Float64Array(TILE_SIZE * 3);
const ROW_BLENDED = new Float64Array(TILE_SIZE * 3);
const ROW_AMOUNT = new Float64Array(TILE_SIZE);
/** Where in the output each pixel of the row goes, since the ones with nothing to add are left out. */
const ROW_TARGET = new Int32Array(TILE_SIZE);
const ROW_REPEAT = new Uint16Array(TILE_SIZE);

/** The full formula, for a blend mode or a clip. The paper makes what is below always opaque. */
function blendSpecial(
  { tiles, opacity, blend, clip, mask: layerMask }: CompositeLayer,
  area: Rect,
  outputRect: Rect,
  output: Uint8ClampedArray,
): void {
  if (opacity <= 0) return;
  const backdrop = output.byteOffset % 4 === 0 ? wordsOf(output) : null;
  const areaRight = area.x + area.width;
  const areaBottom = area.y + area.height;
  const lastColumn = Math.floor((areaRight - 1) / TILE_SIZE);
  const lastRow = Math.floor((areaBottom - 1) / TILE_SIZE);
  const clipOpacity = clip === null ? 1 : clip.opacity;
  for (let row = Math.floor(area.y / TILE_SIZE); row <= lastRow; row += 1) {
    const originY = row * TILE_SIZE;
    const top = Math.max(area.y, originY);
    const bottom = Math.min(areaBottom, originY + TILE_SIZE);
    for (let column = Math.floor(area.x / TILE_SIZE); column <= lastColumn; column += 1) {
      const key = tileKey(column, row);
      const tile = tiles.get(key);
      if (tile === undefined) continue;
      const mask = clip === null ? null : clip.tiles.get(key);
      if (mask === undefined) continue;
      const shape = maskTileFor(layerMask, key);
      if (shape === undefined) continue;
      const clipShape = clip === null ? null : maskTileFor(clip.mask, key);
      if (clipShape === undefined) continue;
      // A mask or clip could vary within a pair of flat colors.
      const pixels =
        shape === null && mask === null && tile.byteOffset % 4 === 0 ? wordsOf(tile) : null;
      const originX = column * TILE_SIZE;
      const left = Math.max(area.x, originX);
      const right = Math.min(areaRight, originX + TILE_SIZE);
      for (let y = top; y < bottom; y += 1) {
        let source = ((y - originY) * TILE_SIZE + (left - originX)) * 4;
        let target = ((y - outputRect.y) * outputRect.width + (left - outputRect.x)) * 4;
        // Gather the pixels that have anything to add, so each later step is one plain loop.
        let count = 0;
        for (let x = left; x < right; x += 1, source += 4, target += 4) {
          const alpha = tile[source + 3] as number;
          if (alpha === 0) continue;
          let amount = (UNIT[alpha] as number) * opacity;
          if (shape !== null) amount *= UNIT[shape[source] as number] as number;
          if (mask !== null) {
            amount *= (UNIT[mask[source + 3] as number] as number) * clipOpacity;
            if (clipShape !== null) amount *= UNIT[clipShape[source] as number] as number;
          }
          if (amount === 0) continue;
          const at = count * 3;
          ROW_BACKDROP[at] = UNIT[output[target] as number] as number;
          ROW_BACKDROP[at + 1] = UNIT[output[target + 1] as number] as number;
          ROW_BACKDROP[at + 2] = UNIT[output[target + 2] as number] as number;
          ROW_SOURCE[at] = (tile[source] as number) / alpha;
          ROW_SOURCE[at + 1] = (tile[source + 1] as number) / alpha;
          ROW_SOURCE[at + 2] = (tile[source + 2] as number) / alpha;
          ROW_AMOUNT[count] = amount;
          ROW_TARGET[count] = target;
          // Send each stretch of the same two colors through the blend just once. Probe every
          // eight pixels to keep the cost low on photographs and textured paint.
          let repeat = 0;
          if ((x & 7) === 0 && pixels !== null && backdrop !== null) {
            const above = pixels[source >> 2];
            const below = backdrop[target >> 2];
            while (
              x + 1 < right &&
              pixels[(source >> 2) + 1] === above &&
              backdrop[(target >> 2) + 1] === below
            ) {
              repeat += 1;
              x += 1;
              source += 4;
              target += 4;
            }
          }
          ROW_REPEAT[count] = repeat;
          count += 1;
        }
        if (count === 0) continue;
        blendColors(blend, ROW_BACKDROP, ROW_SOURCE, ROW_BLENDED, count);
        for (let index = 0; index < count; index += 1) {
          const amount = ROW_AMOUNT[index] as number;
          const keep = 1 - amount;
          const at = index * 3;
          const to = ROW_TARGET[index] as number;
          output[to] =
            255 * ((ROW_BACKDROP[at] as number) * keep + (ROW_BLENDED[at] as number) * amount);
          output[to + 1] =
            255 *
            ((ROW_BACKDROP[at + 1] as number) * keep + (ROW_BLENDED[at + 1] as number) * amount);
          output[to + 2] =
            255 *
            ((ROW_BACKDROP[at + 2] as number) * keep + (ROW_BLENDED[at + 2] as number) * amount);
          const repeat = ROW_REPEAT[index] as number;
          if (repeat !== 0 && backdrop !== null) {
            const first = to >> 2;
            backdrop.fill(backdrop[first] as number, first + 1, first + 1 + repeat);
          }
        }
      }
    }
  }
}

/**
 * Full layer opacity on opaque paper. A channel is a whole source byte plus the backdrop
 * times (255 - alpha) / 255. Since 255 is odd there are no half ties, so we can round the
 * backdrop first. For products up to 255², round(n / 255) is (t + (t >> 8)) >> 8, t = n + 128.
 * Red and blue each have 16 bits to themselves, enough to do both products in one multiply.
 */
function overPaper(above: number, below: number, alpha: number): number {
  const keep = 255 - alpha;
  const rb = Math.imul(below & 0x00ff00ff, keep) + 0x00800080;
  const g = ((below >>> 8) & 255) * keep + 128;
  const redBlue = (above & 0x00ff00ff) + (((rb + ((rb >>> 8) & 0x00ff00ff)) >>> 8) & 0x00ff00ff);
  const green = (above & 0xff00) + ((g + (g >>> 8)) & 0xff00);
  // Premultiplied colors always fit. Clamp even if a file supplied a channel above its alpha.
  if ((redBlue & 0x01000100) !== 0 || green > 0xff00) {
    return (
      ALPHA |
      Math.min(255, redBlue & 0xffff) |
      Math.min(0xff00, green) |
      (Math.min(255, redBlue >>> 16) << 16)
    );
  }
  return ALPHA | redBlue | green;
}

function blendTiles(
  tiles: TileMap,
  opacity: number,
  area: Rect,
  outputRect: Rect,
  output: Uint8ClampedArray,
): void {
  if (opacity <= 0) return;
  for (let alpha = 0; alpha < 256; alpha += 1) KEEP[alpha] = 1 - (alpha / 255) * opacity;
  const backdrop =
    opacity === 1 && ALPHA_SHIFT === 24 && output.byteOffset % 4 === 0 ? wordsOf(output) : null;
  const areaRight = area.x + area.width;
  const areaBottom = area.y + area.height;
  const lastColumn = Math.floor((areaRight - 1) / TILE_SIZE);
  const lastRow = Math.floor((areaBottom - 1) / TILE_SIZE);
  for (let row = Math.floor(area.y / TILE_SIZE); row <= lastRow; row += 1) {
    const originY = row * TILE_SIZE;
    const top = Math.max(area.y, originY);
    const bottom = Math.min(areaBottom, originY + TILE_SIZE);
    for (let column = Math.floor(area.x / TILE_SIZE); column <= lastColumn; column += 1) {
      const tile = tiles.get(tileKey(column, row));
      if (tile === undefined) continue;
      const pixels = backdrop !== null && tile.byteOffset % 4 === 0 ? wordsOf(tile) : null;
      const originX = column * TILE_SIZE;
      const left = Math.max(area.x, originX);
      const count = Math.min(areaRight, originX + TILE_SIZE) - left;
      for (let y = top; y < bottom; y += 1) {
        let source = ((y - originY) * TILE_SIZE + (left - originX)) * 4;
        let target = ((y - outputRect.y) * outputRect.width + (left - outputRect.x)) * 4;
        const end = source + count * 4;
        if (pixels !== null && backdrop !== null) {
          for (; source < end; source += 4, target += 4) {
            const above = pixels[source >> 2] as number;
            const alpha = above >>> 24;
            if (alpha === 0) continue;
            if (alpha === 255) {
              backdrop[target >> 2] = above;
              continue;
            }
            backdrop[target >> 2] = overPaper(above, backdrop[target >> 2] as number, alpha);
          }
          continue;
        }
        for (; source < end; source += 4, target += 4) {
          const alpha = tile[source + 3] as number;
          if (alpha === 0) continue;
          const keep = KEEP[alpha] as number;
          output[target] = (tile[source] as number) * opacity + (output[target] as number) * keep;
          output[target + 1] =
            (tile[source + 1] as number) * opacity + (output[target + 1] as number) * keep;
          output[target + 2] =
            (tile[source + 2] as number) * opacity + (output[target + 2] as number) * keep;
        }
      }
    }
  }
}
