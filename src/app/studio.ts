import {
  ellipsePolygon,
  outlineContains,
  parseOutline,
  type OutlineEdges,
} from "../engine/selection";
import { AssistController, INITIAL_ASSIST, type AssistState } from "../assist/controller";
import { KEY_STORAGE } from "../assist/oauth";
import {
  AssistError,
  canReturnTransparency,
  generateImage,
  listImageModels,
  type ImageModel,
} from "../assist/openrouter";
import type { GuideStroke } from "../assist/guides";
import {
  MINIMUM_CROP,
  cropCursor,
  cropHandleAt,
  dragCrop,
  fitCropToRatio,
  ratioValue,
  type CropHandle,
  type CropRatio,
} from "../input/crop";
import { buildPrompt, type AssistModeId } from "../assist/prompt";
import type { BlossomColorPickerValue } from "@dayflow/blossom-color-picker-react";
import { strToU8, zipSync } from "fflate";

import {
  decodeBrushFile,
  encodeBrushFile,
  BRUSH_FILE_MAXIMUM_BYTES,
  cleanBrushName,
  sameProfile,
  type BrushProfile,
} from "../engine/brush-profile";
import type { Adjustment } from "../engine/adjust";
import type { BrushId, Rgb, Sample, StrokeSettings, Tool } from "../engine/brush";
import {
  newBrushId,
  readCollection,
  readPreferences,
  resolveBrush,
  SIZE_LIMIT,
  uniqueBrushName,
  type CustomBrush,
  type ResolvedBrush,
} from "./brushes";
import type { Rect } from "../engine/geometry";
import type { JournalEntry } from "../engine/journal";
import {
  MAXIMUM_GROUP_DEPTH,
  WHITE_PAPER,
  type GroupId,
  type GroupInfo,
  type LayerId,
  type LayerInfo,
  type Paper,
} from "../engine/painting";
import type { SelectionMode } from "../engine/selection";
import { isIdentity } from "../engine/transform";
import { MAXIMUM_DOCUMENT_SIDE, MAXIMUM_LAYERS } from "../engine/project-file";
import { PointerInput } from "../input/pointer";
import {
  boxFromFrame,
  boxMatrix,
  dragBox,
  handleAt,
  handleCursor,
  type Handle,
  type TransformBox,
} from "../input/transform-handles";
import {
  documentToScreen,
  fitView,
  screenToDocument,
  transformAbout,
  type Point,
  type View,
} from "../input/view";
import type { CollapseResult, HistoryInfo } from "../worker/history";
import {
  PART_MISSING,
  PART_MISSING_MESSAGE,
  UNSAVED,
  type Command,
  type DocumentState,
  type GroupFieldChange,
  type LayerFieldChange,
} from "../worker/protocol";
import type { PaintingEntry } from "../worker/storage";
import { PaintingClient } from "./client";
import { rgbToHex, rgbToPicker } from "./color";
import { Store } from "./store";

const DOCUMENT_SIDE = 2048;
const MODEL_STORAGE = "blossom.model";
const DEFAULT_MODEL = "openai/gpt-image-2.5-sunburst";
export const DESKTOP_QUERY = "(min-width: 1024px) and (min-height: 600px) and (pointer: fine)";
const ASSIST_STORAGE = "blossom.assist";
const WELCOME_STORAGE = "blossom.welcomed";
const WORKSPACE_STORAGE = "blossom.workspace";
const fileName = (name: string) => name.replace(/[\\/:*?"<>|]/g, "-").trim() || "Untitled";
const baseName = (file: string) => file.replace(/\.[^.]+$/, "").slice(0, 80) || "Untitled";
const counted = (count: number, one: string, many = `${one}s`) =>
  `${count} ${count === 1 ? one : many}`;

const PLACED_KEYS: Readonly<Record<string, string>> = {
  BracketLeft: "[",
  BracketRight: "]",
  Equal: "=",
  Minus: "-",
};

/**
 * The letter a key types, so shortcuts follow the layout. A layout without Latin letters uses where
 * the key is instead, which is what every other app does there.
 */
function shortcutKey({ key, code }: KeyboardEvent): string {
  if (key.length !== 1 || key.charCodeAt(0) < 0x250) return key.toLowerCase();
  return /^Key[A-Z]$/.test(code) ? code.slice(3).toLowerCase() : (PLACED_KEYS[code] ?? key);
}

/** Undo keeps old tiles, so a phone gets less of it than a desktop before the oldest steps go. */
function undoBudget(): number {
  const reported = (navigator as { readonly deviceMemory?: number }).deviceMemory;
  const gigabytes = reported ?? (window.matchMedia("(pointer: coarse)").matches ? 3 : 8);
  return Math.min(768, gigabytes * 96) * 1024 ** 2;
}

const NOTICE_MS = 2400;
const ZOOM_STEP = 1.25;
const WORKER_NOTICE_MS = 8000;
const MINIMUM_DOCUMENT_SIDE = 16;

/** How near a press must be to a handle, in screen pixels. A fingertip is the less exact. */
const HANDLE_RADIUS_PX = 14;
const HANDLE_RADIUS_TOUCH_PX = 24;
/** A press that travels less than this, in screen pixels, is a tap rather than a shape. */
const PHONE_QUERY = "(max-width: 720px), (max-height: 640px)";
const isPhoneLayout = (): boolean => window.matchMedia(PHONE_QUERY).matches;
const TAP_SLOP_PX = 4;
const NUDGE_LARGE_PX = 10;
/** Thick enough to read after a whole painting is shrunk to the size a model works at. */
const MARK_WIDTH_PX = 6;
const MARK_ERASE_PX = 10;
const RECENT_COLORS = 16;

type FilmMessage =
  | { readonly type: "film.frame"; readonly index: number; readonly png: ArrayBuffer }
  | { readonly type: "film.done" }
  | { readonly type: "failed"; readonly message: string };

type TimelapseMessage =
  | { readonly type: "progress"; readonly value: number }
  | { readonly type: "failed"; readonly message: string }
  | { readonly type: "collapsed"; readonly result: CollapseResult | null }
  | {
      readonly type: "done";
      readonly bytes: ArrayBuffer;
      readonly mime: string;
      readonly extension: string;
    };
const TRACE_IMAGES = 16;

const HAND_STORAGE = "blossom.hand";
const DEFAULT_PICKER: BlossomColorPickerValue = {
  hue: 210,
  saturation: 24,
  originalSaturation: 24,
  lightness: 16,
  alpha: 100,
  layer: "outer",
};

export type Panel = "file" | "tool" | "select" | "more" | "layers" | "settings" | null;
export type Hand = "right" | "left";
/** What a press on the canvas does. */
export type CanvasMode =
  | "paint"
  | "select"
  | "transform"
  | "crop"
  | "pick"
  | "mark"
  | "hand"
  | "fill";
export type SelectShape = "lasso" | "rectangle" | "ellipse" | "wand";

export type MenuTarget =
  | {
      readonly kind: "canvas";
      readonly x: number;
      readonly y: number;
      readonly sample: Point;
    }
  | { readonly kind: "layer"; readonly x: number; readonly y: number; readonly id: LayerId }
  | { readonly kind: "group"; readonly x: number; readonly y: number; readonly id: GroupId };

export type DialogKind =
  | "new"
  | "sketchbook"
  | "history"
  | "export"
  | "paper"
  | "timelapse"
  | "timelapseReady"
  | "shortcuts"
  | "about"
  | "recording"
  | "unsaved"
  | "rescued"
  | "brush"
  | "adjustHsl"
  | "adjustLevels"
  | "adjustBlur"
  | "canvasSize"
  | "canvasScale";

/** Where the size ring sits on the canvas, in screen pixels. */
export interface SizeRing {
  readonly x: number;
  readonly y: number;
  /** A drag on the canvas, rather than a slider moving somewhere else on screen. */
  readonly dragging: boolean;
}

export interface StudioState {
  readonly menu: MenuTarget | null;
  /** Every layer picked in the list. The active layer is always one of them. */
  readonly selectedLayers: readonly LayerId[];
  /** A group picked in the list, so the blend, opacity, and lock controls describe it. */
  readonly selectedGroup: GroupId | null;
  readonly recentColors: readonly string[];
  /** Alt is down over the painting, so the next press picks a color. */
  readonly altHeld: boolean;
  /** How far a timelapse export has got, from 0 to 1, while one runs. */
  readonly timelapseProgress: number | null;
  /** The second color, which X swaps with the one that paints. */
  readonly backgroundColor: string;
  readonly fillTolerance: number;
  readonly fillExpand: number;
  /** The shape a crop is held to while it is being dragged. */
  readonly cropRatio: CropRatio;
  readonly fillAllLayers: boolean;
  readonly dialog: DialogKind | null;
  readonly mode: CanvasMode;
  readonly selectShape: SelectShape;
  readonly selectMode: SelectionMode;
  readonly wandTolerance: number;
  /** Off selects the color wherever it appears, rather than only the connected area. */
  readonly wandContiguous: boolean;
  readonly wandAllLayers: boolean;
  /** How many pixels the edge buttons soften, grow, or shrink a selection by. */
  readonly selectEdge: number;
  readonly hasSelection: boolean;
  /** An SVG path in document pixels, redrawn only when the selection changes. */
  readonly selectionPath: string;
  /** How many marks are waiting to direct the next suggestion. */
  readonly markCount: number;
  readonly tool: Tool;
  readonly brush: BrushId;
  /** Kept apart, so erasing does not suddenly scatter because the last brush was a spray. */
  readonly eraserBrush: BrushId;
  /** The artist's own brushes, kept apart from any painting. */
  readonly customBrushes: readonly CustomBrush[];
  /** The brush open in the editor, once it is. */
  readonly brushEditor: BrushId | null;
  readonly sizeRing: SizeRing | null;
  readonly sizeArmed: boolean;
  readonly color: string;
  readonly pickerValue: BlossomColorPickerValue;
  readonly hand: Hand;
  /** The current tool's size, which the sliders show and change. */
  readonly size: number;
  readonly sizes: Readonly<Record<Tool, number>>;
  readonly opacity: Readonly<Record<Tool, number>>;
  readonly stabilization: number;
  readonly documentId: number;
  readonly paintingId: string;
  readonly paintingName: string;
  /** Shows the painting in values only, to judge light and dark. Never changes the painting. */
  readonly valueCheck: boolean;
  /** A dim surround and interface, for judging dark paintings. */
  readonly dimWorkspace: boolean;
  /** The finished video, to watch before keeping. */
  readonly timelapseResult: { readonly url: string; readonly name: string } | null;
  readonly colorDockOpen: boolean;
  /** A first visit has been and gone. */
  readonly welcomed: boolean;
  readonly width: number;
  readonly height: number;
  readonly empty: boolean;
  readonly saved: boolean;
  /** The browser is not keeping the painting, so only a saved file will. */
  readonly storageFailed: boolean;
  /** The browser has not promised to keep the paintings when it runs low on space. */
  readonly mayBeCleared: boolean;
  readonly layers: readonly LayerInfo[];
  readonly groups: readonly GroupInfo[];
  /** The top level of the layer list, bottom to top, as layer and group ids. */
  readonly root: readonly number[];
  readonly activeLayerId: LayerId;
  /** Whether strokes land on the active layer's mask rather than its paint. */
  readonly editingMask: boolean;
  /** What is under the layers. Null is transparent. */
  readonly paper: Paper;
  readonly historyEnabled: boolean;
  readonly historyPaused: boolean;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly assist: AssistState;
  readonly assistMode: AssistModeId;
  readonly instruction: string;
  readonly key: string | null;
  readonly model: string;
  readonly models: readonly ImageModel[];
  readonly modelsError: string | null;
  readonly panel: Panel;
  readonly notice: string | null;
  /** Something the artist must read, which stays until they close it. */
  readonly alert: string | null;
  /** Whether Assist has a place on screen. Blossom is a complete painting app without it. */
  readonly assistVisible: boolean;
  /** Bumped when the Sketchbook's contents change from outside it. */
  readonly libraryVersion: number;
  /** A file is being dragged over the app. */
  readonly dropping: boolean;
  readonly fatal: string | null;
  /** Painting is impossible, but the paintings already here can be saved. */
  readonly canBackUp: boolean;
  readonly painting: boolean;
}

const BRUSHES_STORAGE = "blossom.brushes";
const BRUSH_PREFERENCES_STORAGE = "blossom.brush-preferences";
const DEFAULT_BRUSH_PREFERENCES = {
  brush: "ink",
  eraserBrush: "ink",
  sizes: { paint: 24, erase: 24, smudge: 24 },
} as const;
const BRUSH_SAVE_DELAY_MS = 250;
const SIZE_RING_MS = 700;

function readStorage(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string | null): boolean {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
    return true;
  } catch {
    // Without storage the key lasts for this page, which still works.
    return false;
  }
}

function parseColor(color: string): Rgb {
  return [
    Number.parseInt(color.slice(1, 3), 16),
    Number.parseInt(color.slice(3, 5), 16),
    Number.parseInt(color.slice(5, 7), 16),
  ];
}

/** The empty part of a painting, in the words a model is told. */
function paperName(paper: Paper): string {
  if (paper === null || paper.every((channel) => channel === 255)) return "white paper";
  return `background color ${rgbToHex(...paper)}`;
}

function pathOf(points: readonly number[]): string {
  if (points.length < 4) return "";
  let path = `M${points[0]} ${points[1]}`;
  for (let index = 2; index + 1 < points.length; index += 2) {
    path += ` L${points[index]} ${points[index + 1]}`;
  }
  return `${path} Z`;
}

/** The application outside React. Components read its store and call its methods. */
export class Studio {
  readonly canvas: HTMLCanvasElement;
  readonly store: Store<StudioState>;
  readonly client: PaintingClient;
  readonly input: PointerInput;
  readonly #assist: AssistController;
  readonly #viewListeners = new Set<() => void>();
  #changesOnly = true;
  /** What the page is called while the painting has no name, for the tab and for search engines. */
  #pageTitle = document.title;
  #openedName = "";
  #captureEdit: Rect | null = null;
  /** Names the layer a suggestion becomes, after what was asked for. */
  #markColor: string | null = null;
  #marks: GuideStroke[] = [];
  #markPoints: number[] | null = null;
  #modeBeforeMark: CanvasMode = "paint";
  readonly #thumbnails = new Map<number, ImageData>();
  /** The other color, held while the brush is on the side it does not belong to. */
  #paintColor: string | null = null;
  #maskColor = "#000000";
  readonly #thumbnailListeners = new Set<() => void>();
  #view: View = { x: 0, y: 0, zoom: 1, rotation: 0 };
  #fitted = false;
  #screenWidth = 1;
  #screenHeight = 1;
  #gesture = 1;
  #noticeTimer: ReturnType<typeof setTimeout> | null = null;
  #modelsLoading = false;
  #persistenceAsked = false;
  /** What the artist was doing when a painting turned out not to be saved. */
  #pendingLeave: (() => Promise<void>) | null = null;
  #viewIsFitted = false;
  #shiftHeld = false;
  #lastStrokePoint: Sample | null = null;
  #straightFrom: Sample | null = null;
  /** Where the samples of the press in progress go. */
  #press: "stroke" | "draft" | "drag" | "pick" | "mark" | "unmark" | "fill" | "crop" = "stroke";
  #fillPending = false;
  #modeBeforePick: CanvasMode = "paint";
  #modeBeforeHand: CanvasMode = "paint";
  #modeBeforeFill: CanvasMode = "paint";
  #timelapseWorker: Worker | null = null;
  #collapsing = false;
  #strokeSettings: StrokeSettings | null = null;
  #requestId = 0;
  /** What was sent and returned, for traces. Images are large, so only recent ones stay. */
  readonly #traceImages = new Map<
    number,
    {
      readonly paintingId: string;
      readonly documentId: number;
      readonly input: ArrayBuffer;
      result: ArrayBuffer | null;
    }
  >();
  #pickRunning = false;
  #pickNext: Point | null = null;
  /** Something copied here is newer than the system clipboard, until this tab loses focus. */
  #copiedHere = false;
  readonly #overlayListeners = new Set<() => void>();
  #draftPoints: number[] = [];
  #draftStart: Point | null = null;
  #draftMoved = false;
  #draftMode: SelectionMode = "new";
  /** Where a press inside the outline started, if it is dragging the selection rather than drawing. */
  #moveFrom: Point | null = null;
  /** Whole pixels the outline is currently shifted by on screen, until the moved one is back. */
  #selectionOffset: Point | null = null;
  #selectionBounds: Rect | null = null;
  #outlineEdges: OutlineEdges | null = null;
  #draftPath = "";
  #box: TransformBox | null = null;
  #drag: { readonly handle: Handle; readonly box: TransformBox; from: Point | null } | null = null;
  #transformStarting = false;
  #modeBeforeTransform: CanvasMode = "paint";
  #crop: Rect | null = null;
  #cropDrag: { readonly handle: CropHandle; readonly start: Rect; from: Point | null } | null =
    null;
  #modeBeforeCrop: CanvasMode = "paint";
  /** A proposed new canvas, drawn over the painting while the size dialog is open. */
  #canvasFrame: Rect | null = null;

  #brushSaveTimer: ReturnType<typeof setTimeout> | null = null;
  #brushSaveFailed = false;
  #sizeRingTimer: ReturnType<typeof setTimeout> | null = null;
  #sizeCenter = { x: 0, y: 0 };
  /** What the editor started from, so it can be put back. */
  #brushEdit: {
    readonly id: BrushId;
    readonly profile: BrushProfile;
    readonly name: string;
    /** Set once the first change has made a copy of a built-in brush. */
    readonly copiedFrom: BrushId | null;
  } | null = null;

  constructor() {
    const brushPreferences = readPreferences(
      readStorage(BRUSH_PREFERENCES_STORAGE),
      DEFAULT_BRUSH_PREFERENCES,
    );
    const customBrushes = readCollection(readStorage(BRUSHES_STORAGE));
    this.store = new Store<StudioState>({
      menu: null,
      selectedLayers: [],
      selectedGroup: null,
      recentColors: [],
      altHeld: false,
      timelapseProgress: null,
      backgroundColor: "#ffffff",
      fillTolerance: 32,
      cropRatio: "free",
      fillExpand: 2,
      fillAllLayers: true,
      dialog: null,
      mode: "paint",
      selectShape: "lasso",
      selectMode: "new",
      wandTolerance: 32,
      wandContiguous: true,
      wandAllLayers: false,
      selectEdge: 4,
      hasSelection: false,
      selectionPath: "",
      markCount: 0,
      tool: "paint",
      ...brushPreferences,
      // A saved choice can name a brush that has since been deleted.
      brush: resolveBrush(customBrushes, brushPreferences.brush).id,
      eraserBrush: resolveBrush(customBrushes, brushPreferences.eraserBrush).id,
      size: brushPreferences.sizes.paint,
      customBrushes,
      brushEditor: null,
      sizeRing: null,
      sizeArmed: false,
      color: "#1f2933",
      pickerValue: DEFAULT_PICKER,
      hand: readStorage(HAND_STORAGE) === "left" ? "left" : "right",
      opacity: { paint: 1, erase: 1, smudge: 0.7 },
      stabilization: 0,
      documentId: 0,
      paintingId: "",
      paintingName: "Untitled",
      welcomed: readStorage(WELCOME_STORAGE) === "1",
      valueCheck: false,
      timelapseResult: null,
      colorDockOpen: true,
      dimWorkspace: readStorage(WORKSPACE_STORAGE) === "dim",
      width: DOCUMENT_SIDE,
      height: DOCUMENT_SIDE,
      empty: true,
      saved: true,
      storageFailed: false,
      mayBeCleared: false,
      layers: [],
      groups: [],
      root: [],
      editingMask: false,
      activeLayerId: 0,
      paper: WHITE_PAPER,
      historyEnabled: true,
      historyPaused: false,
      canUndo: false,
      canRedo: false,
      assist: INITIAL_ASSIST,
      assistMode: "continue",
      instruction: "",
      key: readStorage(KEY_STORAGE),
      model: readStorage(MODEL_STORAGE) ?? DEFAULT_MODEL,
      models: [],
      modelsError: null,
      panel: null,
      notice: null,
      alert: null,
      dropping: false,
      libraryVersion: 0,
      assistVisible:
        readStorage(ASSIST_STORAGE) === null
          ? readStorage(KEY_STORAGE) !== null && window.matchMedia(DESKTOP_QUERY).matches
          : readStorage(ASSIST_STORAGE) === "1",
      fatal: null,
      canBackUp: false,
      painting: false,
    });

    this.canvas = document.createElement("canvas");
    this.canvas.className = "surface";
    this.canvas.tabIndex = 0;
    this.canvas.setAttribute("aria-label", "Painting canvas");

    this.client = new PaintingClient({
      state: (state) => this.#onDocumentState(state),
      unsupported: (fatal, canBackUp) => this.store.set({ fatal, canBackUp }),
      notice: (message) => this.notify(message, WORKER_NOTICE_MS),
      alert: (message) => this.showAlert(message),
      storage: (ok) => this.store.set({ storageFailed: !ok }),
      selection: (bounds, selectionPath) => {
        this.#selectionBounds = bounds;
        this.#outlineEdges = null;
        this.store.set({ hasSelection: bounds !== null, selectionPath });
        if (this.#selectionOffset !== null) {
          this.#selectionOffset = null;
          this.#notifyOverlay();
        }
        // Swapping here means there is no moment with neither the shape nor its outline on screen.
        this.#setDraftPath("");
      },
      historyFull: () => this.collapseHistory(),
      thumbnail: (layerId, image) => {
        this.#thumbnails.set(layerId, image);
        for (const listener of this.#thumbnailListeners) listener();
      },
    });
    if (typeof this.canvas.transferControlToOffscreen !== "function") {
      this.store.set({ fatal: "This browser cannot paint in a worker." });
    } else {
      const offscreen = this.canvas.transferControlToOffscreen();
      this.client.send(
        {
          type: "init",
          canvas: offscreen,
          width: DOCUMENT_SIDE,
          height: DOCUMENT_SIDE,
          undoBytes: undoBudget(),
        },
        [offscreen],
      );
    }

    this.client.onSent = (command) => this.#logCommand(command);

    this.input = new PointerInput(this.canvas, {
      view: () => this.#view,
      setView: (view) => this.setView(view),
      strokeBegin: (erase) => this.#strokeBegin(erase),
      strokeSamples: (samples) => this.#strokeSamples(samples),
      strokeEnd: () => this.#strokeEnd(),
      strokeCancel: () => this.#strokeCancel(),
      undo: () => this.undo(),
      redo: () => this.redo(),
      hover: (point) => this.#hover(point),
      menu: (point, clientX, clientY) => {
        this.store.set({
          menu: {
            kind: "canvas",
            x: clientX,
            y: clientY,
            sample: screenToDocument(this.#view, point),
          },
          panel: null,
        });
      },
      panning: () => this.store.get().mode === "hand",
      canResizeBrush: () => this.store.get().mode === "paint",
      sizeBegin: (point) => this.#sizeBegin(point),
      sizeMove: (point) => this.#sizeMove(point),
      sizeEnd: () => this.#sizeEnd(),
    });

    this.#assist = new AssistController(
      {
        readiness: () => this.#assistReadiness(),
        capture: async (generation, previousMarks) => {
          const { assistMode, instruction } = this.store.get();
          const result = await this.client.request("assist.capture", {
            generation,
            previousMarks,
            visible: this.#visibleArea(),
            // A prompt may ask for something anywhere, and Continue keeps only the changes.
            wide: assistMode === "continue" && instruction.trim() !== "",
            guides: this.#marks,
          });
          this.#markColor = result.markColor;
          this.#captureEdit = result.mapping.edit;
          // Marks can direct any kind of request, and only what they ask for should land.
          this.#changesOnly = assistMode === "continue" || result.markColor !== null;
          return result;
        },
        generate: (png, signal) => this.#generate(png, signal),
        present: (generation, image, mapping, strength) =>
          this.client.request(
            "assist.present",
            // Refine and Texture exist to repaint everything, so nothing is kept back from them.
            { generation, image, mapping, strength, changesOnly: this.#changesOnly },
            [image],
          ),
        dismiss: (generation) => this.client.send({ type: "proposal.dismiss", generation }),
        accept: (generation) => {
          // Never named after the prompt, which would then be in every copy of the file.
          this.client.send({ type: "proposal.accept", generation });
        },
        setStrength: (strength) => this.client.send({ type: "proposal.strength", strength }),
        now: () => performance.now(),
      },
      (assist) => this.store.set({ assist }),
    );

    void navigator.storage
      ?.persisted?.()
      .then((kept) => this.store.set({ mayBeCleared: !kept }))
      .catch(() => {});

    window.addEventListener("storage", (event) => {
      if (event.key === KEY_STORAGE) this.store.set({ key: event.newValue });
    });
    window.addEventListener("blur", () => {
      this.#copiedHere = false;
      // Alt-Tab takes the key-up with it.
      this.#setAltHeld(false);
      this.#shiftHeld = false;
    });
    if (this.store.get().dimWorkspace) {
      document.documentElement.dataset.theme = "dim";
      this.#sendDisplay();
    }
    window.addEventListener("paste", this.#onPaste);
    // A clicked button keeps focus, and would otherwise catch the next Space or Tab meant for painting.
    window.addEventListener("click", (event) => {
      const element = document.activeElement;
      if (event.detail === 0 || !(element instanceof HTMLButtonElement)) return;
      if (element.closest(".dialog, .menu, .popover") === null) element.blur();
    });
    this.#listenForDrops();
    // The app has its own menus. Text fields keep the browser's, for spelling and pasting.
    window.addEventListener("contextmenu", (event) => {
      const element = event.target;
      if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) return;
      event.preventDefault();
    });
    window.addEventListener("keydown", this.#onKeyDown);
    window.addEventListener("keyup", this.#onKeyUp);
    window.addEventListener("pagehide", () => this.#flushBrushes());
    // Saves already follow every edit by a moment. This closes that gap when the page goes away.
    const flush = () => this.client.send({ type: "flush" });
    window.addEventListener("pagehide", flush);
    // Asks only when leaving now would really lose something, which is almost never.
    window.addEventListener("beforeunload", (event) => {
      const { saved, painting, mode } = this.store.get();
      if (!saved || painting || mode === "transform" || this.#timelapseWorker !== null) {
        event.preventDefault();
      }
    });
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") flush();
    });
  }

  #onDocumentState(state: DocumentState): void {
    const previous = this.store.get();
    const { width: previousWidth, height: previousHeight } = previous;
    const replaced = state.documentId !== previous.documentId;
    // The brush keeps a separate color for masks, so going back to paint finds it as it was.
    if (state.editingMask !== previous.editingMask) {
      if (state.editingMask) {
        this.#paintColor = previous.color;
        this.#showColor(this.#maskColor);
      } else if (this.#paintColor !== null) {
        this.#maskColor = previous.color;
        this.#showColor(this.#paintColor);
        this.#paintColor = null;
      }
    }
    this.store.set(state);
    document.title =
      state.paintingName === "Untitled" ? this.#pageTitle : `${state.paintingName} · Blossom`;
    const known = state.layers.map(({ id }) => id);
    const kept = this.store.get().selectedLayers.filter((id) => known.includes(id));
    const groupKept = state.groups.some(({ id }) => id === this.store.get().selectedGroup);
    this.store.set({
      selectedLayers: kept.includes(state.activeLayerId) ? kept : [state.activeLayerId],
      selectedGroup: groupKept ? this.store.get().selectedGroup : null,
    });
    if (replaced && this.#openedName !== "") {
      // The opened painting brought its own history, so this has to wait until it has arrived.
      this.#log("file.open", { name: this.#openedName });
      this.#openedName = "";
    }
    if (replaced) {
      this.#forgetTransform();
      this.#forgetCrop();
      this.clearMarks();
      this.#lastStrokePoint = null;
    }
    const resized = state.width !== previousWidth || state.height !== previousHeight;
    if ((replaced || resized) && this.#fitted) this.fit();
  }

  // View

  get view(): View {
    return this.#view;
  }

  /** Thumbnails stay out of the store, since pixels never pass through React. */
  /** A layer's picture of its paint, or of its mask, which is stored as a negative id. */
  thumbnail(layerId: LayerId, mask = false): ImageData | undefined {
    return this.#thumbnails.get(mask ? -layerId : layerId);
  }

  subscribeThumbnails(listener: () => void): () => void {
    this.#thumbnailListeners.add(listener);
    return () => this.#thumbnailListeners.delete(listener);
  }

  subscribeView(listener: () => void): () => void {
    this.#viewListeners.add(listener);
    return () => this.#viewListeners.delete(listener);
  }

  setView(view: View): void {
    this.#viewIsFitted = false;
    this.#view = view;
    this.client.send({ type: "view", view });
    for (const listener of this.#viewListeners) listener();
  }

  fit(): void {
    const { width, height } = this.store.get();
    const fitted = fitView(width, height, this.#screenWidth, this.#screenHeight);
    // Fitting forgets pan and zoom, and a mirrored view stays mirrored.
    this.setView(
      this.#view.mirrored === true
        ? { ...fitted, x: fitted.x + width * fitted.zoom, mirrored: true }
        : fitted,
    );
    this.#viewIsFitted = true;
  }

  /** Flips what is on screen, to catch what the eye stopped seeing. The painting never changes. */
  toggleMirror(): void {
    const center = { x: this.#screenWidth / 2, y: this.#screenHeight / 2 };
    const held = screenToDocument(this.#view, center);
    const next: View = { ...this.#view, mirrored: this.#view.mirrored !== true };
    const landed = documentToScreen(next, held);
    const fitted = this.#viewIsFitted;
    this.setView({ ...next, x: next.x + center.x - landed.x, y: next.y + center.y - landed.y });
    this.#viewIsFitted = fitted;
  }

  #sendDisplay(): void {
    const { valueCheck, dimWorkspace } = this.store.get();
    this.client.send({ type: "display", valueCheck, dim: dimWorkspace });
  }

  toggleValueCheck(): void {
    this.store.set({ valueCheck: !this.store.get().valueCheck });
    this.#sendDisplay();
  }

  toggleDimWorkspace(): void {
    const dimWorkspace = !this.store.get().dimWorkspace;
    writeStorage(WORKSPACE_STORAGE, dimWorkspace ? "dim" : "light");
    this.store.set({ dimWorkspace });
    document.documentElement.dataset.theme = dimWorkspace ? "dim" : "light";
    this.#sendDisplay();
  }

  resize(width: number, height: number): void {
    this.#screenWidth = width;
    this.#screenHeight = height;
    this.client.send({ type: "resize", width, height, pixelRatio: window.devicePixelRatio || 1 });
    if (!this.#fitted && width > 1 && height > 1) {
      this.#fitted = true;
      this.fit();
    } else if (this.#viewIsFitted && width > 1 && height > 1) {
      // A painting left at fit stays at fit, while a view the artist chose is theirs to keep.
      this.fit();
    }
  }

  /** The part of the painting on screen, as the box around it if the view is turned. */
  #visibleArea(): Rect {
    const { width, height } = this.store.get();
    const corners = [
      { x: 0, y: 0 },
      { x: this.#screenWidth, y: 0 },
      { x: 0, y: this.#screenHeight },
      { x: this.#screenWidth, y: this.#screenHeight },
    ].map((corner) => screenToDocument(this.#view, corner));
    const left = Math.max(0, Math.min(...corners.map(({ x }) => x)));
    const top = Math.max(0, Math.min(...corners.map(({ y }) => y)));
    const right = Math.min(width, Math.max(...corners.map(({ x }) => x)));
    const bottom = Math.min(height, Math.max(...corners.map(({ y }) => y)));
    return { x: left, y: top, width: Math.max(1, right - left), height: Math.max(1, bottom - top) };
  }

  // Tools

  /** Each tool remembers its own size, so reaching for the eraser leaves the brush as it was. */
  #toolChange(tool: Tool): { readonly tool: Tool; readonly size: number } {
    return { tool, size: this.store.get().sizes[tool] };
  }

  selectTool(tool: Tool, brush?: BrushId): void {
    this.settleTransform();
    if (brush === undefined) this.store.set({ ...this.#toolChange(tool), mode: "paint" });
    else if (tool === "erase") {
      this.store.set({ ...this.#toolChange(tool), eraserBrush: brush, mode: "paint" });
      this.#saveBrushes();
    } else {
      this.store.set({ ...this.#toolChange(tool), brush, mode: "paint" });
      this.#saveBrushes();
    }
  }

  /** The first click switches tools, so flipping to the eraser stays quick. The next opens it. */
  pickTool(tool: Tool): void {
    const before = this.store.get();
    this.settleTransform();
    if (before.mode === "paint" && before.tool === tool) this.togglePanel("tool");
    else {
      const panel = before.panel === "select" ? null : before.panel;
      this.store.set({ ...this.#toolChange(tool), mode: "paint", panel });
    }
  }

  pickSelect(): void {
    const before = this.store.get();
    this.settleTransform();
    if (before.mode === "select") this.togglePanel("select");
    else this.store.set({ mode: "select", panel: before.panel === "tool" ? null : before.panel });
  }

  /** A right-click opens the settings directly, however the tool was already set. */
  openToolPanel(tool: Tool): void {
    this.settleTransform();
    this.store.set({ ...this.#toolChange(tool), mode: "paint" });
    this.openPanel("tool");
  }

  openSelectPanel(): void {
    this.settleTransform();
    this.store.set({ mode: "select" });
    this.openPanel("select");
  }

  pickWand(): void {
    this.chooseSelect();
    this.store.set({ selectShape: "wand" });
  }

  /** On a desktop the options are always showing, so a click only ever switches to the tool. */
  chooseSelect(): void {
    this.settleTransform();
    this.store.set({ mode: "select" });
  }

  setColor(color: string): void {
    this.settleTransform();
    const [red, green, blue] = parseColor(color);
    const pickerValue = rgbToPicker(red, green, blue);
    if (this.store.get().mode === "fill") this.store.set({ color, pickerValue });
    else this.store.set({ color, pickerValue, ...this.#toolChange("paint"), mode: "paint" });
  }

  /** Swaps the brush color without choosing a tool, as going between paint and mask does. */
  #showColor(color: string): void {
    const [red, green, blue] = parseColor(color);
    this.store.set({ color, pickerValue: rgbToPicker(red, green, blue) });
  }

  setBackgroundColor(backgroundColor: string): void {
    this.store.set({ backgroundColor });
  }

  swapColors(): void {
    const { color, backgroundColor, mode, tool } = this.store.get();
    this.setColor(backgroundColor);
    this.store.set({ backgroundColor: color, mode, tool });
  }

  resetColors(): void {
    const { mode, tool } = this.store.get();
    this.setColor("#000000");
    this.store.set({ backgroundColor: "#ffffff", mode, tool });
  }

  /** The next press pours color. Pressing again puts the previous tool back. */
  pickFill(): void {
    this.settleTransform();
    const { mode } = this.store.get();
    if (mode === "fill") this.store.set({ mode: this.#modeBeforeFill });
    else {
      this.#modeBeforeFill = mode === "pick" ? this.#modeBeforePick : mode;
      this.store.set({ mode: "fill", panel: null });
    }
  }

  setFillOptions(
    options: Partial<Pick<StudioState, "fillTolerance" | "fillExpand" | "fillAllLayers">>,
  ): void {
    this.store.set(options);
  }

  setPickerColor(pickerValue: BlossomColorPickerValue, hex: string): void {
    this.settleTransform();
    this.store.set({
      pickerValue,
      color: hex.slice(0, 7),
      ...this.#toolChange("paint"),
      mode: "paint",
    });
  }

  toggleHand(): void {
    const hand: Hand = this.store.get().hand === "right" ? "left" : "right";
    writeStorage(HAND_STORAGE, hand);
    this.store.set({ hand });
  }

  /** Steps by a fixed ratio, so a click always changes the view by a similar amount. */
  zoomBy(factor: number): void {
    const center = { x: this.#screenWidth / 2, y: this.#screenHeight / 2 };
    this.setView(transformAbout(this.#view, center, factor, 0));
  }

  actualSize(): void {
    this.zoomBy(1 / this.#view.zoom);
  }

  rotateBy(radians: number): void {
    const center = { x: this.#screenWidth / 2, y: this.#screenHeight / 2 };
    this.setView(transformAbout(this.#view, center, 1, radians));
  }

  /** A press then moves the view, which is the only way to pan with a mouse or pen and no keyboard. */
  toggleHandTool(): void {
    this.settleTransform();
    const { mode } = this.store.get();
    if (mode === "hand") {
      this.store.set({ mode: this.#modeBeforeHand });
      return;
    }
    this.#modeBeforeHand = mode === "pick" ? this.#modeBeforePick : mode;
    this.store.set({ mode: "hand" });
  }

  closeMenu(): void {
    this.store.set({ menu: null });
  }

  openLayerMenu(id: LayerId, x: number, y: number): void {
    this.store.set({ menu: { kind: "layer", id, x, y } });
  }

  openGroupMenu(id: GroupId, x: number, y: number): void {
    this.store.set({ menu: { kind: "group", id, x, y } });
  }

  resetRotation(): void {
    const center = { x: this.#screenWidth / 2, y: this.#screenHeight / 2 };
    this.setView(transformAbout(this.#view, center, 1, -this.#view.rotation));
  }

  #applySize(size: number): void {
    const { tool, sizes } = this.store.get();
    this.store.set({ size, sizes: { ...sizes, [tool]: size } });
    this.#saveBrushes();
  }

  /** The cursor is off over the slider, or was never there on a tablet, so a ring shows the size. */
  setSize(size: number): void {
    this.#applySize(size);
    if (this.store.get().sizeRing?.dragging === true) return;
    if (this.#sizeRingTimer !== null) clearTimeout(this.#sizeRingTimer);
    this.store.set({
      sizeRing: { x: this.#screenWidth / 2, y: this.#screenHeight / 2, dragging: false },
    });
    this.#sizeRingTimer = setTimeout(() => {
      this.#sizeRingTimer = null;
      if (this.store.get().sizeRing?.dragging === false) this.store.set({ sizeRing: null });
    }, SIZE_RING_MS);
  }

  // Sizing on the canvas

  /** A drag on the canvas sets the size, with no keyboard needed, and then painting carries on. */
  armSizeDrag(): void {
    this.settleTransform();
    if (this.store.get().mode !== "paint") this.store.set({ mode: "paint" });
    this.input.sizeArmed = true;
    this.store.set({ sizeArmed: true, panel: null });
    this.notify("Drag on the painting to set the size.");
  }

  #disarmSizeDrag(): void {
    this.input.sizeArmed = false;
    if (this.store.get().sizeArmed) this.store.set({ sizeArmed: false });
  }

  #sizeBegin(point: { readonly x: number; readonly y: number }): void {
    const { size } = this.store.get();
    if (this.#sizeRingTimer !== null) clearTimeout(this.#sizeRingTimer);
    this.#sizeRingTimer = null;
    // The ring's edge starts under the pen, so dragging it feels like pulling that edge.
    const radius = (size * this.#view.zoom) / 2;
    const x = point.x - radius >= 0 ? point.x - radius : point.x + radius;
    this.#sizeCenter = { x, y: point.y };
    this.store.set({ sizeRing: { x, y: point.y, dragging: true } });
    this.#disarmSizeDrag();
  }

  #sizeMove(point: { readonly x: number; readonly y: number }): void {
    const radius = Math.hypot(point.x - this.#sizeCenter.x, point.y - this.#sizeCenter.y);
    const size = Math.min(SIZE_LIMIT, Math.max(1, Math.round((radius * 2) / this.#view.zoom)));
    if (size !== this.store.get().size) this.#applySize(size);
  }

  #sizeEnd(): void {
    this.store.set({ sizeRing: null });
    this.#disarmSizeDrag();
  }

  // Brushes

  brushById(id: BrushId): ResolvedBrush {
    return resolveBrush(this.store.get().customBrushes, id);
  }

  /** The brush the current tool paints with. A smudge has only the one tip. */
  get currentBrush(): ResolvedBrush {
    const { tool, brush, eraserBrush } = this.store.get();
    return this.brushById(tool === "erase" ? eraserBrush : brush);
  }

  /** Writes once things settle, since a slider being dragged changes a brush every frame. */
  #saveBrushes(): void {
    if (this.#brushSaveTimer !== null) return;
    this.#brushSaveTimer = setTimeout(() => this.#flushBrushes(), BRUSH_SAVE_DELAY_MS);
  }

  #flushBrushes(): void {
    if (this.#brushSaveTimer === null) return;
    clearTimeout(this.#brushSaveTimer);
    this.#brushSaveTimer = null;
    const { customBrushes, brush, eraserBrush, sizes } = this.store.get();
    const saved =
      writeStorage(BRUSHES_STORAGE, JSON.stringify(customBrushes)) &&
      writeStorage(BRUSH_PREFERENCES_STORAGE, JSON.stringify({ brush, eraserBrush, sizes }));
    if (saved) this.#brushSaveFailed = false;
    else if (!this.#brushSaveFailed) {
      this.#brushSaveFailed = true;
      this.notify("This browser would not keep your brushes. Save them to a file to keep them.");
    }
  }

  #setCustomBrushes(customBrushes: readonly CustomBrush[]): void {
    this.store.set({ customBrushes });
    this.#saveBrushes();
  }

  #selectBrushFor(tool: Tool, id: BrushId): void {
    this.store.set(tool === "erase" ? { eraserBrush: id } : { brush: id });
    this.#saveBrushes();
  }

  /** Files your own copy. A built-in brush can never be changed, so "make it yours" starts here. */
  duplicateBrush(id: BrushId): BrushId {
    const source = this.brushById(id);
    const copy: CustomBrush = {
      id: newBrushId(),
      name: uniqueBrushName(`${source.name} copy`, this.store.get().customBrushes),
      profile: source.profile,
    };
    this.#setCustomBrushes([...this.store.get().customBrushes, copy]);
    return copy.id;
  }

  deleteBrush(id: BrushId): void {
    const state = this.store.get();
    if (state.customBrushes.every((brush) => brush.id !== id)) return;
    this.#setCustomBrushes(state.customBrushes.filter((brush) => brush.id !== id));
    if (state.brush === id) this.store.set({ brush: "ink" });
    if (state.eraserBrush === id) this.store.set({ eraserBrush: "ink" });
    if (state.brushEditor === id) this.closeBrushEditor();
    this.#saveBrushes();
  }

  renameBrush(id: BrushId, name: string): void {
    const state = this.store.get();
    if (state.customBrushes.every((brush) => brush.id !== id)) return;
    const others = state.customBrushes.filter((brush) => brush.id !== id);
    this.#setCustomBrushes(
      state.customBrushes.map((brush) =>
        brush.id === id ? { ...brush, name: uniqueBrushName(cleanBrushName(name), others) } : brush,
      ),
    );
  }

  openBrushEditor(id?: BrushId): void {
    this.settleTransform();
    const target = id ?? this.currentBrush.id;
    const { id: found, name, profile } = this.brushById(target);
    const { tool } = this.store.get();
    // Whatever is opened here is what the artist means to paint with next.
    this.#selectBrushFor(tool === "smudge" ? "paint" : tool, found);
    this.#brushEdit = { id: found, name, profile, copiedFrom: null };
    this.store.set({ dialog: "brush", brushEditor: found, panel: null });
  }

  closeBrushEditor(): void {
    this.#brushEdit = null;
    this.store.set({ dialog: null, brushEditor: null });
  }

  /** Changing a built-in brush quietly makes it yours, and the original stays as it was. */
  changeEditedBrush(profile: BrushProfile): void {
    const edit = this.#brushEdit;
    if (edit === null) return;
    const state = this.store.get();
    let id = state.brushEditor as BrushId;
    if (this.brushById(id).builtIn) {
      const copied = this.duplicateBrush(id);
      if (state.brush === id) this.store.set({ brush: copied });
      if (state.eraserBrush === id) this.store.set({ eraserBrush: copied });
      this.#brushEdit = { ...edit, id: copied, copiedFrom: id };
      this.store.set({ brushEditor: copied });
      id = copied;
    }
    this.#setCustomBrushes(
      this.store
        .get()
        .customBrushes.map((brush) => (brush.id === id ? { ...brush, profile } : brush)),
    );
  }

  get brushEdited(): boolean {
    const edit = this.#brushEdit;
    if (edit === null) return false;
    const current = this.brushById(this.store.get().brushEditor as BrushId);
    return current.name !== edit.name || !sameProfile(current.profile, edit.profile);
  }

  /** Back to what it was when the editor opened, which for a built-in brush removes the copy. */
  revertEditedBrush(): void {
    const edit = this.#brushEdit;
    if (edit === null) return;
    const id = this.store.get().brushEditor as BrushId;
    if (edit.copiedFrom !== null) {
      const state = this.store.get();
      const original = edit.copiedFrom;
      if (state.brush === id) this.store.set({ brush: original });
      if (state.eraserBrush === id) this.store.set({ eraserBrush: original });
      this.#setCustomBrushes(state.customBrushes.filter((brush) => brush.id !== id));
      this.#brushEdit = { ...edit, id: original, copiedFrom: null };
      this.store.set({ brushEditor: original });
      return;
    }
    this.#setCustomBrushes(
      this.store
        .get()
        .customBrushes.map((brush) =>
          brush.id === id ? { ...brush, name: edit.name, profile: edit.profile } : brush,
        ),
    );
  }

  exportBrush(id: BrushId): void {
    const { name, profile } = this.brushById(id);
    const text = encodeBrushFile(name, profile);
    const bytes = new TextEncoder().encode(text);
    this.#download(
      bytes.buffer as ArrayBuffer,
      "application/json",
      `${fileName(name)}.blossombrush`,
    );
  }

  /** Adds the ones the artist does not have yet, and says how many that was. */
  #addBrushes(files: readonly string[]): number {
    const brushes = [...this.store.get().customBrushes];
    const before = brushes.length;
    for (const file of files) {
      const decoded = decodeBrushFile(file);
      if (decoded === null) continue;
      const { name, profile } = decoded;
      if (brushes.some((brush) => brush.name === name && sameProfile(brush.profile, profile))) {
        continue;
      }
      brushes.push({ id: newBrushId(), name: uniqueBrushName(name, brushes), profile });
    }
    if (brushes.length > before) this.#setCustomBrushes(brushes);
    return brushes.length - before;
  }

  async importBrush(file: File): Promise<void> {
    if (file.size > BRUSH_FILE_MAXIMUM_BYTES) {
      this.showAlert("That file is too big to be a brush.");
      return;
    }
    let decoded: ReturnType<typeof decodeBrushFile>;
    try {
      decoded = decodeBrushFile(await file.text());
    } catch {
      decoded = null;
    }
    if (decoded === null) {
      this.showAlert("That file is not a Blossom brush.");
      return;
    }
    const { name, profile } = decoded;
    const state = this.store.get();
    const tool = state.tool === "smudge" ? "paint" : state.tool;
    const existing = state.customBrushes.find(
      (brush) => brush.name === name && sameProfile(brush.profile, profile),
    );
    if (existing !== undefined) {
      this.#selectBrushFor(tool, existing.id);
      this.notify(`You already have ${name}.`);
      return;
    }
    const added: CustomBrush = {
      id: newBrushId(),
      name: uniqueBrushName(name, state.customBrushes),
      profile,
    };
    this.#setCustomBrushes([...state.customBrushes, added]);
    this.#selectBrushFor(tool, added.id);
    this.notify(`Added ${added.name} to your brushes.`);
  }

  /** Real samples from the log, for the brush editor, or null before there has been a stroke. */
  async lastBrushStroke(): Promise<{
    readonly samples: readonly Sample[];
    readonly size: number;
  } | null> {
    try {
      return await this.client.request("history.lastStroke", {});
    } catch {
      return null;
    }
  }

  setOpacity(value: number): void {
    const { tool, opacity } = this.store.get();
    this.store.set({ opacity: { ...opacity, [tool]: value } });
  }

  /** The bucket pours at the brush's opacity, whichever tool was last in use. */
  setPaintOpacity(value: number): void {
    const { opacity } = this.store.get();
    this.store.set({ opacity: { ...opacity, paint: value } });
  }

  setStabilization(stabilization: number): void {
    this.input.stabilization = stabilization;
    this.store.set({ stabilization });
  }

  // Strokes

  #strokeBegin(erase: boolean): boolean {
    const state = this.store.get();
    if (state.mode === "crop") return this.#cropBegin();
    if (state.mode === "transform") return this.#dragBegin();
    if (state.mode === "mark") return this.#markBegin(erase);
    if (state.mode === "fill" && !erase) return this.#fillBegin();
    if (state.mode === "select" && !erase) return this.#draftBegin();
    if (state.mode === "pick" || (state.mode === "paint" && this.input.alt && !erase)) {
      return this.#pickBegin();
    }
    this.#press = "stroke";
    this.input.stabilization = state.stabilization;
    const layer = state.layers.find(({ id }) => id === state.activeLayerId);
    if (layer === undefined) return false;
    if (!layer.shown) {
      this.notify("This layer is hidden.");
      return false;
    }
    if (layer.frozen) {
      this.notify("This layer is locked.");
      return false;
    }
    const tool: Tool = erase ? "erase" : state.tool;
    if (tool === "erase" && layer.alphaLocked && !state.editingMask) {
      this.notify("Alpha lock is on, so the eraser has nothing it can change.");
      return false;
    }
    if (tool === "paint" && !state.editingMask) this.#rememberColor(state.color);
    this.#assist.strokeBegan();
    // Smudging has one tip, since a texture dragging through wet paint would just look like noise.
    const brush =
      tool === "smudge" ? null : this.brushById(tool === "erase" ? state.eraserBrush : state.brush);
    this.client.send({
      type: "stroke.begin",
      settings: {
        tool,
        brush: brush?.id ?? "soft",
        color: parseColor(state.color),
        size: state.sizes[tool],
        opacity: state.opacity[tool],
        // A brush can change or be deleted later, and this stroke still has to replay the same.
        ...(brush === null ? {} : { profile: brush.profile }),
      },
    });
    // Panels make way for the painting, and this first stroke still lands.
    this.store.set({ painting: true, panel: null });
    if (!state.welcomed) {
      writeStorage(WELCOME_STORAGE, "1");
      this.store.set({ welcomed: true });
    }
    this.#straightFrom = this.#shiftHeld ? this.#lastStrokePoint : null;
    return true;
  }

  #strokeSamples(samples: readonly Sample[]): void {
    if (this.#press === "fill") {
      this.#fillAt(samples[0]);
      return;
    }
    if (this.#press === "mark" || this.#press === "unmark") {
      this.#markSamples(samples);
      return;
    }
    if (this.#press === "draft") {
      this.#draftSamples(samples);
      return;
    }
    if (this.#press === "drag") {
      this.#dragSamples(samples);
      return;
    }
    if (this.#press === "crop") {
      this.#cropSamples(samples);
      return;
    }
    if (this.#press === "pick") {
      const last = samples.at(-1);
      if (last !== undefined) this.#pickAt(last);
      return;
    }
    this.#lastStrokePoint = samples.at(-1) ?? this.#lastStrokePoint;
    // Shift joins this press to the end of the last stroke with a straight line.
    const from = this.#straightFrom;
    this.#straightFrom = null;
    this.client.send({
      type: "stroke.samples",
      samples: from === null ? samples : [from, ...samples],
    });
  }

  #strokeEnd(): void {
    if (this.#press === "fill") {
      this.store.set({ painting: false });
      this.#assist.strokeEnded(true);
      return;
    }
    if (this.#press === "mark" || this.#press === "unmark") {
      this.#markEnd();
      return;
    }
    if (this.#press === "draft") {
      this.#draftEnd();
      return;
    }
    if (this.#press === "drag") {
      this.#drag = null;
      this.store.set({ painting: false });
      return;
    }
    if (this.#press === "crop") {
      this.#cropDrag = null;
      this.store.set({ painting: false });
      return;
    }
    if (this.#press === "pick") {
      this.#pickEnd();
      return;
    }
    this.client.send({ type: "stroke.end" });
    this.store.set({ painting: false, saved: false });
    this.#assist.strokeEnded(true);
    this.#askForPersistence();
  }

  /** Asked at the first stroke, since Firefox shows a prompt that would be odd on an empty page. */
  #askForPersistence(): void {
    if (this.#persistenceAsked) return;
    this.#persistenceAsked = true;
    void navigator.storage
      ?.persist?.()
      .then((kept) => this.store.set({ mayBeCleared: !kept }))
      .catch(() => {});
  }

  #strokeCancel(): void {
    if (this.#press === "fill") {
      this.store.set({ painting: false });
      this.#assist.strokeEnded(false);
      return;
    }
    if (this.#press === "mark" || this.#press === "unmark") {
      this.#markPoints = null;
      this.#markEnd();
      return;
    }
    if (this.#press === "draft") {
      this.#draftPoints = [];
      this.#setDraftPath("");
      this.#moveFrom = null;
      this.#selectionOffset = null;
      this.#notifyOverlay();
      this.store.set({ painting: false });
      return;
    }
    if (this.#press === "drag") {
      if (this.#drag !== null) this.#setBox(this.#drag.box);
      this.#drag = null;
      this.store.set({ painting: false });
      return;
    }
    if (this.#press === "crop") {
      if (this.#cropDrag !== null) this.#setCrop(this.#cropDrag.start);
      this.#cropDrag = null;
      this.store.set({ painting: false });
      return;
    }
    if (this.#press === "pick") {
      this.#pickEnd();
      return;
    }
    this.client.send({ type: "stroke.cancel" });
    this.store.set({ painting: false });
    this.#assist.strokeEnded(false);
  }

  // Fill

  #fillBegin(): boolean {
    const state = this.store.get();
    const layer = state.layers.find(({ id }) => id === state.activeLayerId);
    if (layer === undefined) return false;
    if (!layer.shown) {
      this.notify("This layer is hidden.");
      return false;
    }
    if (layer.frozen) {
      this.notify("This layer is locked.");
      return false;
    }
    this.#press = "fill";
    this.#fillPending = true;
    this.input.stabilization = 0;
    this.#assist.strokeBegan();
    this.store.set({ painting: true, panel: null });
    return true;
  }

  /** One pour for one press, wherever the pointer drifts to before it lifts. */
  #fillAt(point: Sample | undefined): void {
    if (point === undefined || !this.#fillPending) return;
    this.#fillPending = false;
    const state = this.store.get();
    if (!state.editingMask) this.#rememberColor(state.color);
    this.client.send({
      type: "fill",
      x: point.x,
      y: point.y,
      color: parseColor(state.color),
      opacity: state.opacity.paint,
      tolerance: state.fillTolerance,
      expand: state.fillExpand,
      allLayers: state.fillAllLayers,
    });
    this.store.set({ saved: false });
    this.#askForPersistence();
  }

  // Marks

  get marks(): readonly GuideStroke[] {
    return this.#marks;
  }

  get markDraft(): readonly number[] | null {
    return this.#markPoints;
  }

  /** The width of a new mark, which looks the same on screen at any zoom. */
  get markWidth(): number {
    return MARK_WIDTH_PX / this.#view.zoom;
  }

  /** Toggles drawing directions for the model onto the painting without touching its paint. */
  pickMark(): void {
    this.settleTransform();
    const { mode } = this.store.get();
    if (mode === "mark") {
      this.store.set({ mode: this.#modeBeforeMark });
      return;
    }
    this.#modeBeforeMark = mode === "pick" ? this.#modeBeforePick : mode;
    this.store.set({ mode: "mark", panel: null });
  }

  clearMarks(): void {
    this.#marks = [];
    this.#markPoints = null;
    this.store.set({ markCount: 0 });
    this.#notifyOverlay();
  }

  #rememberColor(color: string): void {
    const { recentColors } = this.store.get();
    if (recentColors[0] === color) return;
    this.store.set({
      recentColors: [color, ...recentColors.filter((other) => other !== color)].slice(
        0,
        RECENT_COLORS,
      ),
    });
  }

  undoMark(): void {
    this.#marks = this.#marks.slice(0, -1);
    this.store.set({ markCount: this.#marks.length });
    this.#notifyOverlay();
  }

  #leaveMarking(): void {
    if (this.store.get().mode === "mark") this.store.set({ mode: this.#modeBeforeMark });
  }

  #markBegin(erase: boolean): boolean {
    this.#press = erase ? "unmark" : "mark";
    this.input.stabilization = 0;
    this.#markPoints = erase ? null : [];
    // A suggestion stays out of the way of new directions, as it does during a stroke.
    this.#assist.strokeBegan();
    this.store.set({ painting: true, panel: null });
    return true;
  }

  #markSamples(samples: readonly Sample[]): void {
    if (this.#press === "unmark") {
      this.#eraseMarksAt(samples);
      return;
    }
    const points = this.#markPoints;
    if (points === null) return;
    const spacing = 1.5 / this.#view.zoom;
    for (const { x, y } of samples) {
      const lastX = points.at(-2);
      const lastY = points.at(-1);
      if (
        lastX === undefined ||
        lastY === undefined ||
        Math.hypot(x - lastX, y - lastY) >= spacing
      ) {
        points.push(x, y);
      }
    }
    this.#notifyOverlay();
  }

  /** A pen's eraser end takes away whole marks, since a mark is a direction and not a drawing. */
  #eraseMarksAt(samples: readonly Sample[]): void {
    const reach = (point: Sample, { points, width }: GuideStroke) => {
      for (let index = 0; index + 1 < points.length; index += 2) {
        const distance = Math.hypot(
          (points[index] as number) - point.x,
          (points[index + 1] as number) - point.y,
        );
        if (distance <= width / 2 + MARK_ERASE_PX / this.#view.zoom) return true;
      }
      return false;
    };
    const kept = this.#marks.filter((mark) => !samples.some((sample) => reach(sample, mark)));
    if (kept.length === this.#marks.length) return;
    this.#marks = kept;
    this.store.set({ markCount: kept.length });
    this.#notifyOverlay();
  }

  #markEnd(): void {
    const points = this.#markPoints;
    this.#markPoints = null;
    if (points !== null && points.length > 0) {
      this.#marks = [...this.#marks, { points, width: this.markWidth }];
      this.store.set({ markCount: this.#marks.length });
    }
    this.store.set({ painting: false });
    this.#assist.strokeEnded(false);
    this.#notifyOverlay();
  }

  // Color sampling

  /** The next press picks up a color from the painting, then the previous tool comes back. */
  pickColor(): void {
    this.settleTransform();
    const { mode } = this.store.get();
    if (mode === "pick") {
      this.store.set({ mode: this.#modeBeforePick });
      return;
    }
    this.#modeBeforePick = mode;
    this.store.set({ mode: "pick", panel: null });
  }

  #pickBegin(): boolean {
    this.#press = "pick";
    this.input.stabilization = 0;
    this.store.set({ painting: true, panel: null });
    return true;
  }

  #pickAt(point: Point): void {
    this.#pickNext = point;
    if (!this.#pickRunning) void this.#runPick();
  }

  /** Dragging can outrun the worker, so only the newest position is ever asked about. */
  async #runPick(): Promise<void> {
    this.#pickRunning = true;
    try {
      while (this.#pickNext !== null) {
        const { x, y } = this.#pickNext;
        this.#pickNext = null;
        const color = await this.client.request("color.sample", { x, y });
        if (color === null) continue;
        const [red, green, blue] = color;
        this.store.set({
          color: rgbToHex(red, green, blue),
          pickerValue: rgbToPicker(red, green, blue),
          ...this.#toolChange("paint"),
        });
      }
    } catch (error) {
      console.error(error);
    } finally {
      this.#pickRunning = false;
    }
  }

  #pickEnd(): void {
    const { mode } = this.store.get();
    this.store.set({ painting: false, mode: mode === "pick" ? this.#modeBeforePick : mode });
  }

  /** Takes one color straight from the painting, from the menu. */
  async pickColorAt({ x, y }: Point): Promise<void> {
    try {
      const color = await this.client.request("color.sample", { x, y });
      if (color === null) return;
      const [red, green, blue] = color;
      this.store.set({
        color: rgbToHex(red, green, blue),
        pickerValue: rgbToPicker(red, green, blue),
      });
      this.notify(`Picked ${rgbToHex(red, green, blue)}`);
    } catch (error) {
      console.error(error);
    }
  }

  // Clipboard

  async copy(cut = false): Promise<void> {
    this.settleTransform();
    if (cut && !this.store.get().hasSelection) {
      this.notify("Select something to cut.");
      return;
    }
    if (cut) this.#assist.dismiss();
    try {
      const copied = await this.client.request("clipboard.copy", { cut });
      if (copied) {
        this.#copiedHere = true;
        if (cut) this.store.set({ saved: false });
      }
      this.notify(copied ? (cut ? "Cut" : "Copied") : "Nothing is painted there on this layer.");
    } catch (error) {
      console.error(error);
      this.notify("Could not copy that.");
    }
  }

  /** Pastes onto a new layer and picks it up, since it usually belongs somewhere else. */
  async paste(): Promise<void> {
    this.settleTransform();
    try {
      if (await this.client.request("clipboard.paste", {})) await this.beginTransform();
      else this.notify("Nothing has been copied yet.");
    } catch (error) {
      console.error(error);
      this.notify("Could not paste that.");
    }
  }

  #onPaste = (event: ClipboardEvent): void => {
    if (this.#typing()) return;
    event.preventDefault();
    const image = [...(event.clipboardData?.files ?? [])].find(({ type }) =>
      type.startsWith("image/"),
    );
    if (image !== undefined && !this.#copiedHere) void this.importImage(image);
    else void this.paste();
  };

  // Selection

  get selectionDraft(): string {
    return this.#draftPath;
  }

  /** How far the outline is dragged from where it sits, for drawing it there. */
  get selectionOffset(): Point | null {
    return this.#selectionOffset;
  }

  subscribeOverlay(listener: () => void): () => void {
    this.#overlayListeners.add(listener);
    return () => this.#overlayListeners.delete(listener);
  }

  #notifyOverlay(): void {
    for (const listener of this.#overlayListeners) listener();
  }

  #setDraftPath(path: string): void {
    if (path === this.#draftPath) return;
    this.#draftPath = path;
    this.#notifyOverlay();
  }

  /** A press inside the outline drags the selection, unless it could not go anywhere. */
  #pressMoves(point: Point): boolean {
    const bounds = this.#selectionBounds;
    const { width, height, selectionPath } = this.store.get();
    if (bounds === null || (bounds.width === width && bounds.height === height)) return false;
    this.#outlineEdges ??= parseOutline(selectionPath);
    return outlineContains(this.#outlineEdges, point.x, point.y);
  }

  #draftBegin(): boolean {
    this.#press = "draft";
    // A selection edge should go where the hand went, and a press must not wait on the stabilizer.
    this.input.stabilization = 0;
    this.#draftPoints = [];
    this.#draftStart = this.input.position;
    this.#draftMoved = false;
    const state = this.store.get();
    this.#draftMode = this.input.shift ? "add" : this.input.alt ? "subtract" : state.selectMode;
    const point = screenToDocument(this.#view, this.input.position);
    this.#moveFrom = this.#draftMode === "new" && this.#pressMoves(point) ? point : null;
    this.store.set({
      painting: true,
      // Choosing where to select is what the small phone strip is for, so it stays through a press.
      panel: state.panel === "select" && isPhoneLayout() ? "select" : null,
    });
    if (state.selectShape === "wand" && this.#moveFrom === null) this.#wandAt(point);
    return true;
  }

  #draftSamples(samples: readonly Sample[]): void {
    const start = this.#draftStart;
    const { position } = this.input;
    if (start !== null && Math.hypot(position.x - start.x, position.y - start.y) > TAP_SLOP_PX) {
      this.#draftMoved = true;
    }
    if (this.#moveFrom !== null) {
      if (this.#draftMoved) this.#dragOutline(samples.at(-1));
      return;
    }
    const { selectShape } = this.store.get();
    if (selectShape === "wand") return;
    const points = this.#draftPoints;
    for (const { x, y } of samples) {
      if (selectShape !== "lasso") {
        points[0] ??= x;
        points[1] ??= y;
        points[2] = x;
        points[3] = y;
      } else {
        const lastX = points.at(-2);
        const lastY = points.at(-1);
        if (lastX === undefined || lastY === undefined || Math.hypot(x - lastX, y - lastY) >= 1) {
          points.push(x, y);
        }
      }
    }
    if (this.#draftMoved) this.#setDraftPath(pathOf(this.#draftShape()));
  }

  /** The marquee stays on the painting, so moving it can never quietly cut it down. */
  #dragOutline(sample: Sample | undefined): void {
    const from = this.#moveFrom;
    const bounds = this.#selectionBounds;
    if (sample === undefined || from === null || bounds === null) return;
    const { width, height } = this.store.get();
    const x = Math.round(sample.x - from.x);
    const y = Math.round(sample.y - from.y);
    this.#selectionOffset = {
      x: Math.max(-bounds.x, Math.min(width - bounds.x - bounds.width, x)),
      y: Math.max(-bounds.y, Math.min(height - bounds.y - bounds.height, y)),
    };
    this.#notifyOverlay();
  }

  #wandAt(point: Point): void {
    const state = this.store.get();
    const x = Math.floor(point.x);
    const y = Math.floor(point.y);
    if (x < 0 || y < 0 || x >= state.width || y >= state.height) {
      if (this.#draftMode === "new" && state.hasSelection) this.deselect();
      return;
    }
    const layer = state.layers.find(({ id }) => id === state.activeLayerId);
    if (!state.wandAllLayers && (layer === undefined || !layer.shown)) {
      this.notify("This layer is hidden.");
      return;
    }
    this.client.send({
      type: "selection.wand",
      x,
      y,
      tolerance: state.wandTolerance,
      contiguous: state.wandContiguous,
      allLayers: state.wandAllLayers,
      mode: this.#draftMode,
    });
  }

  #draftShape(): number[] {
    const points = this.#draftPoints;
    if (this.store.get().selectShape === "lasso") return points;
    const [x0, y0, x1, y1] = points as [number, number, number, number];
    if (this.store.get().selectShape === "ellipse") return ellipsePolygon(x0, y0, x1, y1);
    return [x0, y0, x1, y0, x1, y1, x0, y1];
  }

  #draftEnd(): void {
    this.store.set({ painting: false });
    const moveFrom = this.#moveFrom;
    this.#moveFrom = null;
    if (moveFrom !== null) {
      const offset = this.#selectionOffset;
      if (this.#draftMoved && offset !== null && (offset.x !== 0 || offset.y !== 0)) {
        // The outline stays where it was dropped until the moved one comes back.
        this.client.send({ type: "selection.move", dx: offset.x, dy: offset.y });
        return;
      }
      this.#selectionOffset = null;
      this.#notifyOverlay();
      if (this.#draftMoved) return;
      if (this.store.get().selectShape === "wand") this.#wandAt(moveFrom);
      else this.deselect();
      return;
    }
    if (this.store.get().selectShape === "wand") return;
    if (!this.#draftMoved) {
      // Tapping away from a selection is how to drop one with no keyboard at hand.
      if (this.#draftMode === "new" && this.store.get().hasSelection) this.deselect();
      return;
    }
    this.client.send({ type: "selection.set", polygon: this.#draftShape(), mode: this.#draftMode });
    this.#draftPoints = [];
  }

  setSelectShape(selectShape: SelectShape): void {
    this.store.set({ selectShape });
  }

  setSelectMode(selectMode: SelectionMode): void {
    this.store.set({ selectMode });
  }

  setWandOptions(
    options: Partial<Pick<StudioState, "wandTolerance" | "wandContiguous" | "wandAllLayers">>,
  ): void {
    this.store.set(options);
  }

  setSelectEdge(selectEdge: number): void {
    this.store.set({ selectEdge });
  }

  /** The route to selecting one color wherever it is on the layer. */
  selectByColor(): void {
    this.settleTransform();
    this.store.set({
      mode: "select",
      selectShape: "wand",
      wandContiguous: false,
      wandAllLayers: false,
    });
    this.notify("Press a color to select it everywhere on this layer.");
  }

  /** Softens, grows, or shrinks the edge by the amount chosen in the options. */
  changeSelectionEdge(change: "feather" | "grow" | "shrink"): void {
    this.settleTransform();
    const { hasSelection, selectEdge } = this.store.get();
    if (!hasSelection) {
      this.notify("Select something first.");
      return;
    }
    this.client.send({ type: "selection.edge", change, amount: selectEdge });
  }

  /** Selects a layer's paint, combined by the mode chosen in the options. */
  selectLayerPaint(id: LayerId = this.store.get().activeLayerId): void {
    this.settleTransform();
    this.client.send({ type: "selection.layer", id, mode: this.store.get().selectMode });
  }

  selectAll(): void {
    this.settleTransform();
    this.client.send({ type: "selection.all" });
  }

  invertSelection(): void {
    this.settleTransform();
    this.client.send({ type: "selection.invert" });
  }

  deselect(): void {
    this.settleTransform();
    this.client.send({ type: "selection.deselect" });
  }

  eraseSelected(): void {
    this.settleTransform();
    if (!this.store.get().hasSelection) {
      this.notify("Select something first, then clear it.");
      return;
    }
    this.#assist.dismiss();
    this.client.send({ type: "selection.erase" });
    this.store.set({ saved: false });
  }

  // Transform

  get transformBox(): TransformBox | null {
    return this.#box;
  }

  #setBox(box: TransformBox): void {
    this.#box = box;
    this.client.send({ type: "transform.update", matrix: boxMatrix(box) });
    this.#notifyOverlay();
  }

  /** Lifts the selection, or the whole layer. Pressing the button again puts it down. */
  async beginTransform(): Promise<void> {
    const state = this.store.get();
    if (state.mode === "transform") {
      this.settleTransform();
      return;
    }
    if (this.#transformStarting || state.painting) return;
    if (state.selectedLayers.length > 1) this.notify("Transform moves only the current layer.");
    this.#transformStarting = true;
    try {
      const frame = await this.client.request("transform.begin", {});
      const { layers, activeLayerId } = this.store.get();
      if (frame === null) {
        const layer = layers.find(({ id }) => id === activeLayerId);
        this.notify(
          layer?.frozen === true
            ? "This layer is locked."
            : layer?.shown === false
              ? "This layer is hidden."
              : state.editingMask
                ? "This mask shows everything, so there is nothing on it to move."
                : state.hasSelection
                  ? "Nothing is painted in the selection on this layer."
                  : "Nothing is painted on this layer.",
        );
        return;
      }
      this.#modeBeforeTransform = state.mode;
      this.#box = boxFromFrame(frame);
      // A suggestion stays out of the way until this is done, as it does during a stroke.
      this.#assist.strokeBegan();
      this.store.set({ mode: "transform", panel: null });
      this.canvas.focus({ preventScroll: true });
      this.#notifyOverlay();
    } catch (error) {
      console.error(error);
      this.notify("Could not start that transform.");
    } finally {
      this.#transformStarting = false;
    }
  }

  /** Commits a transform in progress, if there is one, so that the next thing can happen. */
  settleTransform(): void {
    this.#forgetCrop();
    const box = this.#box;
    if (box === null) return;
    const matrix = boxMatrix(box);
    const moved = !isIdentity(matrix);
    this.client.send({ type: "transform.commit", matrix });
    if (moved) this.store.set({ saved: false });
    this.#leaveTransform(moved);
  }

  cancelTransform(): void {
    if (this.#box === null) return;
    this.client.send({ type: "transform.cancel" });
    this.#leaveTransform(false);
  }

  flipTransform(axis: "x" | "y"): void {
    const box = this.#box;
    if (box === null) return;
    this.#setBox(axis === "x" ? { ...box, scaleX: -box.scaleX } : { ...box, scaleY: -box.scaleY });
  }

  #leaveTransform(edited: boolean): void {
    this.#forgetTransform();
    this.#assist.strokeEnded(edited);
    this.#askForPersistence();
  }

  #forgetTransform(): void {
    if (this.#box === null) return;
    this.#box = null;
    this.#drag = null;
    this.canvas.style.removeProperty("cursor");
    this.store.set({ mode: this.#modeBeforeTransform, painting: false });
    this.#notifyOverlay();
  }

  #dragBegin(): boolean {
    const box = this.#box;
    if (box === null) return false;
    const { position, pointerType } = this.input;
    const radius = pointerType === "touch" ? HANDLE_RADIUS_TOUCH_PX : HANDLE_RADIUS_PX;
    const handle = handleAt(box, this.#view, position, radius);
    if (handle === null) return false;
    this.#press = "drag";
    this.input.stabilization = 0;
    this.#drag = { handle, box, from: null };
    this.store.set({ painting: true, panel: null });
    return true;
  }

  #dragSamples(samples: readonly Sample[]): void {
    const drag = this.#drag;
    const last = samples.at(-1);
    if (drag === null || last === undefined) return;
    drag.from ??= last;
    this.#setBox(dragBox(drag.box, drag.handle, drag.from, last, { shift: this.input.shift }));
  }

  // Crop

  get cropBox(): Rect | null {
    return this.#crop;
  }

  get canvasFrame(): Rect | null {
    return this.#canvasFrame;
  }

  /** Shows where a new canvas would go, for as long as the size dialog is deciding. */
  setCanvasFrame(frame: Rect | null): void {
    this.#canvasFrame = frame;
    this.#notifyOverlay();
  }

  #setCrop(rect: Rect): void {
    this.#crop = rect;
    this.#notifyOverlay();
  }

  /** Crop handles over the canvas. Everything that changes the painting comes after Done. */
  beginCrop(): void {
    this.settleTransform();
    if (this.store.get().painting) return;
    const state = this.store.get();
    const ratio = ratioValue(state.cropRatio, state.width, state.height);
    const whole = { x: 0, y: 0, width: state.width, height: state.height };
    this.#modeBeforeCrop = state.mode;
    this.#crop = fitCropToRatio(whole, ratio, state.width, state.height);
    this.#cropDrag = null;
    this.#assist.strokeBegan();
    this.store.set({ mode: "crop", panel: null });
    this.canvas.focus({ preventScroll: true });
    this.#notifyOverlay();
  }

  cancelCrop(): void {
    if (this.#crop === null) return;
    this.#forgetCrop();
    this.#assist.strokeEnded(false);
  }

  #forgetCrop(): void {
    if (this.#crop === null) return;
    this.#crop = null;
    this.#cropDrag = null;
    this.canvas.style.removeProperty("cursor");
    this.store.set({ mode: this.#modeBeforeCrop, painting: false });
    this.#notifyOverlay();
  }

  /** Cuts the painting to the frame, as one undo step. */
  applyCrop(): void {
    const crop = this.#crop;
    if (crop === null) return;
    const { width, height } = this.store.get();
    this.#forgetCrop();
    this.#assist.strokeEnded(false);
    if (crop.x === 0 && crop.y === 0 && crop.width === width && crop.height === height) return;
    this.#beforeCanvasChange();
    this.client.send({
      type: "canvas.size",
      width: crop.width,
      height: crop.height,
      offsetX: -crop.x,
      offsetY: -crop.y,
    });
    this.store.set({ saved: false });
    this.#askForPersistence();
  }

  setCropRatio(cropRatio: CropRatio): void {
    this.store.set({ cropRatio });
    const crop = this.#crop;
    if (crop === null) return;
    const { width, height } = this.store.get();
    this.#setCrop(fitCropToRatio(crop, ratioValue(cropRatio, width, height), width, height));
  }

  #cropBegin(): boolean {
    const crop = this.#crop;
    if (crop === null) return false;
    const { position, pointerType } = this.input;
    const radius = pointerType === "touch" ? HANDLE_RADIUS_TOUCH_PX : HANDLE_RADIUS_PX;
    const handle = cropHandleAt(crop, this.#view, position, radius);
    this.#press = "crop";
    this.input.stabilization = 0;
    this.#cropDrag = { handle, start: crop, from: null };
    this.store.set({ painting: true, panel: null });
    return true;
  }

  #cropSamples(samples: readonly Sample[]): void {
    const drag = this.#cropDrag;
    const last = samples.at(-1);
    if (drag === null || last === undefined || this.#crop === null) return;
    drag.from ??= last;
    const { width, height, cropRatio } = this.store.get();
    const ratio = this.input.shift
      ? this.#crop.width / this.#crop.height
      : ratioValue(cropRatio, width, height);
    this.#setCrop(dragCrop(drag.start, drag.handle, drag.from, last, width, height, ratio));
  }

  #cropKey(event: KeyboardEvent): boolean {
    if (this.#crop === null) return false;
    if (event.key === "Enter") {
      if (document.activeElement instanceof HTMLButtonElement) return false;
      event.preventDefault();
      this.applyCrop();
      return true;
    }
    if (event.key === "Escape") {
      this.cancelCrop();
      return true;
    }
    return false;
  }

  // Adjustments and canvas size

  /** Asks whether this layer can be changed, saying why not if it cannot. */
  #adjustableLayer(): LayerId | null {
    const { layers, activeLayerId, editingMask } = this.store.get();
    const layer = layers.find(({ id }) => id === activeLayerId);
    if (layer === undefined) return null;
    if (!layer.shown) {
      this.notify(layer.visible ? "This layer is in a hidden group." : "This layer is hidden.");
      return null;
    }
    if (layer.frozen) {
      this.notify(layer.locked ? "This layer is locked." : "This layer is in a locked group.");
      return null;
    }
    if (editingMask) {
      this.notify("Adjustments change color and paint. Pick the layer's picture, not its mask.");
      return null;
    }
    return activeLayerId;
  }

  /** Opens a dialog that shows its change on the canvas until Apply or Cancel. */
  openAdjust(dialog: "adjustHsl" | "adjustLevels" | "adjustBlur"): void {
    this.settleTransform();
    if (this.#adjustableLayer() === null) return;
    if (this.store.get().selectedLayers.length > 1) {
      this.notify("Adjustments change only the current layer.");
    }
    this.store.set({ dialog, panel: null });
  }

  previewAdjustment(adjustment: Adjustment): void {
    const { activeLayerId } = this.store.get();
    this.client.send({
      type: "adjust.preview",
      id: activeLayerId,
      adjustment,
      visible: this.#visibleArea(),
    });
  }

  clearAdjustmentPreview(): void {
    this.client.send({ type: "adjust.clear" });
  }

  /** Makes it real, on the CPU, as one undo step. */
  applyAdjustment(adjustment: Adjustment): void {
    this.settleTransform();
    const id = this.#adjustableLayer();
    this.store.set({ dialog: null });
    if (id === null) return;
    this.#assist.dismiss();
    this.client.send({ type: "layer.adjust", id, adjustment });
    this.store.set({ saved: false });
    this.#askForPersistence();
  }

  adjustHistogram(): Promise<readonly number[]> {
    return this.client.request("adjust.histogram", { id: this.store.get().activeLayerId });
  }

  #validCanvasSize(width: number, height: number): string | null {
    const valid = (side: number) =>
      Number.isInteger(side) && side >= MINIMUM_CROP && side <= MAXIMUM_DOCUMENT_SIDE;
    return valid(width) && valid(height)
      ? null
      : `Width and height must be whole numbers from ${MINIMUM_CROP} to ${MAXIMUM_DOCUMENT_SIDE}.`;
  }

  #beforeCanvasChange(): void {
    this.settleTransform();
    this.clearMarks();
    const { phase } = this.store.get().assist;
    if (phase === "preparing" || phase === "requesting") this.cancelSuggestion();
    else this.#assist.dismiss();
  }

  /** How many layers have paint a canvas at this place would lose. */
  canvasCutOff(rect: Rect): Promise<number> {
    return this.client.request("canvas.cutOff", { rect });
  }

  /** Returns why not, if these are not usable sizes. */
  applyCanvasSize(width: number, height: number, offsetX: number, offsetY: number): string | null {
    const problem = this.#validCanvasSize(width, height);
    if (problem !== null) return problem;
    this.#beforeCanvasChange();
    this.client.send({ type: "canvas.size", width, height, offsetX, offsetY });
    this.store.set({ dialog: null, saved: false });
    this.#askForPersistence();
    return null;
  }

  /** Returns why not, if these are not usable sizes. */
  applyScale(width: number, height: number, smooth: boolean): string | null {
    const problem = this.#validCanvasSize(width, height);
    if (problem !== null) return problem;
    this.#beforeCanvasChange();
    this.client.send({ type: "canvas.scale", width, height, smooth });
    this.store.set({ dialog: null, saved: false });
    this.#askForPersistence();
    return null;
  }

  #setAltHeld(altHeld: boolean): void {
    if (altHeld === this.store.get().altHeld) return;
    if (altHeld) this.canvas.dataset.alt = "true";
    else delete this.canvas.dataset.alt;
    this.store.set({ altHeld });
  }

  #hover(point: Point): void {
    // The key can go down while the window is elsewhere, and the pointer still knows.
    this.#setAltHeld(this.input.alt);
    this.#showOverSelection(point);
    if (this.#crop !== null) {
      this.canvas.style.cursor = this.input.spaceHeld
        ? "grab"
        : cropCursor(cropHandleAt(this.#crop, this.#view, point, HANDLE_RADIUS_PX));
      return;
    }
    const box = this.#box;
    if (box === null) return;
    if (this.input.spaceHeld) {
      this.canvas.style.cursor = "grab";
      return;
    }
    const handle = handleAt(box, this.#view, point, HANDLE_RADIUS_PX);
    this.canvas.style.cursor = handleCursor(box, this.#view, handle);
  }

  /** The cursor promises a drag only where a press would start one. */
  #showOverSelection(point: Point): void {
    const { mode, selectMode } = this.store.get();
    const over =
      mode === "select" &&
      selectMode === "new" &&
      !this.input.shift &&
      !this.input.alt &&
      this.#pressMoves(screenToDocument(this.#view, point));
    if (over) this.canvas.dataset.overSelection = "";
    else delete this.canvas.dataset.overSelection;
  }

  // History and layers

  undo(): void {
    if (this.#crop !== null) {
      this.cancelCrop();
      return;
    }
    // A transform in progress is not in the history yet, so backing out of it is the undo.
    if (this.#box !== null) {
      this.cancelTransform();
      return;
    }
    if (this.store.get().mode === "mark" && this.#marks.length > 0) {
      this.undoMark();
      return;
    }
    this.#assist.dismiss();
    this.client.send({ type: "undo" });
  }

  redo(): void {
    if (this.#box !== null || this.#crop !== null) return;
    this.#assist.dismiss();
    this.client.send({ type: "redo" });
  }

  /** Checked before anything is sent, so a refusal is neither logged nor replayed. */
  #roomFor(more: number): boolean {
    if (this.store.get().layers.length + more <= MAXIMUM_LAYERS) return true;
    this.notify(`A painting can have ${MAXIMUM_LAYERS} layers at most.`);
    return false;
  }

  /** How many layers these are, counting everything inside a group. */
  #countLayers(ids: readonly number[]): number {
    const { groups } = this.store.get();
    let count = 0;
    for (const id of ids) {
      const group = groups.find((candidate) => candidate.id === id);
      count += group === undefined ? 1 : this.#countLayers(group.children);
    }
    return count;
  }

  addLayer(): void {
    if (!this.#roomFor(1)) return;
    this.settleTransform();
    this.client.send({ type: "layer.add" });
  }

  duplicateLayer(id: LayerId): void {
    if (!this.#roomFor(this.#countLayers([id]))) return;
    this.settleTransform();
    this.client.send({ type: "layer.duplicate", id });
  }

  /** The layer below this one in its own group, which is the only thing it can merge with. */
  canMergeDown(id: LayerId): boolean {
    const { layers, root, groups } = this.store.get();
    const layer = layers.find((candidate) => candidate.id === id);
    if (layer === undefined) return false;
    const siblings =
      layer.parent === null
        ? root
        : groups.find(({ id: group }) => group === layer.parent)?.children;
    const below = siblings === undefined ? -1 : siblings.indexOf(id) - 1;
    const sibling = below < 0 ? undefined : siblings?.[below];
    return sibling !== undefined && layers.some(({ id: other }) => other === sibling);
  }

  mergeDown(id: LayerId): void {
    this.settleTransform();
    if (!this.canMergeDown(id)) return;
    const { layers, root, groups } = this.store.get();
    const layer = layers.find((candidate) => candidate.id === id);
    const siblings =
      layer?.parent === null
        ? root
        : groups.find(({ id: group }) => group === layer?.parent)?.children;
    const belowId = siblings?.[(siblings?.indexOf(id) ?? 0) - 1];
    const below = layers.find((candidate) => candidate.id === belowId);
    if (layer?.shown !== true || below?.shown !== true) {
      this.notify("Show both layers to merge them.");
      return;
    }
    this.client.send({ type: "layer.merge", id });
  }

  removeLayer(id: LayerId): void {
    this.settleTransform();
    this.client.send({ type: "layer.remove", id });
  }

  selectLayer(id: LayerId, mask = false): void {
    this.settleTransform();
    this.store.set({ selectedGroup: null });
    this.client.send({ type: "layer.select", id, mask });
  }

  /** Plain clicks pick one layer, Ctrl adds or removes, and Shift takes the whole run. */
  pickLayer(id: LayerId, { toggle = false, range = false } = {}): void {
    const { layers, selectedLayers, activeLayerId } = this.store.get();
    this.store.set({ selectedGroup: null });
    if (range) {
      const a = layers.findIndex((layer) => layer.id === activeLayerId);
      const b = layers.findIndex((layer) => layer.id === id);
      this.store.set({
        selectedLayers: layers.slice(Math.min(a, b), Math.max(a, b) + 1).map((layer) => layer.id),
      });
      return;
    }
    if (toggle) {
      const removing = selectedLayers.includes(id) && selectedLayers.length > 1;
      const next = removing
        ? selectedLayers.filter((other) => other !== id)
        : [...selectedLayers, id];
      this.store.set({ selectedLayers: next });
      if (!removing) this.selectLayer(id);
      else if (id === activeLayerId) this.selectLayer(next[0] as LayerId);
      return;
    }
    this.store.set({ selectedLayers: [id] });
    this.selectLayer(id);
  }

  /** Strokes land on this layer's mask from now on, until the artist picks the paint again. */
  pickMask(id: LayerId): void {
    this.settleTransform();
    this.store.set({ selectedLayers: [id], selectedGroup: null });
    this.client.send({ type: "layer.select", id, mask: true });
  }

  /** Picks a group. Painting stays on the active layer, or moves to the group's top layer. */
  pickGroup(id: GroupId): void {
    const { layers, activeLayerId, groups } = this.store.get();
    const members = this.#layersIn(id);
    const group = groups.find((candidate) => candidate.id === id);
    if (group === undefined) return;
    this.settleTransform();
    this.store.set({ selectedGroup: id });
    const inside = layers.some((layer) => layer.id === activeLayerId && members.includes(layer.id));
    const top = members.at(-1);
    if (!inside && top !== undefined) {
      this.store.set({ selectedLayers: [top] });
      this.client.send({ type: "layer.select", id: top });
    } else {
      this.store.set({ selectedLayers: [activeLayerId] });
    }
  }

  #layersIn(id: GroupId): LayerId[] {
    const { groups, layers } = this.store.get();
    const out: LayerId[] = [];
    const visit = (group: number) => {
      for (const child of groups.find((candidate) => candidate.id === group)?.children ?? []) {
        if (layers.some((layer) => layer.id === child)) out.push(child);
        else visit(child);
      }
    };
    visit(id);
    return out;
  }

  /** Whatever the panel's buttons act on: the picked group, or the picked layers. */
  pickedNodes(): readonly number[] {
    const { selectedGroup, selectedLayers } = this.store.get();
    return selectedGroup !== null ? [selectedGroup] : selectedLayers;
  }

  duplicateLayers(ids: readonly number[]): void {
    if (!this.#roomFor(this.#countLayers(ids))) return;
    this.settleTransform();
    this.client.send({ type: "layers.duplicate", ids });
  }

  /** Where the picked things can move one place up or down, or null if they are at the end. */
  #moveTarget(direction: 1 | -1) {
    const ids = this.pickedNodes();
    const { layers, groups, root } = this.store.get();
    const parentOf = (id: number) =>
      layers.find((layer) => layer.id === id)?.parent ??
      groups.find((group) => group.id === id)?.parent ??
      null;
    const first = ids[0];
    if (first === undefined) return null;
    const parent = parentOf(first);
    const siblingsOf = (group: GroupId | null) =>
      group === null ? root : (groups.find(({ id }) => id === group)?.children ?? []);
    const siblings = siblingsOf(parent);
    const others = siblings.filter((id) => !ids.includes(id));
    const positions = ids.map((id) => siblings.indexOf(id)).filter((at) => at >= 0);
    if (positions.length === 0) return null;
    const edge = direction === 1 ? Math.max(...positions) : Math.min(...positions);
    const neighbor = siblings[edge + direction];
    if (neighbor !== undefined) {
      const at = others.indexOf(neighbor);
      return { parent, index: direction === 1 ? at + 1 : at };
    }
    // At the end of a group, the next step is out of it.
    if (parent === null) return null;
    const outer = groups.find(({ id }) => id === parent)?.parent ?? null;
    const place = siblingsOf(outer)
      .filter((id) => !ids.includes(id))
      .indexOf(parent);
    return { parent: outer, index: direction === 1 ? place + 1 : place };
  }

  canMoveSelection(direction: 1 | -1): boolean {
    return this.#moveTarget(direction) !== null;
  }

  /** Moves whatever is picked one place up or down the list, keeping it together. */
  moveSelection(direction: 1 | -1): void {
    const target = this.#moveTarget(direction);
    if (target !== null) this.placeNodes(this.pickedNodes(), target.parent, target.index);
  }

  /** Moves layers or groups inside a group, or to the top level of the list if `parent` is null. */
  placeNodes(ids: readonly number[], parent: GroupId | null, index: number): void {
    this.settleTransform();
    const { groups } = this.store.get();
    const depthOf = (group: GroupId | null): number => {
      let depth = 0;
      let current = group;
      while (current !== null) {
        depth += 1;
        const found = groups.find(({ id }) => id === current);
        current = found?.parent ?? null;
      }
      return depth;
    };
    const heightOf = (id: number): number => {
      const group = groups.find((candidate) => candidate.id === id);
      return group === undefined ? 0 : 1 + Math.max(0, ...group.children.map(heightOf));
    };
    if (ids.some((id) => depthOf(parent) + heightOf(id) > MAXIMUM_GROUP_DEPTH)) {
      this.notify(`Groups can go ${MAXIMUM_GROUP_DEPTH} deep at most.`);
      return;
    }
    this.client.send({ type: "layers.place", ids, parent, index });
  }

  changeLayers(ids: readonly LayerId[], change: LayerFieldChange): void {
    this.settleTransform();
    this.client.send({ type: "layers.field", ids, change });
  }

  removeLayers(ids: readonly number[]): void {
    this.settleTransform();
    const { layers, groups } = this.store.get();
    const removed = new Set<number>();
    for (const id of ids) {
      if (groups.some((group) => group.id === id)) {
        for (const layer of this.#layersIn(id)) removed.add(layer);
      } else removed.add(id);
    }
    // A painting always keeps one layer, so deleting them all would quietly leave one behind.
    if (removed.size >= layers.length) {
      this.notify("A painting needs at least one layer.");
      return;
    }
    this.client.send({ type: "layers.remove", ids });
  }

  mergeLayers(ids: readonly LayerId[]): void {
    this.settleTransform();
    const { layers } = this.store.get();
    const chosen = layers.filter((layer) => ids.includes(layer.id));
    if (chosen.some((layer) => !layer.shown)) {
      this.notify("Show those layers to merge them.");
      return;
    }
    if (new Set(chosen.map((layer) => layer.parent)).size > 1) {
      this.notify("Those layers are in different groups. Move them together first.");
      return;
    }
    this.client.send({ type: "layers.merge", ids });
  }

  removeEmptyLayers(): void {
    this.settleTransform();
    this.client.send({ type: "layers.clean" });
  }

  whiteToTransparent(id: LayerId): void {
    this.settleTransform();
    this.client.send({ type: "layer.whiteToTransparent", id });
  }

  // Groups

  /** Puts the picked layers into a new group, right where the topmost of them is. */
  newGroup(ids: readonly number[]): void {
    this.settleTransform();
    if (ids.length === 0) return;
    if (ids.length > 1 && !this.#sideBySide(ids)) {
      this.notify("Those layers were not next to each other, so grouping moved them together.");
    }
    this.client.send({ type: "group.create", ids });
  }

  /** Whether these nodes are already one run in the same place in the list. */
  #sideBySide(ids: readonly number[]): boolean {
    const { layers, groups, root } = this.store.get();
    const parents = new Set(
      ids.map(
        (id) =>
          layers.find((layer) => layer.id === id)?.parent ??
          groups.find((group) => group.id === id)?.parent ??
          null,
      ),
    );
    if (parents.size > 1) return false;
    const [parent = null] = parents;
    const siblings =
      parent === null ? root : (groups.find(({ id }) => id === parent)?.children ?? []);
    const positions = ids.map((id) => siblings.indexOf(id)).sort((a, b) => a - b);
    return positions.at(-1) === (positions[0] as number) + positions.length - 1;
  }

  /** Moves layers out of their group, to just above it. */
  moveOutOfGroup(ids: readonly number[]): void {
    this.settleTransform();
    const { layers, groups, root } = this.store.get();
    const parent = layers.find(({ id }) => ids.includes(id))?.parent ?? null;
    if (parent === null) return;
    const group = groups.find(({ id }) => id === parent);
    if (group === undefined) return;
    const outer = group.parent;
    const siblings =
      outer === null ? root : (groups.find(({ id }) => id === outer)?.children ?? []);
    this.placeNodes(ids, outer, siblings.indexOf(parent) + 1);
  }

  changeGroup(id: GroupId, change: GroupFieldChange, gesture: number | null = null): void {
    this.settleTransform();
    this.client.send({ type: "group.field", id, change, gesture });
  }

  setGroupCollapsed(id: GroupId, collapsed: boolean): void {
    this.client.send({ type: "group.collapse", id, collapsed });
  }

  ungroup(id: GroupId): void {
    this.settleTransform();
    const group = this.store.get().groups.find((candidate) => candidate.id === id);
    if (group !== undefined && group.blend !== "pass-through") {
      this.notify("The group's blend mode was left behind when it was ungrouped.");
    }
    this.client.send({ type: "group.ungroup", id });
  }

  mergeGroup(id: GroupId): void {
    this.settleTransform();
    const { layers, groups } = this.store.get();
    const group = groups.find((candidate) => candidate.id === id);
    const members = this.#layersIn(id);
    if (group === undefined) return;
    if (members.length === 0) {
      this.notify("This group has no layers to merge.");
      return;
    }
    if (
      !group.shown ||
      !group.visible ||
      layers.some((layer) => members.includes(layer.id) && !layer.shown)
    ) {
      this.notify("Show everything in the group to merge it.");
      return;
    }
    if (
      group.blend === "pass-through" &&
      layers.some((layer) => members.includes(layer.id) && layer.blend !== "normal")
    ) {
      this.notify("Blend modes that reached below the group now stay inside the merged layer.");
    }
    this.client.send({ type: "group.merge", id });
  }

  // Masks

  #maskable(id: LayerId): LayerInfo | undefined {
    const layer = this.store.get().layers.find((candidate) => candidate.id === id);
    if (layer?.frozen === true) {
      this.notify("This layer is locked.");
      return undefined;
    }
    return layer;
  }

  /** Adds a mask, or a mask of the selection if there is one, and starts painting on it. */
  addMask(id: LayerId): void {
    if (this.#maskable(id) === undefined) return;
    this.settleTransform();
    this.client.send({ type: "mask.add", id });
  }

  removeMask(id: LayerId): void {
    if (this.#maskable(id) === undefined) return;
    this.settleTransform();
    this.client.send({ type: "mask.remove", id });
  }

  applyMask(id: LayerId): void {
    if (this.#maskable(id) === undefined) return;
    this.settleTransform();
    this.client.send({ type: "mask.apply", id });
  }

  invertMask(id: LayerId): void {
    if (this.#maskable(id) === undefined) return;
    this.settleTransform();
    this.client.send({ type: "mask.invert", id });
  }

  setMaskEnabled(id: LayerId, enabled: boolean): void {
    this.settleTransform();
    this.client.send({ type: "mask.enable", id, enabled });
  }

  changeLayer(id: LayerId, change: LayerFieldChange, gesture: number | null = null): void {
    this.settleTransform();
    this.client.send({ type: "layer.field", id, change, gesture });
  }

  /** Identifies one slider drag, so it undoes as one step. */
  beginGesture(): number {
    this.#gesture += 1;
    return this.#gesture;
  }

  // Assist

  /** Saved, because whether someone wants a model around is theirs to decide once. */
  setAssistVisible(assistVisible: boolean): void {
    writeStorage(ASSIST_STORAGE, assistVisible ? "1" : "0");
    if (!assistVisible) {
      this.#leaveMarking();
      if (this.store.get().panel === "settings") this.openPanel(null);
      // Nothing may be sent or paid for once the controls that explain it are gone.
      if (this.store.get().assist.automatic) this.setAutomatic(false);
    }
    this.store.set({ assistVisible });
  }

  /** The way in from a tool button. Without a key there is only one useful next step. */
  openAssist(): void {
    this.setAssistVisible(true);
    if (this.store.get().key === null) this.openPanel("settings");
  }

  requestSuggestion(): void {
    if (this.store.get().key === null) {
      this.openAssist();
      return;
    }
    this.settleTransform();
    // The result is what matters next, so the settings make way for it.
    if (this.store.get().panel === "settings" && this.store.get().key !== null) {
      this.openPanel(null);
    }
    this.#leaveMarking();
    void this.#assist.request();
  }

  acceptSuggestion(): void {
    this.settleTransform();
    if (this.store.get().assist.phase === "ready") {
      // Those directions have been carried out, so leaving them would only repeat them.
      this.clearMarks();
      this.#log("suggestion.accept", {
        id: this.#requestId,
        strength: this.store.get().assist.strength,
      });
      this.store.set({ instruction: "" });
    }
    this.#assist.accept();
  }

  dismissSuggestion(): void {
    if (this.store.get().assist.phase === "ready") {
      this.#log("suggestion.dismiss", { id: this.#requestId });
    }
    this.#assist.dismiss();
  }

  cancelSuggestion(): void {
    this.#log("suggestion.cancel", { id: this.#requestId });
    this.#assist.cancel();
  }

  setStrength(strength: number): void {
    this.#assist.setStrength(strength);
  }

  setSuggestionHidden(hidden: boolean): void {
    this.#assist.setHidden(hidden);
  }

  setInstruction(instruction: string): void {
    this.store.set({ instruction });
  }

  setAssistMode(assistMode: AssistModeId): void {
    this.store.set({ assistMode });
  }

  setAutomatic(automatic: boolean): void {
    this.#assist.setAutomatic(automatic);
  }

  setIdleMs(idleMs: number): void {
    this.#assist.setIdleMs(idleMs);
  }

  #assistReadiness(): string | null {
    if (this.store.get().key === null) {
      this.openPanel("settings");
      return "Connect OpenRouter to get suggestions.";
    }
    return null;
  }

  async #generate(png: ArrayBuffer, signal: AbortSignal) {
    const { key, instruction, assistMode } = this.store.get();
    if (key === null) throw new AssistError("Connect OpenRouter to get suggestions.");
    const model = await this.#resolveModel(signal);
    // Automatic suggestions fire by themselves, so they stay on the cheaper kind of request.
    const transparent = !this.store.get().assist.automatic && canReturnTransparency(model);
    const prompt = buildPrompt(assistMode, instruction, {
      selected: this.store.get().hasSelection,
      markColor: this.#markColor,
      transparent,
      paperName: paperName(this.store.get().paper),
    });
    this.#requestId += 1;
    const id = this.#requestId;
    this.#log("suggestion.request", {
      id,
      instruction,
      mode: assistMode,
      model: model.id,
      prompt,
      transparent,
      automatic: this.store.get().assist.automatic,
      marks: this.#marks.length,
      edit: JSON.stringify(this.#captureEdit),
    });
    this.#rememberTrace(id, png);
    const started = performance.now();
    try {
      const image = await generateImage(
        key,
        model,
        new Uint8Array(png),
        prompt,
        signal,
        transparent,
      );
      const entry = this.#traceImages.get(id);
      if (entry !== undefined) entry.result = image.bytes.slice(0);
      this.#log("suggestion.result", {
        id,
        seconds: (performance.now() - started) / 1000,
        cost: image.cost,
      });
      return image;
    } catch (error) {
      if (!signal.aborted) {
        this.#log("suggestion.failed", {
          id,
          message: error instanceof Error ? error.message : "Unknown failure",
        });
      }
      throw error;
    }
  }

  #rememberTrace(id: number, png: ArrayBuffer): void {
    const { paintingId, documentId } = this.store.get();
    this.#traceImages.set(id, { paintingId, documentId, input: png.slice(0), result: null });
    if (this.#traceImages.size > TRACE_IMAGES) {
      this.#traceImages.delete(this.#traceImages.keys().next().value as number);
    }
  }

  async #resolveModel(signal: AbortSignal): Promise<ImageModel> {
    if (this.store.get().models.length === 0) {
      this.store.set({ models: await listImageModels(signal) });
    }
    const { models, model } = this.store.get();
    const selected = models.find(({ id }) => id === model);
    if (selected === undefined) {
      throw new AssistError("That model is no longer available. Pick another one.");
    }
    return selected;
  }

  // Settings

  openPanel(panel: Panel): void {
    this.store.set({ panel });
    if (panel === "settings") void this.loadModels();
  }

  togglePanel(panel: Exclude<Panel, null>): void {
    this.openPanel(this.store.get().panel === panel ? null : panel);
  }

  async loadModels(): Promise<void> {
    if (this.#modelsLoading || this.store.get().models.length > 0) return;
    this.#modelsLoading = true;
    try {
      this.store.set({ models: await listImageModels(), modelsError: null });
    } catch {
      this.store.set({ modelsError: "Could not load models from OpenRouter." });
    } finally {
      this.#modelsLoading = false;
    }
  }

  setKey(key: string | null): void {
    const value = key === null || key.trim() === "" ? null : key.trim();
    writeStorage(KEY_STORAGE, value);
    this.store.set({ key: value });
    if (value !== null) this.setAssistVisible(true);
  }

  setModel(model: string): void {
    writeStorage(MODEL_STORAGE, model);
    this.store.set({ model });
  }

  // Files

  #download(bytes: ArrayBuffer, type: string, name: string): void {
    const url = URL.createObjectURL(new Blob([bytes], { type }));
    const link = document.createElement("a");
    link.href = url;
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }

  // Sketchbook

  openSketchbook(): void {
    this.settleTransform();
    this.store.set({ dialog: "sketchbook", panel: null });
  }

  listPaintings(): Promise<readonly PaintingEntry[]> {
    return this.client.request("library.list", {});
  }

  /** Asks first when leaving would lose the only copy. Says whether it took care of the error. */
  #askBeforeLosing(error: unknown, retry: () => Promise<void>): boolean {
    if (!(error instanceof Error) || error.name !== UNSAVED) return false;
    this.#pendingLeave = retry;
    this.store.set({ dialog: "unsaved" });
    return true;
  }

  /** Leaves a painting that could not be saved, which the artist has just agreed to lose. */
  async leaveUnsaved(): Promise<void> {
    const leave = this.#pendingLeave;
    this.#pendingLeave = null;
    this.store.set({ dialog: null });
    if (leave === null) return;
    this.client.send({ type: "document.abandon", allowed: true });
    await leave();
    // If that failed for another reason, the next attempt has to ask again.
    this.client.send({ type: "document.abandon", allowed: false });
  }

  async openPainting(id: string): Promise<void> {
    this.store.set({ dialog: null });
    try {
      await this.client.request("library.open", { id });
      this.#assist.reset();
    } catch (error) {
      if (this.#askBeforeLosing(error, () => this.openPainting(id))) return;
      console.error(error);
      this.showAlert("That painting could not be opened.");
    }
  }

  renamePainting(id: string, name: string): Promise<void> {
    const trimmed = name.trim().slice(0, 80);
    if (trimmed === "") return Promise.resolve();
    return this.client.request("library.rename", { id, name: trimmed });
  }

  duplicatePainting(id: string): Promise<void> {
    return this.client.request("library.duplicate", { id });
  }

  async removePainting(id: string): Promise<void> {
    if (id === this.store.get().paintingId) this.#assist.reset();
    await this.client.request("library.remove", { id });
  }

  async downloadPainting(id: string, name: string): Promise<void> {
    try {
      const bytes = await this.client.request("library.download", { id });
      this.#download(bytes, "application/octet-stream", `${fileName(name)}.blossom`);
    } catch (error) {
      console.error(error);
      this.showAlert("Could not download that painting.");
    }
  }

  /** Browsers can clear what they keep, so everything can leave as one file. */
  async backUpAll(): Promise<void> {
    this.notify("Gathering your paintings…", WORKER_NOTICE_MS);
    try {
      const brushes = this.store
        .get()
        .customBrushes.map(({ name, profile }) => ({ name, text: encodeBrushFile(name, profile) }));
      const { bytes, skipped } = await this.client.request("library.backup", { brushes });
      this.#download(bytes, "application/zip", "blossom-sketchbook.zip");
      if (skipped.length === 0) this.notify("Backup downloaded.");
      else {
        this.showAlert(
          `The backup is missing ${skipped.join(", ")}. Try downloading each of those from its own menu.`,
        );
      }
    } catch (error) {
      console.error(error);
      this.showAlert("Could not make that backup. Your paintings are unchanged.");
    }
  }

  openNewDialog(): void {
    this.settleTransform();
    this.store.set({ dialog: "new", panel: null });
  }

  closeDialog(): void {
    const result = this.store.get().timelapseResult;
    if (result !== null) {
      URL.revokeObjectURL(result.url);
      this.store.set({ timelapseResult: null });
    }
    this.store.set({ dialog: null });
  }

  setColorDockOpen(colorDockOpen: boolean): void {
    this.store.set({ colorDockOpen });
  }

  layersAt(point: Point): Promise<readonly LayerId[]> {
    return this.client.request("layers.at", point);
  }

  previewPaper(paper: Paper | undefined): void {
    this.client.send({ type: "paper.preview", paper });
  }

  /** A small copy of what would be exported, drawn the same way as the file itself. */
  exportPreview(background: Paper | undefined): Promise<ArrayBuffer> {
    return this.client.request("file.export", {
      maxSide: 720,
      ...(background === undefined ? {} : { background }),
    });
  }

  async exportPngAs(name: string, background: Paper | undefined, scale: number): Promise<void> {
    this.settleTransform();
    this.store.set({ dialog: null });
    try {
      const bytes = await this.client.request("file.export", {
        scale,
        ...(background === undefined ? {} : { background }),
      });
      this.#download(bytes, "image/png", `${fileName(name)}.png`);
      this.notify("Exported.");
      const clear = (background === undefined ? this.store.get().paper : background) === null;
      this.#log("file.export", { format: clear ? "transparent PNG" : "PNG" });
    } catch (error) {
      console.error(error);
      this.showAlert("Could not export this painting.");
    }
  }

  async exportPsdAs(name: string): Promise<void> {
    this.settleTransform();
    this.store.set({ dialog: null });
    try {
      const bytes = await this.client.request("file.exportPsd", {});
      this.#download(bytes, "image/vnd.adobe.photoshop", `${fileName(name)}.psd`);
      this.notify("Exported.");
    } catch (error) {
      console.error(error);
      const missing = error instanceof Error && error.name === PART_MISSING;
      this.showAlert(missing ? error.message : "Could not export this painting.");
    }
  }

  /** Without history the file holds the finished painting, and none of how it was made. */
  async exportProjectAs(name: string, history: boolean): Promise<boolean> {
    this.settleTransform();
    this.store.set({ dialog: null });
    try {
      const bytes = await this.client.request("file.save", { history });
      this.#download(bytes, "application/octet-stream", `${fileName(name)}.blossom`);
      this.notify("Exported.");
      return true;
    } catch (error) {
      console.error(error);
      this.showAlert("Could not save this painting. Your work is still here, so try again.");
      return false;
    }
  }

  /** Saves the only copy as a file, then offers to carry on with what it interrupted. */
  async rescueUnsaved(): Promise<void> {
    const saved = await this.exportProjectAs(this.store.get().paintingName, true);
    if (saved && this.#pendingLeave !== null) this.store.set({ dialog: "rescued" });
  }

  /** Returns a reason if those are not usable sizes. The dialog that calls this has warned already. */
  newDocument(
    width: number,
    height: number,
    paper: Paper = WHITE_PAPER,
    record = true,
  ): string | null {
    const valid = (side: number) =>
      Number.isInteger(side) && side >= MINIMUM_DOCUMENT_SIDE && side <= MAXIMUM_DOCUMENT_SIDE;
    if (!valid(width) || !valid(height)) {
      return `Width and height must be whole numbers from ${MINIMUM_DOCUMENT_SIDE} to ${MAXIMUM_DOCUMENT_SIDE}.`;
    }
    this.settleTransform();
    const begin = () => {
      this.#assist.reset();
      this.client.send({ type: "document.new", width, height, paper, record });
      this.store.set({ dialog: null, instruction: "" });
      return Promise.resolve();
    };
    if (this.store.get().storageFailed) {
      void this.client.request("document.settle", {}).then((safe) => {
        if (safe) return begin();
        this.#pendingLeave = begin;
        this.store.set({ dialog: "unsaved" });
        return undefined;
      });
    } else void begin();
    return null;
  }

  /** Looks at the file first, so nothing asks to be replaced by something that cannot open. */
  async openFile(file: File): Promise<void> {
    if (/\.zip$/i.test(file.name)) {
      await this.#restore(file);
      return;
    }
    if (file.type.startsWith("image/") && !/\.(psd|blossom)$/i.test(file.name)) {
      await this.startFromImage(file);
      return;
    }
    const start = new Uint8Array(await file.slice(0, 4).arrayBuffer());
    const psd = String.fromCharCode(...start) === "8BPS";
    const zip = start[0] === 0x50 && start[1] === 0x4b;
    if (file.name.toLowerCase().endsWith(".psd") ? !psd : !zip) {
      this.showAlert("That file is not a painting Blossom can open.");
      return;
    }
    await this.#open(file);
  }

  async #open(file: File): Promise<void> {
    this.settleTransform();
    try {
      const project = await file.arrayBuffer();
      this.#openedName = file.name.slice(0, 80);
      const name = baseName(file.name);
      if (file.name.toLowerCase().endsWith(".psd")) {
        const notes = await this.client.request("file.openPsd", { project, name }, [project]);
        if (notes.length > 0) this.showAlert(`Opened, but ${notes.join(", and ")}.`);
      } else {
        await this.client.request("file.open", { project, name }, [project]);
      }
      // Only now, so a file that would not open cannot cost a suggestion already paid for.
      this.#assist.reset();
    } catch (error) {
      this.#openedName = "";
      if (this.#askBeforeLosing(error, () => this.#open(file))) return;
      console.error(error);
      const explained =
        error instanceof Error &&
        ["TooLarge", "ProjectFileError", PART_MISSING].includes(error.name);
      this.showAlert(explained ? error.message : "That file is not a painting Blossom can open.");
    }
  }

  /** Begins a new painting the size of an image, with the image as its first layer. */
  async startFromImage(file: File): Promise<void> {
    this.settleTransform();
    this.store.set({ dialog: null });
    try {
      const image = await file.arrayBuffer();
      await this.client.request("file.startFromImage", { image, name: baseName(file.name) }, [
        image,
      ]);
      this.#assist.reset();
    } catch (error) {
      if (this.#askBeforeLosing(error, () => this.startFromImage(file))) return;
      console.error(error);
      this.showAlert("Could not open that image.");
    }
  }

  async #restore(file: File): Promise<void> {
    try {
      const backup = await file.arrayBuffer();
      const { restored, skipped, brushes } = await this.client.request(
        "library.restore",
        { backup },
        [backup],
      );
      const added = this.#addBrushes(brushes);
      const done = `Restored ${counted(restored, "painting")}${
        added === 0 ? "" : ` and ${counted(added, "brush", "brushes")}`
      }.`;
      if (skipped.length > 0) {
        this.showAlert(`${done} Could not restore ${skipped.join(", ")}. Keep the backup file.`);
      } else if (restored === 0 && brushes.length === 0) {
        this.showAlert("There were no paintings in that file.");
      } else this.notify(done);
      this.store.set({ libraryVersion: this.store.get().libraryVersion + 1 });
    } catch (error) {
      console.error(error);
      this.showAlert("That backup could not be read.");
    }
  }

  #listenForDrops(): void {
    const carriesFiles = (event: DragEvent) => event.dataTransfer?.types.includes("Files") === true;
    window.addEventListener("dragover", (event) => {
      if (!carriesFiles(event)) return;
      event.preventDefault();
      if (!this.store.get().dropping) this.store.set({ dropping: true });
    });
    window.addEventListener("dragleave", (event) => {
      if (event.relatedTarget === null) this.store.set({ dropping: false });
    });
    window.addEventListener("drop", (event) => {
      if (!carriesFiles(event)) return;
      event.preventDefault();
      this.store.set({ dropping: false });
      const file = event.dataTransfer?.files[0];
      if (file === undefined) return;
      if (/\.blossombrush$/i.test(file.name)) void this.importBrush(file);
      else if (/\.(blossom|psd|zip)$/i.test(file.name)) void this.openFile(file);
      else if (file.type.startsWith("image/")) {
        // A blank sheet has nothing to add a layer to, so the image becomes the painting.
        if (this.store.get().empty) void this.startFromImage(file);
        else void this.importImage(file);
      } else this.showAlert("Blossom can open paintings, PSD files, and images.");
    });
  }

  setPaper(paper: Paper): void {
    this.settleTransform();
    this.#assist.dismiss();
    this.client.send({ type: "paper", paper });
    this.store.set({ dialog: null, saved: false });
  }

  openDialog(dialog: DialogKind): void {
    this.settleTransform();
    this.store.set({ dialog, panel: null });
  }

  async importImage(file: File): Promise<void> {
    this.settleTransform();
    try {
      const image = await file.arrayBuffer();
      await this.client.request("file.import", { image, name: file.name.slice(0, 80) }, [image]);
      this.#log("file.import", { name: file.name.slice(0, 80) });
    } catch (error) {
      console.error(error);
      this.showAlert("Could not open that image.");
    }
  }

  historyInfo(): Promise<HistoryInfo | null> {
    return this.client.request("history.info", {});
  }

  /** Runs in its own worker, so that painting carries on while the video is made. */
  async exportTimelapse(seconds: number | null): Promise<void> {
    if (this.#timelapseWorker !== null) return;
    this.store.set({ timelapseProgress: 0, dialog: null });
    try {
      await this.client.request("history.flush", {});
    } catch (error) {
      console.error(error);
      this.store.set({ timelapseProgress: null });
      this.showAlert("Could not make that video.");
      return;
    }
    const worker = new Worker(new URL("../worker/timelapse.worker.ts", import.meta.url), {
      type: "module",
    });
    this.#timelapseWorker = worker;
    const finish = (message: string | null) => {
      worker.terminate();
      this.#timelapseWorker = null;
      this.store.set({ timelapseProgress: null });
      if (message !== null) this.notify(message, WORKER_NOTICE_MS);
    };
    worker.onmessage = (event: MessageEvent<TimelapseMessage>) => {
      const message = event.data;
      if (message.type === "progress") this.store.set({ timelapseProgress: message.value });
      else if (message.type === "failed") finish(message.message);
      else if (message.type === "done") {
        const url = URL.createObjectURL(new Blob([message.bytes], { type: message.mime }));
        const name = `${fileName(this.store.get().paintingName)} timelapse.${message.extension}`;
        this.store.set({ timelapseResult: { url, name }, dialog: "timelapseReady" });
        this.#log("file.export", { format: "timelapse" });
        finish(null);
      }
    };
    worker.onerror = () => {
      const started = this.store.get().timelapseProgress !== 0;
      finish(started ? "Could not make that video." : null);
      if (!started) this.showAlert(PART_MISSING_MESSAGE);
    };
    worker.postMessage({ job: "export", seconds, paintingId: this.store.get().paintingId });
  }

  cancelTimelapse(): void {
    this.#timelapseWorker?.terminate();
    this.#timelapseWorker = null;
    this.store.set({ timelapseProgress: null });
  }

  /** Happens by itself, and only after an enormous session. */
  collapseHistory(): void {
    if (this.#collapsing) return;
    this.#collapsing = true;
    const worker = new Worker(new URL("../worker/timelapse.worker.ts", import.meta.url), {
      type: "module",
    });
    const finish = () => {
      worker.terminate();
      this.#collapsing = false;
    };
    worker.onmessage = (event: MessageEvent<TimelapseMessage>) => {
      const message = event.data;
      if (message.type === "collapsed") {
        if (message.result !== null) {
          void this.client.request("history.applyCollapse", message.result, [message.result.base]);
        }
        finish();
      } else if (message.type === "failed") finish();
    };
    worker.onerror = finish;
    worker.postMessage({ job: "collapse", paintingId: this.store.get().paintingId });
  }

  setHistoryEnabled(enabled: boolean): Promise<void> {
    return this.client.request("history.setEnabled", { enabled });
  }

  setHistoryPaused(paused: boolean): Promise<void> {
    return this.client.request("history.setPaused", { paused });
  }

  /** Pictures of the painting through its making, delivered as they are ready. Returns a stop. */
  startFilmstrip(frames: number, onFrame: (index: number, png: ArrayBuffer) => void): () => void {
    let worker: Worker | null = null;
    let stopped = false;
    void this.client.request("history.flush", {}).then(() => {
      if (stopped) return;
      const running = new Worker(new URL("../worker/timelapse.worker.ts", import.meta.url), {
        type: "module",
      });
      worker = running;
      running.onmessage = (event: MessageEvent<FilmMessage>) => {
        if (event.data.type === "film.frame") onFrame(event.data.index, event.data.png);
        else running.terminate();
      };
      running.postMessage({
        job: "filmstrip",
        frames,
        paintingId: this.store.get().paintingId,
      });
    });
    return () => {
      stopped = true;
      worker?.terminate();
    };
  }

  // History

  #log(kind: string, detail: JournalEntry["detail"]): void {
    this.client.send({ type: "journal.append", entries: [{ at: Date.now(), kind, detail }] });
  }

  #layerName(id: LayerId): string {
    return this.store.get().layers.find((layer) => layer.id === id)?.name ?? "";
  }

  #groupName(id: GroupId): string {
    return this.store.get().groups.find((group) => group.id === id)?.name ?? "";
  }

  /** Every edit passes through here on its way to the worker, so none can be forgotten. */
  #logCommand(command: Command): void {
    const active = this.store.get().activeLayerId;
    const layerAction = (action: string, layer: string) => this.#log("layer", { action, layer });
    switch (command.type) {
      case "stroke.begin":
        this.#strokeSettings = command.settings;
        break;
      case "stroke.end": {
        const settings = this.#strokeSettings;
        if (settings === null) break;
        this.#log("stroke", {
          tool: settings.tool,
          brush: settings.tool === "smudge" ? "Smudge" : this.brushById(settings.brush).name,
          color: rgbToHex(...settings.color),
          size: settings.size,
          opacity: settings.opacity,
          layer: this.#layerName(active),
        });
        break;
      }
      case "fill":
        this.#log("fill", {
          color: rgbToHex(...command.color),
          tolerance: command.tolerance,
          expand: command.expand,
          allLayers: command.allLayers,
          layer: this.#layerName(active),
        });
        break;
      case "transform.commit":
        this.#log("transform", { layer: this.#layerName(active) });
        break;
      case "undo":
      case "redo":
        this.#log(command.type, {});
        break;
      case "selection.set":
        this.#log("selection", { action: command.mode });
        break;
      case "selection.all":
      case "selection.invert":
      case "selection.deselect":
      case "selection.erase":
        this.#log("selection", { action: command.type.slice("selection.".length) });
        break;
      case "selection.wand":
        this.#log("selection", {
          action: command.contiguous ? "wand" : "color",
          tolerance: command.tolerance,
          allLayers: command.allLayers,
        });
        break;
      case "selection.layer":
        this.#log("selection", { action: "layer", layer: this.#layerName(command.id) });
        break;
      case "selection.move":
        this.#log("selection", { action: "move", dx: command.dx, dy: command.dy });
        break;
      case "selection.edge":
        this.#log("selection", { action: command.change, amount: command.amount });
        break;
      case "document.new":
        this.#log("document.new", {
          width: command.width,
          height: command.height,
          background: paperName(command.paper),
        });
        break;
      case "paper":
        this.#log("background", { background: paperName(command.paper) });
        break;
      case "layer.add":
        layerAction("added", "");
        break;
      case "layer.remove":
        layerAction("deleted", this.#layerName(command.id));
        break;
      case "layer.duplicate":
        layerAction("duplicated", this.#layerName(command.id));
        break;
      case "layer.merge":
        layerAction("merged down", this.#layerName(command.id));
        break;
      case "layer.whiteToTransparent":
        layerAction("made white transparent", this.#layerName(command.id));
        break;
      case "layer.adjust":
        this.#log("adjust", { kind: command.adjustment.kind, layer: this.#layerName(command.id) });
        break;
      case "canvas.size":
      case "canvas.scale":
        this.#log("canvas", {
          action: command.type === "canvas.scale" ? "scale" : "size",
          width: command.width,
          height: command.height,
        });
        break;
      case "layer.field":
        if (command.gesture === null) {
          layerAction(`changed ${command.change.field}`, this.#layerName(command.id));
        }
        break;
      case "layers.place":
        layerAction("rearranged", `${command.ids.length} layers`);
        break;
      case "group.create":
        layerAction("grouped", `${command.ids.length} layers`);
        break;
      case "group.field":
        if (command.gesture === null) {
          layerAction(`changed group ${command.change.field}`, this.#groupName(command.id));
        }
        break;
      case "group.ungroup":
        layerAction("ungrouped", this.#groupName(command.id));
        break;
      case "group.merge":
        layerAction("merged group", this.#groupName(command.id));
        break;
      case "mask.add":
        layerAction("added a mask", this.#layerName(command.id));
        break;
      case "mask.remove":
        layerAction("deleted the mask", this.#layerName(command.id));
        break;
      case "mask.apply":
        layerAction("applied the mask", this.#layerName(command.id));
        break;
      case "mask.invert":
        layerAction("inverted the mask", this.#layerName(command.id));
        break;
      case "mask.enable":
        layerAction(
          command.enabled ? "turned the mask on" : "turned the mask off",
          this.#layerName(command.id),
        );
        break;
      case "layers.field":
        layerAction(`changed ${command.change.field}`, `${command.ids.length} layers`);
        break;
      case "layers.remove":
        layerAction("deleted", `${command.ids.length} layers`);
        break;
      case "layers.merge":
        layerAction("merged", `${command.ids.length} layers`);
        break;
      case "layers.duplicate":
        layerAction("duplicated", `${command.ids.length} layers`);
        break;
      case "layers.clean":
        layerAction("removed empty layers", "");
        break;
      default:
        break;
    }
  }

  readJournal(): Promise<readonly JournalEntry[]> {
    return this.client.request("journal.get", {});
  }

  openHistory(): void {
    this.store.set({ dialog: "history", panel: null });
  }

  /** A zip of what happened and what the model saw, for retracing a painting or debugging it. */
  async exportTrace(): Promise<void> {
    try {
      const entries = await this.readJournal();
      const { width, height, layers, model, assistMode, paintingId, documentId } = this.store.get();
      const manifest = {
        format: "blossom-trace",
        version: 1,
        exportedAt: new Date().toISOString(),
        userAgent: navigator.userAgent,
        document: { width, height, layers },
        settings: { model, assistMode },
        entries,
      };
      const files: Record<string, Uint8Array> = {
        "trace.json": strToU8(JSON.stringify(manifest, null, 1)),
      };
      for (const [id, images] of this.#traceImages) {
        // A painting with nowhere to be kept has no id, and one opened again has a new document.
        const same =
          images.documentId === documentId ||
          (paintingId !== "" && images.paintingId === paintingId);
        if (!same) continue;
        files[`images/${id}-sent.png`] = new Uint8Array(images.input);
        if (images.result !== null)
          files[`images/${id}-result.png`] = new Uint8Array(images.result);
      }
      const zipped = zipSync(files, { level: 1 });
      this.#download(zipped.buffer as ArrayBuffer, "application/zip", "blossom-trace.zip");
    } catch (error) {
      console.error(error);
      this.showAlert("Could not export the trace.");
    }
  }

  showAlert(alert: string): void {
    this.store.set({ alert });
  }

  dismissAlert(): void {
    this.store.set({ alert: null });
  }

  notify(notice: string, duration = NOTICE_MS): void {
    this.store.set({ notice });
    if (this.#noticeTimer !== null) clearTimeout(this.#noticeTimer);
    this.#noticeTimer = setTimeout(() => this.store.set({ notice: null }), duration);
  }

  // Keyboard

  #typing(): boolean {
    const element = document.activeElement;
    if (!(element instanceof HTMLElement)) return false;
    if (element instanceof HTMLTextAreaElement || element.isContentEditable) return true;
    return (
      element instanceof HTMLInputElement &&
      !["range", "color", "button", "checkbox"].includes(element.type)
    );
  }

  #onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === "Shift") this.#shiftHeld = true;
    if (event.code === "Space" && !this.#typing()) {
      this.input.spaceHeld = true;
      this.canvas.dataset.pan = "true";
    }
    if (event.key === "Alt" && !this.#typing()) {
      // Without this, letting go of Alt on Windows moves focus to the browser's own menu.
      event.preventDefault();
      if (!this.store.get().painting) this.#setAltHeld(true);
    }
    if (this.#typing()) {
      if (event.key === "Escape") this.store.set({ panel: null });
      return;
    }
    // A menu or dialog handles its own keys, and nothing behind it should react.
    if (this.store.get().menu !== null || this.store.get().dialog !== null) return;

    const command = event.ctrlKey || event.metaKey;
    const key = shortcutKey(event);
    if (command && key === "z") {
      event.preventDefault();
      if (event.shiftKey) this.redo();
      else this.undo();
      return;
    }
    if (command && key === "y") {
      event.preventDefault();
      this.redo();
      return;
    }
    if (command && key === "s") {
      event.preventDefault();
      if (event.shiftKey) this.openDialog("export");
      else if (this.store.get().storageFailed) this.openDialog("export");
      else this.notify("Every stroke is already saved in your Sketchbook.");
      return;
    }
    if (command && key === "a") {
      event.preventDefault();
      this.selectAll();
      return;
    }
    if (command && key === "d") {
      event.preventDefault();
      this.deselect();
      return;
    }
    if (command && key === "i") {
      event.preventDefault();
      this.invertSelection();
      return;
    }
    if (command && key === "g" && this.store.get().assistVisible) {
      // Costs money, so it takes more than one stray letter.
      event.preventDefault();
      this.requestSuggestion();
      return;
    }
    if (command && (key === "=" || key === "+" || key === "-")) {
      event.preventDefault();
      this.zoomBy(key === "-" ? 1 / ZOOM_STEP : ZOOM_STEP);
      return;
    }
    if (command && (key === "c" || key === "x")) {
      event.preventDefault();
      void this.copy(key === "x");
      return;
    }
    // Some Mac keyboards need Option to type a bracket.
    if (command || (event.altKey && key !== "[" && key !== "]")) return;
    if (this.#cropKey(event)) return;
    if (this.#box !== null && this.#transformKey(event)) return;
    if (event.shiftKey && key === "m") {
      this.toggleMirror();
      return;
    }
    if (event.shiftKey && key === "v") {
      this.toggleValueCheck();
      return;
    }

    // Tab and Escape belong to the suggestion only while the canvas has focus.
    const canvasFocused =
      document.activeElement === this.canvas || document.activeElement === document.body;
    const { phase } = this.store.get().assist;
    if (phase === "ready" && key === "h" && !command) {
      this.setSuggestionHidden(!this.store.get().assist.hidden);
      return;
    }
    if (canvasFocused && phase === "ready" && event.key === "Tab") {
      event.preventDefault();
      this.acceptSuggestion();
      return;
    }
    if (event.key === "Escape") {
      const { mode } = this.store.get();
      if (this.store.get().sizeArmed) this.#disarmSizeDrag();
      else if (mode === "mark") this.pickMark();
      else if (mode === "fill") this.pickFill();
      else if (mode === "hand") this.toggleHandTool();
      else if (phase === "requesting" || phase === "preparing") this.cancelSuggestion();
      else if (phase === "ready" || phase === "failed") this.dismissSuggestion();
      else if (this.store.get().hasSelection) this.deselect();
      else this.store.set({ panel: null });
      return;
    }
    const { size } = this.store.get();
    if (key === "b") this.selectTool("paint");
    else if (key === "e") this.selectTool("erase");
    else if (key === "s") this.selectTool("smudge");
    else if (key === "l") this.pickSelect();
    else if (key === "w") this.pickWand();
    else if (key === "i") this.pickColor();
    else if (key === "t") void this.beginTransform();
    else if (key === "c") this.beginCrop();
    else if (event.key === "Delete" || event.key === "Backspace") this.eraseSelected();
    else if (key === "h") this.toggleHandTool();
    else if (key === "r") this.resetRotation();
    else if (key === "m" && this.store.get().assistVisible) this.pickMark();
    else if (key === "f") this.pickFill();
    else if (key === "x") this.swapColors();
    else if (key === "d") this.resetColors();
    else if (key === "0") this.fit();
    else if (key === "[") this.#applySize(Math.max(1, Math.round(size * 0.85)));
    else if (key === "]") this.#applySize(Math.min(SIZE_LIMIT, Math.round(size * 1.15) + 1));
  };

  /** Returns whether the key belonged to the transform. */
  #transformKey(event: KeyboardEvent): boolean {
    const box = this.#box;
    if (box === null) return false;
    const element = document.activeElement;
    // A focused button or slider has its own use for these keys.
    if (event.key === "Enter") {
      if (element instanceof HTMLButtonElement) return false;
      event.preventDefault();
      this.settleTransform();
      return true;
    }
    if (event.key === "Escape") {
      this.cancelTransform();
      return true;
    }
    if (event.key === "Tab") return false;
    const step = event.shiftKey ? NUDGE_LARGE_PX : 1;
    const nudge = {
      ArrowLeft: [-step, 0],
      ArrowRight: [step, 0],
      ArrowUp: [0, -step],
      ArrowDown: [0, step],
    }[event.key];
    if (nudge === undefined || element instanceof HTMLInputElement) return false;
    if (element instanceof HTMLSelectElement) return false;
    event.preventDefault();
    this.#setBox({ ...box, x: box.x + (nudge[0] as number), y: box.y + (nudge[1] as number) });
    return true;
  }

  #onKeyUp = (event: KeyboardEvent): void => {
    if (event.key === "Shift") this.#shiftHeld = false;
    if (event.key === "Alt") {
      event.preventDefault();
      this.#setAltHeld(false);
    }
    if (event.code === "Space") {
      this.input.spaceHeld = false;
      delete this.canvas.dataset.pan;
    }
  };
}
