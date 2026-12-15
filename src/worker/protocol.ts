import type { CaptureResult } from "../assist/controller";
import type { GuideStroke } from "../assist/guides";
import type { CropMapping } from "../assist/regions";
import type { Adjustment } from "../engine/adjust";
import type { BlendMode } from "../engine/blend";
import type { Sample, StrokeSettings } from "../engine/brush";
import type { Rect } from "../engine/geometry";
import type { JournalEntry } from "../engine/journal";
import type { CollapseResult, HistoryInfo, LastStroke } from "./history";
import type { PaintingEntry } from "./storage";
import type {
  FillOptions,
  GroupBlend,
  GroupId,
  GroupInfo,
  LayerId,
  LayerInfo,
  Paper,
} from "../engine/painting";
import type { SelectionMode } from "../engine/selection";
import type { Affine } from "../engine/transform";
import type { View } from "../input/view";

/** What is on screen could not be saved, so nothing may replace it without asking. */
export const UNSAVED = "Unsaved";

/** Parts that load only when used are gone from the site after an update, and offline. */
export const PART_MISSING = "PartMissing";
export const PART_MISSING_MESSAGE =
  "Part of Blossom could not load. You may be offline, or Blossom was updated since you opened it. Save a Blossom file, then reload.";

export interface DocumentState {
  /** Changes when a different painting comes up, not when this one is edited. */
  readonly documentId: number;
  /** Which painting in the Sketchbook this is. */
  readonly paintingId: string;
  readonly paintingName: string;
  readonly width: number;
  readonly height: number;
  readonly empty: boolean;
  /** Whether the browser's copy has every edit so far. */
  readonly saved: boolean;
  readonly layers: readonly LayerInfo[];
  readonly groups: readonly GroupInfo[];
  /** The top level of the layer list, bottom to top, as layer and group ids. */
  readonly root: readonly number[];
  readonly activeLayerId: LayerId;
  /** Whether strokes land on the active layer's mask rather than its paint. */
  readonly editingMask: boolean;
  readonly paper: Paper;
  readonly historyEnabled: boolean;
  readonly historyPaused: boolean;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
}

export type LayerFieldChange =
  | { readonly field: "name"; readonly value: string }
  | { readonly field: "visible"; readonly value: boolean }
  | { readonly field: "opacity"; readonly value: number }
  | { readonly field: "blend"; readonly value: BlendMode }
  | { readonly field: "clipped"; readonly value: boolean }
  | { readonly field: "locked"; readonly value: boolean }
  | { readonly field: "alphaLocked"; readonly value: boolean };

export type GroupFieldChange =
  | { readonly field: "name"; readonly value: string }
  | { readonly field: "visible"; readonly value: boolean }
  | { readonly field: "opacity"; readonly value: number }
  | { readonly field: "blend"; readonly value: GroupBlend }
  | { readonly field: "locked"; readonly value: boolean };

/** Messages that need no answer. They run strictly in the order sent. */
export type Command =
  | {
      readonly type: "init";
      readonly canvas: OffscreenCanvas;
      readonly width: number;
      readonly height: number;
      readonly undoBytes: number;
    }
  | {
      readonly type: "resize";
      readonly width: number;
      readonly height: number;
      readonly pixelRatio: number;
    }
  | { readonly type: "view"; readonly view: View }
  | { readonly type: "flush" }
  /** The artist chose to lose what could not be saved, so the next painting may replace it. */
  | { readonly type: "document.abandon"; readonly allowed: boolean }
  /** Shows a paper without choosing it yet. Undefined goes back to the painting's own. */
  | { readonly type: "paper.preview"; readonly paper: Paper | undefined }
  | { readonly type: "display"; readonly valueCheck: boolean; readonly dim: boolean }
  /** Shows an adjustment on one layer without changing it. `visible` is what is on screen. */
  | {
      readonly type: "adjust.preview";
      readonly id: LayerId;
      readonly adjustment: Adjustment;
      readonly visible: Rect;
    }
  | { readonly type: "adjust.clear" }
  | {
      readonly type: "document.new";
      readonly width: number;
      readonly height: number;
      readonly paper: Paper;
      readonly record: boolean;
    }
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
    }
  | { readonly type: "stroke.begin"; readonly settings: StrokeSettings }
  | { readonly type: "stroke.samples"; readonly samples: readonly Sample[] }
  | { readonly type: "stroke.end" }
  | { readonly type: "stroke.cancel" }
  | { readonly type: "undo" }
  | { readonly type: "redo" }
  | {
      readonly type: "selection.set";
      /** A closed shape, as flat x, y pairs in document pixels. */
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
      /** Reads what shows rather than only the active layer. */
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
  | { readonly type: "transform.update"; readonly matrix: Affine }
  | { readonly type: "transform.commit"; readonly matrix: Affine }
  | { readonly type: "transform.cancel" }
  | { readonly type: "layer.add" }
  | { readonly type: "layer.remove"; readonly id: LayerId }
  | { readonly type: "layer.duplicate"; readonly id: LayerId }
  | { readonly type: "layer.merge"; readonly id: LayerId }
  | { readonly type: "layer.select"; readonly id: LayerId; readonly mask?: boolean }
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
      readonly change: GroupFieldChange;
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
  | {
      readonly type: "layers.field";
      readonly ids: readonly LayerId[];
      readonly change: LayerFieldChange;
    }
  | { readonly type: "layers.remove"; readonly ids: readonly LayerId[] }
  | { readonly type: "layers.merge"; readonly ids: readonly LayerId[] }
  | { readonly type: "layers.clean" }
  | { readonly type: "layers.duplicate"; readonly ids: readonly LayerId[] }
  | ({ readonly type: "fill"; readonly x: number; readonly y: number } & FillOptions)
  | { readonly type: "journal.append"; readonly entries: readonly JournalEntry[] }
  | { readonly type: "layer.whiteToTransparent"; readonly id: LayerId }
  | {
      readonly type: "layer.field";
      readonly id: LayerId;
      readonly change: LayerFieldChange;
      readonly gesture: number | null;
    }
  | { readonly type: "proposal.strength"; readonly strength: number }
  | { readonly type: "proposal.dismiss"; readonly generation: number }
  | { readonly type: "proposal.accept"; readonly generation: number; readonly name?: string };

export interface Requests {
  "assist.capture": {
    readonly input: {
      readonly generation: number;
      readonly previousMarks: Rect | null;
      /** The part of the painting on screen. */
      readonly visible: Rect;
      /** The request could land anywhere, so a crop around recent marks would cut it off. */
      readonly wide: boolean;
      readonly guides: readonly GuideStroke[];
    };
    readonly output: CaptureResult;
  };
  "assist.present": {
    readonly input: {
      readonly generation: number;
      readonly image: ArrayBuffer;
      readonly mapping: CropMapping;
      readonly strength: number;
      readonly changesOnly: boolean;
    };
    readonly output: boolean;
  };
  "color.sample": {
    readonly input: { readonly x: number; readonly y: number };
    /** Red, green, and blue, as the painting shows there, or null off the painting. */
    readonly output: readonly [number, number, number] | null;
  };
  /** Answers whether there was anything to copy. Cutting also removes it. */
  "clipboard.copy": { readonly input: { readonly cut: boolean }; readonly output: boolean };
  /** Answers whether there was anything to paste. */
  "clipboard.paste": { readonly input: Record<string, never>; readonly output: boolean };
  /** Lifts the selection or layer, and answers with its frame, or null if nothing is there. */
  "transform.begin": { readonly input: Record<string, never>; readonly output: Rect | null };
  "file.export": {
    readonly input: {
      readonly background?: Paper;
      readonly scale?: number;
      readonly maxSide?: number;
    };
    readonly output: ArrayBuffer;
  };
  "debug.replay": {
    readonly input: Record<string, never>;
    readonly output: {
      readonly match: boolean;
      readonly differing: number;
      readonly edits: number;
    };
  };
  "history.info": { readonly input: Record<string, never>; readonly output: HistoryInfo | null };
  "history.lastStroke": {
    readonly input: Record<string, never>;
    readonly output: LastStroke | null;
  };
  "history.flush": { readonly input: Record<string, never>; readonly output: void };
  "history.applyCollapse": {
    readonly input: CollapseResult;
    readonly output: void;
  };
  "history.setEnabled": { readonly input: { readonly enabled: boolean }; readonly output: void };
  "history.setPaused": { readonly input: { readonly paused: boolean }; readonly output: void };
  "journal.get": {
    readonly input: Record<string, never>;
    readonly output: readonly JournalEntry[];
  };
  "layers.at": {
    readonly input: { readonly x: number; readonly y: number };
    readonly output: readonly LayerId[];
  };
  "library.list": {
    readonly input: Record<string, never>;
    readonly output: readonly PaintingEntry[];
  };
  "library.open": { readonly input: { readonly id: string }; readonly output: void };
  "library.rename": {
    readonly input: { readonly id: string; readonly name: string };
    readonly output: void;
  };
  "library.duplicate": { readonly input: { readonly id: string }; readonly output: void };
  "library.remove": { readonly input: { readonly id: string }; readonly output: void };
  "library.download": { readonly input: { readonly id: string }; readonly output: ArrayBuffer };
  /** Saves, and says whether the painting on screen is safe to leave. */
  "document.settle": { readonly input: Record<string, never>; readonly output: boolean };
  /** One damaged painting never costs the others, so what had to be left out is named. */
  "library.backup": {
    /** Brushes live outside the paintings, so they are handed over to go along. */
    readonly input: {
      readonly brushes: readonly { readonly name: string; readonly text: string }[];
    };
    readonly output: { readonly bytes: ArrayBuffer; readonly skipped: readonly string[] };
  };
  "library.restore": {
    readonly input: { readonly backup: ArrayBuffer };
    readonly output: {
      readonly restored: number;
      readonly skipped: readonly string[];
      /** Brush files, still to be read and held to their limits. */
      readonly brushes: readonly string[];
    };
  };
  "file.startFromImage": {
    readonly input: { readonly image: ArrayBuffer; readonly name: string };
    readonly output: void;
  };
  "file.import": {
    readonly input: { readonly image: ArrayBuffer; readonly name: string };
    readonly output: void;
  };
  "file.exportPsd": { readonly input: Record<string, never>; readonly output: ArrayBuffer };
  /** Answers with what did not come across exactly. */
  "file.openPsd": {
    readonly input: { readonly project: ArrayBuffer; readonly name: string };
    readonly output: readonly string[];
  };
  "file.save": {
    readonly input: { readonly history: boolean };
    readonly output: ArrayBuffer;
  };
  "file.open": {
    readonly input: { readonly project: ArrayBuffer; readonly name: string };
    readonly output: void;
  };
  /** How many pixels of each lightness the layer has, under the selection if any. */
  "adjust.histogram": {
    readonly input: { readonly id: LayerId };
    readonly output: readonly number[];
  };
  /** Compares the preview on the GPU with what applying it on the CPU would make. */
  "debug.adjustParity": {
    readonly input: { readonly id: LayerId; readonly adjustment: Adjustment };
    readonly output: { readonly worst: number; readonly differing: number };
  };
  /** How many layers have paint that the proposed canvas would not cover. */
  "canvas.cutOff": {
    readonly input: { readonly rect: Rect };
    readonly output: number;
  };
  "debug.flush": { readonly input: Record<string, never>; readonly output: void };
  "debug.selection": {
    readonly input: { readonly x: number; readonly y: number };
    readonly output: { readonly coverage: number; readonly bounds: Rect | null };
  };
  "debug.pixel": {
    readonly input: { readonly x: number; readonly y: number };
    readonly output: readonly number[];
  };
  "debug.screen": {
    readonly input: { readonly x: number; readonly y: number };
    readonly output: readonly number[];
  };
  "debug.parity": {
    readonly input: Record<string, never>;
    readonly output: { readonly worst: number; readonly differing: number };
  };
  "debug.bench": {
    readonly input: Record<string, never>;
    readonly output: {
      readonly renderer: string;
      readonly cpuCompositeMs: number;
      readonly gpuCompositeMs: number;
    };
  };
  "debug.hash": { readonly input: Record<string, never>; readonly output: string };
  "debug.loseContext": { readonly input: Record<string, never>; readonly output: void };
  "debug.restoreContext": { readonly input: Record<string, never>; readonly output: void };
  "debug.timing": {
    readonly input: { readonly reset?: boolean };
    readonly output: {
      readonly frames: number;
      readonly worstMs: number;
      readonly totalMs: number;
      readonly batches: number;
      readonly worstBatchMs: number;
      readonly batchMs: number;
    };
  };
}

export type RequestName = keyof Requests;

export type RequestMessage = {
  [Name in RequestName]: {
    readonly type: "request";
    readonly id: number;
    readonly name: Name;
    readonly input: Requests[Name]["input"];
  };
}[RequestName];

export type WorkerEvent =
  | { readonly type: "history.full" }
  | { readonly type: "state"; readonly state: DocumentState }
  | {
      readonly type: "unsupported";
      readonly reason: string;
      /** There are paintings here, and they can still leave as files. */
      readonly canBackUp?: boolean;
    }
  | { readonly type: "notice"; readonly message: string }
  /** Like a notice, but stays until it is closed. */
  | { readonly type: "alert"; readonly message: string }
  | { readonly type: "storage"; readonly ok: boolean }
  | {
      readonly type: "selection";
      readonly bounds: Rect | null;
      /** The outline as an SVG path, in document pixels. */
      readonly path: string;
    }
  | {
      readonly type: "thumbnail";
      readonly layerId: number;
      readonly width: number;
      readonly height: number;
      readonly pixels: Uint8ClampedArray<ArrayBuffer>;
    }
  | { readonly type: "reply"; readonly id: number; readonly result: unknown }
  | {
      readonly type: "failure";
      readonly id: number;
      readonly name: string;
      readonly message: string;
    };
