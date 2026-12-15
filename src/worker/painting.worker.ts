import {
  buildModelImage,
  buildProposalPixels,
  assertCompatibleResult,
  editPixels,
  fitsLocalCrop,
  planCrop,
  planViewCrop,
} from "../assist/regions";
import { chooseGuideColor, drawGuides, guideBounds } from "../assist/guides";
import { buildMatte } from "../assist/matte";
import { intersectRect, unionRect, type Rect } from "../engine/geometry";
import { premultiply } from "../engine/image";
import type { Rgb } from "../engine/brush";
import { lightnessHistogram, previewBlur, type Adjustment } from "../engine/adjust";
import { hasPaintOutside } from "../engine/resample";
import {
  Painting,
  WHITE_PAPER,
  type AdjustPreview,
  type LayerId,
  type Paper,
} from "../engine/painting";
import { clipToSelection, coverageAt, selectionOutline, type Selection } from "../engine/selection";
import type { Affine, Raster } from "../engine/transform";
import {
  ArchiveWriter,
  decodeProjectFile,
  encodeProjectFile,
  MAXIMUM_DOCUMENT_SIDE,
  MAXIMUM_LAYERS_READ,
  type DocumentSnapshot,
} from "../engine/project-file";
import { unzipSync } from "fflate";
import { buildMaskThumbnail, buildThumbnail } from "../engine/thumbnail";
import { TILE_SIZE, tileKey, tilesFromImage, type Tile, type TileMap } from "../engine/tiles";
import type { View } from "../input/view";
import { applyEdit, isEdit, quantizeSamples, type Edit } from "../engine/edit-log";
import { HistoryRecorder, replayHistory } from "./history";
import { Presenter } from "./presenter";
import { BRUSH_FILE_EXTENSION, BRUSH_FILE_MAXIMUM_BYTES } from "../engine/brush-profile";
import {
  PART_MISSING,
  PART_MISSING_MESSAGE,
  UNSAVED,
  type Command,
  type RequestMessage,
  type Requests,
  type WorkerEvent,
} from "./protocol";
import { Library, type PaintingStore } from "./storage";

interface WorkerScope {
  onmessage: ((event: MessageEvent<Command | RequestMessage>) => void) | null;
  postMessage(message: WorkerEvent, transfer?: Transferable[]): void;
  requestAnimationFrame?: (callback: () => void) => number;
}

const scope = globalThis as unknown as WorkerScope;

const LOSE_CONTEXT = "WEBGL_lose_context";
/** Long enough to group a burst of edits, short enough that a crash loses almost nothing. */
const SAVE_DELAY_MS = 100;
const SAVE_RETRY_MS = 5000;
const THUMBNAIL_DELAY_MS = 200;
const THUMBNAIL_BOX = 96;
const COVER_BOX = 480;
const COVER_DELAY_MS = 4000;
const UNTITLED = "Untitled";
/** One file has to fit in memory, and browsers stop a little above this. */
const BACKUP_MAXIMUM_BYTES = 1.8 * 1024 ** 3;
const NOT_KEPT = "Paintings are not being kept in this browser.";

let painting: Painting | null = null;
let undoBytes = 0;
/** Something is in the journal that no edit will save. */
let journalWaiting = false;
let abandoned = false;
let canvas: OffscreenCanvas | null = null;
let gl: WebGL2RenderingContext | null = null;
let presenter: Presenter | null = null;
let library: Library | null = null;
let store: PaintingStore | null = null;
let paintingId = "";
let paintingName = UNTITLED;
let coverRevision = -1;
/** A paper being tried. Undefined means the painting's own. */
let previewPaper: Paper | undefined;
/** How the screen shows the painting. Outlives paintings, and never touches them. */
let display = { valueCheck: false, dim: false };
let lastCoverAt = 0;
let documentId = 0;
let view: View = { x: 0, y: 0, zoom: 1, rotation: 0 };
let screenWidth = 1;
let screenHeight = 1;
let pixelRatio = 1;
let dirty: Rect | null = null;
let needsDraw = false;
let frameScheduled = false;
let contextLost = false;
let contextLoser: WEBGL_lose_context | null = null;
let generation = 0;
/** A request begun before the canvas changed cannot be placed on it, even after undoing back. */
let staleGeneration = -1;
/** What a request saw, so its result is judged and clipped by that, whatever has happened since. */
let captured: {
  generation: number;
  pixels: Uint8ClampedArray;
  selection: Selection | null;
} | null = null;
/** The newest transform waiting for a frame. Older ones would only be drawn to be replaced. */
let pendingTransform: Affine | null = null;
/** The adjustment being tried, which only the display sees. */
let adjustTarget: {
  readonly id: LayerId;
  readonly adjustment: Adjustment;
  readonly visible: Rect;
} | null = null;
let adjustPending = false;
let adjustBlur: AdjustPreview | null = null;
/** Preview tiles are rewritten each frame, the same way a transform's are. */
const adjustScratch = new Map<number, Tile>();
let publishedSelection: Selection | null = null;
/** Outlives the painting, so a piece of one can be pasted into the next. */
let clipboard: (Raster & { readonly from: number; readonly fromId: string }) | null = null;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
let saving: Promise<void> = Promise.resolve();
let saveFailing = false;
let thumbnailTimer: ReturnType<typeof setTimeout> | null = null;
/** What each thumbnail last showed. Committed tiles never change, so identity is enough. */
const thumbnailTiles = new Map<number, TileMap>();
/** Counts edits, so a save knows whether another edit arrived while it was writing. */
let revision = 0;
let savedRevision = 0;
/** Set when the painting just opened had folders, and its log has yet to hear they became groups. */
let migratedFrom: number | null = null;
/** Messages that arrive while the saved painting loads wait here, in order. */
let waiting: (Command | RequestMessage)[] | null = [];
const timing = { frames: 0, worstMs: 0, totalMs: 0, batches: 0, worstBatchMs: 0, batchMs: 0 };

function post(event: WorkerEvent, transfer?: Transferable[]): void {
  scope.postMessage(event, transfer);
}

function publishSelection(): void {
  if (painting === null) return;
  const { selection } = painting;
  publishedSelection = selection;
  post({
    type: "selection",
    bounds: selection?.bounds ?? null,
    path: selection === null ? "" : selectionOutline(selection),
  });
}

function publishState(): void {
  if (painting === null) return;
  if (painting.selection !== publishedSelection) publishSelection();
  post({
    type: "state",
    state: {
      documentId,
      paintingId,
      paintingName,
      width: painting.width,
      height: painting.height,
      empty: painting.layers.every(({ tiles }) => tiles.size === 0),
      saved: savedRevision === revision,
      layers: painting.layerInfo(),
      groups: painting.groupInfo(),
      root: painting.rootOrder(),
      activeLayerId: painting.activeLayerId,
      editingMask: painting.editingMask,
      paper: painting.paper,
      historyEnabled: history?.enabled !== false,
      historyPaused: history?.paused === true,
      canUndo: painting.canUndo,
      canRedo: painting.canRedo,
    },
  });
}

function invalidate(rect: Rect | null): void {
  if (rect === null) return;
  dirty = unionRect(dirty, rect);
  needsDraw = true;
  scheduleFrame();
}

function redraw(): void {
  needsDraw = true;
  scheduleFrame();
}

function scheduleFrame(): void {
  if (frameScheduled || !needsDraw) return;
  frameScheduled = true;
  if (scope.requestAnimationFrame !== undefined) scope.requestAnimationFrame(frame);
  else setTimeout(frame, 16);
}

/** Painting state advances as samples arrive. A frame only shows the latest of it. */
function frame(): void {
  frameScheduled = false;
  if (!needsDraw || painting === null || presenter === null || contextLost) return;
  const started = performance.now();
  applyPendingTransform();
  applyPendingAdjust();
  flushDirty();
  presenter.draw(view, screenWidth, screenHeight);
  needsDraw = false;
  const elapsed = performance.now() - started;
  timing.frames += 1;
  timing.totalMs += elapsed;
  timing.worstMs = Math.max(timing.worstMs, elapsed);
}

function applyPendingTransform(): void {
  if (pendingTransform === null || painting === null) return;
  const area = painting.setTransform(pendingTransform);
  pendingTransform = null;
  if (area !== null) dirty = unionRect(dirty, area);
}

/** Only the newest values are ever worked out, so dragging a slider cannot queue up work. */
function applyPendingAdjust(): void {
  if (!adjustPending || adjustTarget === null || painting === null) return;
  adjustPending = false;
  const area = painting.selection?.bounds ?? painting.bounds;
  dirty = unionRect(dirty, area);
  const { id, adjustment, visible } = adjustTarget;
  if (adjustment.kind !== "blur") return;
  if (adjustment.radius <= 0) {
    adjustBlur = null;
    return;
  }
  const layer = painting.layers.find((candidate) => candidate.id === id);
  const shown = presenter;
  const preview =
    layer === undefined
      ? null
      : previewBlur(
          layer.tiles,
          painting.width,
          painting.height,
          painting.selection,
          adjustment.radius,
          visible,
          adjustScratch,
          (tile) => shown?.noteTileWrite(tile, { x: 0, y: 0, width: TILE_SIZE, height: TILE_SIZE }),
          layer.alphaLocked,
        );
  adjustBlur = preview === null ? null : { layerId: id, adjustment: null, tiles: preview.tiles };
}

/** What the screen shows of an adjustment being tried. */
function displayPreview(): AdjustPreview | null {
  if (adjustTarget === null) return null;
  const { id, adjustment } = adjustTarget;
  return adjustment.kind === "blur" ? adjustBlur : { layerId: id, adjustment, tiles: null };
}

function clearAdjustPreview(): void {
  adjustTarget = null;
  adjustBlur = null;
  adjustPending = false;
  adjustScratch.clear();
}

function flushDirty(): void {
  if (dirty === null || painting === null || presenter === null) return;
  const area = intersectRect(dirty, painting.bounds);
  dirty = null;
  if (area !== null) {
    presenter.compose(
      area,
      painting.compositeStack(true, displayPreview()),
      previewPaper === undefined ? painting.paper : previewPaper,
    );
  }
}

// Thumbnails

function publishThumbnails(): void {
  thumbnailTimer = null;
  if (painting === null) return;
  const { layers } = painting.snapshot();
  for (const id of thumbnailTiles.keys()) {
    const layer = layers.find((candidate) => candidate.id === Math.abs(id));
    if (layer === undefined || (id < 0 && layer.mask == null)) thumbnailTiles.delete(id);
  }
  for (const { id, tiles, mask } of layers) {
    const previous = thumbnailTiles.get(id);
    if (previous === undefined || !sameTiles(previous, tiles)) {
      thumbnailTiles.set(id, new Map(tiles));
      const { width, height, pixels } = buildThumbnail(
        tiles,
        painting.width,
        painting.height,
        THUMBNAIL_BOX,
      );
      post({ type: "thumbnail", layerId: id, width, height, pixels }, [pixels.buffer]);
    }
    if (mask === undefined || mask === null) continue;
    // Negative, so a layer's two pictures are told apart without a second map.
    const key = -id;
    const previousMask = thumbnailTiles.get(key);
    if (previousMask !== undefined && sameTiles(previousMask, mask.tiles)) continue;
    thumbnailTiles.set(key, new Map(mask.tiles));
    const { width, height, pixels } = buildMaskThumbnail(
      mask.tiles,
      mask.fill,
      painting.width,
      painting.height,
      THUMBNAIL_BOX,
    );
    post({ type: "thumbnail", layerId: key, width, height, pixels }, [pixels.buffer]);
  }
}

function sameTiles(a: TileMap, b: TileMap): boolean {
  if (a.size !== b.size) return false;
  for (const [key, tile] of a) {
    if (b.get(key) !== tile) return false;
  }
  return true;
}

function scheduleThumbnails(): void {
  if (thumbnailTimer === null) thumbnailTimer = setTimeout(publishThumbnails, THUMBNAIL_DELAY_MS);
}

// Saving

/** The edit log for the current painting, which timelapses are repainted from. */
let history: HistoryRecorder | null = null;

/** Layers that came from a suggestion. Undo lasts only while a painting is open, and so does this. */
const suggested = new Set<number>();

/** What the artist chose for this painting, kept for when there is no log yet to hold it. */
let wantsRecording = true;

/** Begins a new log. Paint that is already there gets a note, since nothing says how it was made. */
function startHistory(target: Painting, enabled = true): Promise<void> {
  wantsRecording = enabled;
  if (enabled && target.journal.length === 0 && !isBlank(target)) {
    target.addJournal([{ at: Date.now(), kind: "recording.started", detail: {} }]);
  }
  return history?.start(target, enabled) ?? Promise.resolve();
}

const suggestedLayers = (target: Painting): ReadonlySet<number> =>
  new Set(target.layers.map(({ id }) => id).filter((id) => suggested.has(id)));

/** Only undoing an accept makes its layer go away, and only redoing one brings it back. */
function noteSuggestionStep(
  type: "undo" | "redo",
  before: ReadonlySet<number>,
  after: ReadonlySet<number>,
): void {
  if (painting === null || history?.enabled === false || history?.paused === true) return;
  const [from, to] = type === "undo" ? [before, after] : [after, before];
  for (const id of from) {
    if (!to.has(id)) {
      painting.addJournal([{ at: Date.now(), kind: `suggestion.${type}`, detail: {} }]);
    }
  }
}

/** One path for live edits and replays, so a replay cannot do something different. */
function applyLive(edit: Edit): void {
  if (painting === null) return;
  const before = painting.selection;
  const { width, height, undoDepth } = painting;
  const step = edit.type === "undo" || edit.type === "redo";
  const held = step ? suggestedLayers(painting) : null;
  if (!step) history?.record(edit);
  const area = applyEdit(painting, edit);
  // One that had nothing to do is not an edit, and a replay might find something for it to do.
  if (step && painting.undoDepth !== undoDepth) {
    history?.recordStep(edit.type, painting);
    noteSuggestionStep(edit.type, held as ReadonlySet<number>, suggestedLayers(painting));
  }
  // Undo and redo can change the size as well, so this looks at the result and not the edit.
  if (painting.width !== width || painting.height !== height) canvasChanged();
  else invalidate(area);
  changed();
  // The interface keeps the drawn or dragged shape on screen until it hears back, even if nothing
  // changed.
  if (
    (edit.type === "selection.set" || edit.type === "selection.move") &&
    painting.selection === before
  ) {
    publishSelection();
  }
  if (edit.type === "selection.layer" && painting.selection === before) {
    post({ type: "notice", message: "Nothing is painted on this layer." });
  }
  if (
    edit.type === "selection.edge" &&
    edit.change === "shrink" &&
    painting.selection === before &&
    before !== null
  ) {
    post({ type: "notice", message: "That would shrink the selection away to nothing." });
  }
}

function changed(): void {
  revision += 1;
  publishState();
  scheduleThumbnails();
  if (saveTimer !== null) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => void saveNow(), SAVE_DELAY_MS);
}

/** Gives a painting that began with no room for it a page of its own, once there is some. */
async function findRoom(target: Painting): Promise<PaintingStore | null> {
  if (library === null || isUntouched(target, paintingName)) return null;
  try {
    const id = await library.create(paintingName, target.width, target.height);
    if (painting !== target) {
      await library.remove(id);
      return null;
    }
    paintingId = id;
    store = library.store(id);
    const room = store;
    const recorder = await HistoryRecorder.open(room);
    if (painting !== target) return room;
    history = recorder;
    if (!wantsRecording) target.journal = [];
    void startHistory(target, wantsRecording);
    journalWaiting = true;
    post({ type: "storage", ok: true });
    publishState();
    return store;
  } catch (error) {
    console.error(error);
    return store;
  }
}

function saveNow(): Promise<void> {
  if (saveTimer !== null) clearTimeout(saveTimer);
  saveTimer = null;
  history?.flush().then(
    () => {
      if (history?.full === true) post({ type: "history.full" });
    },
    (error: unknown) => console.error(error),
  );
  const current = painting;
  const own = store;
  if (current === null || (own === null && library === null)) return saving;
  // Saves run one at a time, so an older one can never land after a newer one.
  saving = saving.then(async () => {
    // The place it had when this was asked for, so it can never land on another painting.
    const activeStore = own ?? (current === painting ? (store ?? (await findRoom(current))) : null);
    if (activeStore === null) {
      if (current === painting) saveTimer ??= setTimeout(() => void saveNow(), SAVE_RETRY_MS);
      return;
    }
    // Writing it again would only make it look newly changed.
    if (current === painting && revision === savedRevision && !journalWaiting && !saveFailing) {
      return;
    }
    journalWaiting = false;
    try {
      const saving = revision;
      await activeStore.save(
        current.snapshot(),
        current === painting ? history?.position : undefined,
      );
      savedRevision = saving;
      publishState();
      if (saveFailing) post({ type: "storage", ok: true });
      saveFailing = false;
      if (performance.now() - lastCoverAt > COVER_DELAY_MS && !current.strokeActive) {
        await saveCover();
      }
    } catch (error) {
      console.error(error);
      if (!saveFailing) post({ type: "storage", ok: false });
      saveFailing = true;
      journalWaiting = true;
      // Space can come back without another edit, such as when a download is deleted.
      saveTimer ??= setTimeout(() => void saveNow(), SAVE_RETRY_MS);
    }
  });
  return saving;
}

/** The picture of this painting on its Sketchbook page. */
async function saveCover(): Promise<void> {
  if (library === null || presenter === null || painting === null || contextLost) return;
  if (coverRevision === revision || painting.layers.every(({ tiles }) => tiles.size === 0)) return;
  coverRevision = revision;
  lastCoverAt = performance.now();
  flushDirty();
  const { width, height, pixels } = presenter.readThumbnail(COVER_BOX);
  for (let at = 0; at < pixels.length; at += 4) {
    const alpha = pixels[at + 3] as number;
    if (alpha === 0 || alpha === 255) continue;
    pixels[at] = ((pixels[at] as number) * 255) / alpha;
    pixels[at + 1] = ((pixels[at + 1] as number) * 255) / alpha;
    pixels[at + 2] = ((pixels[at + 2] as number) * 255) / alpha;
  }
  try {
    await library.setThumbnail(paintingId, await encodePng(pixels, width, height));
  } catch (error) {
    console.error(error);
  }
}

// Document lifetime

/** A painting bigger than the GPU can hold could never be shown. */
function assertFits(width: number, height: number): void {
  const limit =
    gl === null ? MAXIMUM_DOCUMENT_SIDE : (gl.getParameter(gl.MAX_TEXTURE_SIZE) as number);
  const side = Math.min(limit, MAXIMUM_DOCUMENT_SIDE);
  if (width <= side && height <= side) return;
  const error = new Error(`This device can show paintings up to ${side} pixels on a side.`);
  error.name = "TooLarge";
  throw error;
}

/**
 * Opens a painting from a saved copy, migrating any folders into groups. The log gets a marker for
 * that, so a replay can turn them into groups at the same point, and the ids match.
 */
function opened(snapshot: DocumentSnapshot): Painting {
  const next = Painting.fromSnapshot(snapshot);
  const counter = next.layerCounters.nextLayerId;
  migratedFrom = next.migrateFolders() ? counter : null;
  return next;
}

function noteFolderMigration(): void {
  if (migratedFrom === null) return;
  history?.record({ type: "layers.migrate", nextLayerId: migratedFrom });
  migratedFrom = null;
}

/** The painting is a different size now, so the display copy has to be rebuilt for it. */
function canvasChanged(): void {
  if (painting === null) return;
  clearAdjustPreview();
  staleGeneration = generation;
  captured = null;
  dirty = null;
  bindPresenter(painting);
  invalidate(painting.bounds);
}

function bindPresenter(next: Painting): void {
  next.onTileWrite = (tile, area) => presenter?.noteTileWrite(tile, area);
  if (gl === null) return;
  presenter?.dispose();
  presenter = new Presenter(gl, next.width, next.height);
  presenter.setDisplay(display.valueCheck, display.dim);
  if (gl.getError() === gl.OUT_OF_MEMORY) {
    post({
      type: "notice",
      message: "This device is out of graphics memory, so this painting may not show properly.",
    });
  }
}

function adopt(next: Painting, needsSaving = true): void {
  painting = next;
  next.historyBytes = undoBytes;
  if (needsSaving) revision += 1;
  documentId += 1;
  coverRevision = -1;
  captured = null;
  pendingTransform = null;
  clearAdjustPreview();
  thumbnailTiles.clear();
  scheduleThumbnails();
  bindPresenter(next);
  invalidate(next.bounds);
  publishState();
}

/** Picks up the last painting. Null means a new sheet. */
async function openLatest(
  active: Library,
  width: number,
  height: number,
): Promise<Painting | null> {
  const newest = await active.latest();
  if (newest !== undefined) {
    paintingId = newest.id;
    paintingName = newest.name;
    store = active.store(paintingId);
    try {
      const snapshot = await store.load();
      return snapshot === null ? null : opened(snapshot);
    } catch (error) {
      console.error(error);
      // It may only have been a moment short of memory, so the painting stays where it was.
      post({
        type: "alert",
        message: `“${paintingName}” could not be read. It is still in your Sketchbook, so you can try it again. This is a new sheet.`,
      });
    }
  }
  paintingId = await active.create(UNTITLED, width, height);
  paintingName = UNTITLED;
  store = active.store(paintingId);
  return null;
}

/** Lets through everything that arrived while nothing could be answered. */
function release(): void {
  const queued = waiting ?? [];
  waiting = null;
  for (const message of queued) dispatch(message);
}

async function initialize(command: Extract<Command, { type: "init" }>): Promise<void> {
  canvas = command.canvas;
  undoBytes = command.undoBytes;
  // Opened before anything that can fail, so that paintings already here can always be reached.
  try {
    library = await Library.open();
  } catch (error) {
    console.error(error);
    post({ type: "storage", ok: false });
    if ((error as Error).name === "VersionError") {
      post({
        type: "alert",
        message:
          "Your paintings were saved by a newer version of Blossom. Reload the page to update and open them.",
      });
    }
  }
  gl = canvas.getContext("webgl2", {
    alpha: false,
    antialias: false,
    depth: false,
    stencil: false,
    powerPreference: "high-performance",
  });
  if (gl === null) {
    const kept = (await library?.list().catch(() => [])) ?? [];
    post({
      type: "unsupported",
      reason:
        "Blossom needs WebGL2, which is turned off or missing here. Turn on hardware acceleration in your browser's settings, then restart it. If that doesn't help, try a recent Chrome, Edge, Firefox or Safari 17 or newer.",
      canBackUp: kept.length > 0,
    });
    release();
    return;
  }
  canvas.addEventListener("webglcontextlost", (event) => {
    event.preventDefault();
    contextLost = true;
  });
  canvas.addEventListener("webglcontextrestored", () => {
    contextLost = false;
    presenter?.initialize();
    invalidate(painting?.bounds ?? null);
  });

  let restored: Painting | null = null;
  if (library !== null) {
    try {
      restored = await openLatest(library, command.width, command.height);
    } catch (error) {
      // A full disk, usually. Painting still works, and the warning says to save a file.
      console.error(error);
      store = null;
      paintingId = "";
      paintingName = UNTITLED;
      post({ type: "storage", ok: false });
    }
  }
  adopt(restored ?? new Painting(command.width, command.height), false);
  if (store !== null) {
    try {
      history = await HistoryRecorder.open(store);
      await history.catchUp(painting as Painting);
      // A painting from before there was a log starts one from how it looks now.
      if (restored === null || !history.exists) void startHistory(painting as Painting);
      noteFolderMigration();
    } catch (error) {
      console.error(error);
    }
  }

  release();
}

/** Holds back everything else, so no edit can land on the painting being left. */
async function switching<Result>(work: () => Promise<Result>): Promise<Result> {
  waiting ??= [];
  try {
    return await work();
  } finally {
    release();
  }
}

/** A sheet nobody has done anything with. A mask, a second layer, or a name is already work. */
function isUntouched(candidate: Painting, name: string): boolean {
  const [layer] = candidate.layers;
  return (
    name === UNTITLED &&
    candidate.layers.length === 1 &&
    candidate.groups.length === 0 &&
    layer?.tiles.size === 0 &&
    layer.mask === null
  );
}

const isBlank = (candidate: Painting) => candidate.layers.every(({ tiles }) => tiles.size === 0);

/** Saves, and says whether replacing the painting on screen would lose anything. */
async function settled(): Promise<boolean> {
  await saveNow();
  return (
    painting === null || isUntouched(painting, paintingName) || (store !== null && !saveFailing)
  );
}

/** What comes next, once there is somewhere to keep it. */
interface Arrival {
  readonly next: Painting;
  readonly id: string;
  readonly name: string;
  /** The one it was read through, which knows what is already stored. */
  readonly store?: PaintingStore;
}

/**
 * Replaces the painting on screen, or throws and leaves it alone. It throws when this is the only
 * copy and the artist has not agreed to lose it. The old one is put away only after there is a place
 * for the new one, and an untouched blank sheet is then not worth keeping.
 */
async function replaceCurrent(arrive: () => Promise<Arrival>): Promise<void> {
  const safe = await settled();
  if (!safe && !abandoned) {
    throw Object.assign(new Error("This painting could not be saved, so it is still open."), {
      name: UNSAVED,
    });
  }
  abandoned = false;
  const arrival = await arrive();
  const left = paintingId;
  const disposable = painting !== null && isUntouched(painting, paintingName);
  // Losing the end of a timelapse, or a cover, is no reason to stay.
  await history?.flush().catch(() => {});
  if (!disposable) await saveCover();
  await enter(arrival);
  if (disposable && left !== "" && left !== arrival.id) {
    await library?.remove(left).catch((error: unknown) => console.error(error));
  }
}

/** A page for a new painting. Without room for one it can still be painted on, and says so. */
async function arriveNew(next: Painting, name: string): Promise<Arrival> {
  try {
    return { next, name, id: (await library?.create(name, next.width, next.height)) ?? "" };
  } catch (error) {
    console.error(error);
    return { next, name, id: "" };
  }
}

async function enter({ next, id, name, store: loaded }: Arrival): Promise<void> {
  paintingId = id;
  paintingName = name;
  store = id === "" ? null : (loaded ?? library?.store(id) ?? null);
  history = null;
  wantsRecording = true;
  saveFailing = false;
  suggested.clear();
  adopt(next);
  post({ type: "storage", ok: store !== null });
  if (store === null) return;
  try {
    history = await HistoryRecorder.open(store);
    await history.catchUp(next);
  } catch (error) {
    console.error(error);
  }
  await library?.noteOpened(id).catch((error: unknown) => console.error(error));
}

function handleCommand(command: Command): void {
  if (command.type === "init") {
    initialize(command).catch((error: unknown) => {
      console.error(error);
      post({
        type: "unsupported",
        reason: "Something went wrong while starting. Reload the page.",
      });
    });
    return;
  }
  switch (command.type) {
    case "resize":
      screenWidth = command.width;
      screenHeight = command.height;
      pixelRatio = command.pixelRatio;
      if (canvas !== null) {
        canvas.width = Math.max(1, Math.round(command.width * command.pixelRatio));
        canvas.height = Math.max(1, Math.round(command.height * command.pixelRatio));
      }
      redraw();
      return;
    case "view":
      view = command.view;
      redraw();
      return;
    case "flush":
      if (saveTimer !== null) void saveNow();
      return;
    case "document.abandon":
      abandoned = command.allowed;
      return;
    case "paper.preview":
      previewPaper = command.paper;
      invalidate(painting?.bounds ?? null);
      return;
    case "adjust.preview":
      // Nothing is shown of a change that Apply would refuse to make.
      if (painting?.canAdjustLayer(command.id) !== true) return;
      adjustTarget = {
        id: command.id,
        adjustment: command.adjustment,
        visible: command.visible,
      };
      adjustPending = true;
      redraw();
      return;
    case "adjust.clear":
      clearAdjustPreview();
      invalidate(painting?.selection?.bounds ?? painting?.bounds ?? null);
      return;
    case "display":
      display = { valueCheck: command.valueCheck, dim: command.dim };
      presenter?.setDisplay(display.valueCheck, display.dim);
      redraw();
      return;
  }
  if (painting === null) return;
  if (isEdit(command)) {
    if (command.type === "canvas.size" || command.type === "canvas.scale") {
      try {
        assertFits(command.width, command.height);
      } catch (error) {
        post({ type: "notice", message: (error as Error).message });
        return;
      }
    }
    if (command.type === "layer.adjust") clearAdjustPreview();
    applyLive(command);
    return;
  }
  switch (command.type) {
    case "stroke.begin":
      if (painting.beginStroke(command.settings)) history?.beginStroke(command.settings);
      return;
    case "stroke.samples": {
      const started = performance.now();
      // The log can only hold rounded samples, so the painting has to use the same ones.
      const samples = quantizeSamples(command.samples);
      history?.addBatch(samples);
      invalidate(painting.addSamples(samples));
      const elapsed = performance.now() - started;
      timing.batches += 1;
      timing.batchMs += elapsed;
      timing.worstBatchMs = Math.max(timing.worstBatchMs, elapsed);
      return;
    }
    case "stroke.end":
      invalidate(painting.endStroke());
      history?.endStroke();
      changed();
      return;
    case "stroke.cancel":
      invalidate(painting.cancelStroke());
      history?.cancelStroke();
      return;
    case "transform.update":
      pendingTransform = command.matrix;
      redraw();
      return;
    case "transform.commit":
      pendingTransform = null;
      history?.record({ type: "transform.commit", matrix: command.matrix });
      invalidate(painting.commitTransform(command.matrix));
      changed();
      return;
    case "transform.cancel":
      pendingTransform = null;
      invalidate(painting.cancelTransform());
      return;
    case "journal.append":
      if (history?.enabled !== false && history?.paused !== true) {
        painting.addJournal(command.entries);
      }
      // A prompt can be asked and dismissed with no edit, and it should still survive a reload.
      journalWaiting = true;
      saveTimer ??= setTimeout(() => void saveNow(), SAVE_DELAY_MS);
      return;
    case "proposal.strength":
      if (painting.proposal !== null) {
        painting.proposal.opacity = command.strength;
        invalidate(painting.proposal.edit);
      }
      return;
    case "proposal.dismiss": {
      generation = Math.max(generation, command.generation);
      const edit = painting.proposal?.edit ?? null;
      painting.setProposal(null);
      invalidate(edit);
      return;
    }
    case "proposal.accept":
      generation = Math.max(generation, command.generation);
      if (history !== null && painting.proposal !== null) {
        const { edit, tiles, opacity } = painting.proposal;
        const blob = history.enabled ? history.storeTiles(tiles) : 0;
        history.record({ type: "accept", name: command.name ?? "", opacity, edit, blob });
      }
      {
        const known = new Set(painting.layers.map(({ id }) => id));
        invalidate(painting.acceptProposal(command.name));
        for (const { id } of painting.layers) if (!known.has(id)) suggested.add(id);
      }
      changed();
      return;
    case "document.new": {
      const width = Math.round(command.width);
      const height = Math.round(command.height);
      if (
        !(width >= 1 && width <= MAXIMUM_DOCUMENT_SIDE) ||
        !(height >= 1 && height <= MAXIMUM_DOCUMENT_SIDE)
      ) {
        return;
      }
      try {
        assertFits(width, height);
      } catch (error) {
        post({ type: "notice", message: (error as Error).message });
        return;
      }
      const created = new Painting(width, height);
      created.paper = command.paper;
      void switching(async () => {
        await replaceCurrent(() => arriveNew(created, UNTITLED));
        void startHistory(created, command.record);
        void saveNow();
      }).catch((error: unknown) => {
        console.error(error);
        post({ type: "alert", message: (error as Error).message });
      });
      return;
    }
  }
}

// Files

async function encodePng(pixels: Uint8ClampedArray<ArrayBuffer>, width: number, height: number) {
  const target = new OffscreenCanvas(width, height);
  const context = target.getContext("2d");
  if (context === null) throw new Error("This browser cannot encode images in a worker.");
  context.putImageData(new ImageData(pixels, width, height), 0, 0);
  const blob = await target.convertToBlob({ type: "image/png" });
  return blob.arrayBuffer();
}

async function encodeResized(
  pixels: Uint8ClampedArray<ArrayBuffer>,
  width: number,
  height: number,
  factor: number,
) {
  const source = new OffscreenCanvas(width, height);
  source.getContext("2d")?.putImageData(new ImageData(pixels, width, height), 0, 0);
  const target = new OffscreenCanvas(
    Math.max(1, Math.round(width * factor)),
    Math.max(1, Math.round(height * factor)),
  );
  const context = target.getContext("2d");
  if (context === null) throw new Error("This browser cannot encode images in a worker.");
  context.imageSmoothingQuality = "high";
  context.drawImage(source, 0, 0, target.width, target.height);
  const blob = await target.convertToBlob({ type: "image/png" });
  return blob.arrayBuffer();
}

/** Decodes a result onto the paper, and keeps its transparency apart if it has any. */
async function decodeResult(image: ArrayBuffer, paper: Rgb) {
  const bitmap = await createImageBitmap(new Blob([image]), { premultiplyAlpha: "none" });
  try {
    assertCompatibleResult(bitmap.width, bitmap.height);
    const target = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = target.getContext("2d", { willReadFrequently: true });
    if (context === null) throw new Error("This browser cannot decode images in a worker.");
    context.drawImage(bitmap, 0, 0);
    const decoded = context.getImageData(0, 0, bitmap.width, bitmap.height);
    const { data, width, height } = decoded;
    const alpha = new Uint8Array(width * height);
    let transparent = false;
    for (let index = 0; index < alpha.length; index += 1) {
      const at = index * 4;
      const value = data[at + 3] as number;
      alpha[index] = value;
      if (value < 250) transparent = true;
      const under = 1 - value / 255;
      data[at] = ((data[at] as number) * value) / 255 + paper[0] * under;
      data[at + 1] = ((data[at + 1] as number) * value) / 255 + paper[1] * under;
      data[at + 2] = ((data[at + 2] as number) * value) / 255 + paper[2] * under;
      data[at + 3] = 255;
    }
    return { data, width, height, alpha: transparent ? alpha : null };
  } finally {
    bitmap.close();
  }
}

const safeFileName = (name: string) => name.replace(/[\\/:*?"<>|]/g, "-").trim() || UNTITLED;

/** Writing a file gives way this often. A wait after every tile cost far more than the writing. */
const FILE_SLICE_MS = 8;

/** Waits a moment once a slice of work has run its time, and otherwise not at all. */
function filePause(): () => Promise<void> {
  let sliceStarted = performance.now();
  return async () => {
    if (performance.now() - sliceStarted < FILE_SLICE_MS) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
    sliceStarted = performance.now();
  };
}

/** Most paintings never meet Photoshop, so the library loads only for those that do. */
function loadPsd() {
  return import("../engine/psd").catch((error: unknown) => {
    console.error(error);
    throw Object.assign(new Error(PART_MISSING_MESSAGE), { name: PART_MISSING });
  });
}

/** One painting as a file, whether it is open or only in the Sketchbook. */
async function projectBytes(id: string): Promise<ArrayBuffer> {
  if (library === null) throw new Error(NOT_KEPT);
  const target = library.store(id);
  const snapshot: DocumentSnapshot | null =
    id === paintingId && painting !== null ? painting.snapshot() : await target.load();
  if (snapshot === null) throw new Error("That painting is empty.");
  const recorder = id === paintingId ? history : await HistoryRecorder.open(target);
  // A copy starts a log of its own, so this is the last chance to see that edits are missing.
  if (id !== paintingId) await recorder?.catchUp(Painting.fromSnapshot(snapshot)).catch(() => {});
  const bytes = await encodeProjectFile(
    snapshot,
    filePause(),
    recorder === null ? [] : await recorder.files(),
  );
  return bytes.buffer;
}

const handlers: {
  [Name in keyof Requests]: (
    document: Painting,
    input: Requests[Name]["input"],
  ) => Promise<Requests[Name]["output"]> | Requests[Name]["output"];
} = {
  async "assist.capture"(document, input) {
    if (document.strokeActive || document.transformActive) {
      throw new Error("An edit is still in progress.");
    }
    generation = Math.max(generation, input.generation);
    const { selection } = document;
    const near = document.recentBounds ?? input.previousMarks;
    document.recentBounds = null;
    const guided = guideBounds(input.guides);
    let mapping;
    // A selection says exactly where to work, which beats any guess from recent strokes.
    if (selection?.bounds != null) {
      mapping = planCrop(selection.bounds, document.width, document.height);
    } else if (input.wide || guided !== null || near === null || !fitsLocalCrop(near)) {
      const area = unionRect(input.visible, guided) ?? input.visible;
      mapping = planViewCrop(area, document.width, document.height);
    } else mapping = planCrop(near, document.width, document.height);
    const { context } = mapping;
    const pixels = new Uint8ClampedArray(context.width * context.height * 4);
    document.composite(context, pixels, false);
    captured = { generation: input.generation, pixels, selection };
    // Marks go only in the copy the model sees. Results are still judged against the bare painting.
    let shown: Uint8ClampedArray = pixels;
    let markColor: string | null = null;
    if (guided !== null && intersectRect(guided, context) !== null) {
      const color = chooseGuideColor(pixels);
      shown = pixels.slice();
      drawGuides(shown, context, input.guides, color);
      markColor = color.name;
    }
    const image = buildModelImage(shown, mapping, document.paper ?? WHITE_PAPER);
    return {
      png: await encodePng(image, mapping.modelSize, mapping.modelSize),
      mapping,
      markColor,
    };
  },

  async "assist.present"(document, input) {
    if (input.generation === staleGeneration) return false;
    let paper: Rgb = document.paper ?? WHITE_PAPER;
    let decoded = await decodeResult(input.image, paper);
    // Line art comes back as ink with a white inside, whatever the paper. Read against white, so
    // that white is taken out and the paper shows through, instead of being kept as paint.
    if (decoded.alpha !== null && paper !== WHITE_PAPER) {
      const onWhite = await decodeResult(input.image, WHITE_PAPER);
      if (buildMatte(onWhite.data, onWhite.width, onWhite.height).lineArt) {
        decoded = { ...onWhite, alpha: null };
        paper = WHITE_PAPER;
      }
    }
    if (input.generation !== generation) return false;
    const current = captured?.generation === input.generation ? captured : null;
    const source = current === null ? null : editPixels(current.pixels, input.mapping);
    const pixels = buildProposalPixels(
      decoded.data,
      decoded.width,
      decoded.height,
      input.mapping,
      document.width,
      document.height,
      source,
      input.changesOnly,
      decoded.alpha,
      paper,
    );
    const { edit } = input.mapping;
    if (current?.selection != null) clipToSelection(pixels, edit, current.selection);
    document.setProposal({ edit, tiles: tilesFromImage(pixels, edit), opacity: input.strength });
    invalidate(edit);
    return true;
  },

  "color.sample"(document, { x, y }) {
    const column = Math.floor(x);
    const row = Math.floor(y);
    if (column < 0 || row < 0 || column >= document.width || row >= document.height) return null;
    const output = new Uint8ClampedArray(4);
    document.composite({ x: column, y: row, width: 1, height: 1 }, output);
    return [output[0] as number, output[1] as number, output[2] as number];
  },

  "clipboard.copy"(document, { cut }) {
    const copied = document.copySelected();
    if (copied === null) return false;
    clipboard = { ...copied, from: documentId, fromId: paintingId };
    if (cut) {
      history?.record({ type: "selection.erase" });
      invalidate(document.clearSelected());
      changed();
    }
    return true;
  },

  "clipboard.paste"(document) {
    if (clipboard === null) return false;
    const { bounds, pixels } = clipboard;
    // Where it was copied from, moved just enough to fit if this painting is smaller.
    const width = Math.min(bounds.width, document.width);
    const height = Math.min(bounds.height, document.height);
    const x = Math.max(0, Math.min(document.width - width, bounds.x));
    const y = Math.max(0, Math.min(document.height - height, bounds.y));
    let fitted: Uint8ClampedArray = pixels;
    if (width !== bounds.width || height !== bounds.height) {
      fitted = new Uint8ClampedArray(width * height * 4);
      for (let row = 0; row < height; row += 1) {
        const from = row * bounds.width * 4;
        fitted.set(pixels.subarray(from, from + width * 4), row * width * 4);
      }
    }
    const rect = { x, y, width, height };
    const pasted = tilesFromImage(fitted, rect);
    if (history?.enabled === true) {
      history.record({
        type: "raster",
        kind: "paste",
        name: "Pasted",
        blob: history.storeTiles(pasted),
      });
    }
    if (history?.enabled !== false && history?.paused !== true) {
      // Nothing here knows how a piece of another painting was made.
      const own =
        clipboard.from === documentId || (paintingId !== "" && clipboard.fromId === paintingId);
      const kind = own ? "paste" : "paste.foreign";
      document.addJournal([{ at: Date.now(), kind, detail: {} }]);
    }
    document.pasteLayer("Pasted", pasted);
    invalidate(rect);
    changed();
    return true;
  },

  "transform.begin"(document) {
    const frame = document.beginTransform();
    invalidate(frame);
    return frame;
  },

  "layers.at"(document, { x, y }) {
    const column = Math.floor(x / TILE_SIZE);
    const row = Math.floor(y / TILE_SIZE);
    const offset =
      (Math.floor(y) - row * TILE_SIZE) * TILE_SIZE + Math.floor(x) - column * TILE_SIZE;
    const key = tileKey(column, row);
    const found: LayerId[] = [];
    const shown = new Set(
      document
        .layerInfo()
        .filter((layer) => layer.shown)
        .map((layer) => layer.id),
    );
    for (const layer of [...document.layers].reverse()) {
      if (!shown.has(layer.id)) continue;
      const alpha = layer.tiles.get(key)?.[offset * 4 + 3] ?? 0;
      if (alpha > 0) found.push(layer.id);
    }
    return found;
  },

  async "file.export"(document, { background, scale = 1, maxSide }) {
    const { width, height } = document;
    const pixels = new Uint8ClampedArray(width * height * 4);
    // Left unsaid, an export looks like the painting does.
    const paper = background === undefined ? document.paper : background;
    if (paper === null) document.compositeTransparent(pixels);
    else document.composite(document.bounds, pixels, false, paper);
    const factor = Math.min(scale, (maxSide ?? Infinity) / Math.max(width, height));
    if (factor === 1) return encodePng(pixels, width, height);
    return encodeResized(pixels, width, height, factor);
  },

  async "debug.replay"(document) {
    if (history === null || store === null) throw new Error("Nothing is being recorded.");
    await history.flush();
    const rebuilt = await replayHistory(store);
    if (rebuilt === null) return { match: false, differing: -1, edits: 0 };
    if (rebuilt.width !== document.width || rebuilt.height !== document.height) {
      return { match: false, differing: -2, edits: history.info.edits };
    }
    const rect = document.bounds;
    const live = new Uint8ClampedArray(rect.width * rect.height * 4);
    const replayed = new Uint8ClampedArray(rect.width * rect.height * 4);
    document.composite(rect, live, false);
    rebuilt.composite(rect, replayed, false);
    let differing = 0;
    for (let index = 0; index < live.length; index += 1) {
      if (live[index] !== replayed[index]) differing += 1;
    }
    return { match: differing === 0, differing, edits: history.info.edits };
  },

  "history.info"() {
    return history?.info ?? null;
  },

  async "history.lastStroke"() {
    return (await history?.lastStroke()) ?? null;
  },

  async "history.flush"() {
    await history?.flush();
    await saveNow();
  },

  async "history.applyCollapse"(document, result) {
    await history?.applyCollapse(result, document);
  },

  async "history.setEnabled"(document, { enabled }) {
    if (history === null) return;
    if (!enabled) document.journal = [];
    await startHistory(document, enabled);
    changed();
  },

  async "history.setPaused"(document, { paused }) {
    if (history === null) return;
    const note = (kind: string) => document.addJournal([{ at: Date.now(), kind, detail: {} }]);
    if (paused && history.enabled && !history.paused) note("recording.paused");
    else if (!paused && history.paused) note("recording.resumed");
    if (paused) await history.pause();
    else await history.resume(document);
    journalWaiting = true;
    void saveNow();
    publishState();
  },

  "journal.get"(document) {
    return document.journal;
  },

  async "file.import"(document, input) {
    const bitmap = await createImageBitmap(new Blob([input.image]));
    try {
      const scale = Math.min(1, document.width / bitmap.width, document.height / bitmap.height);
      const width = Math.max(1, Math.round(bitmap.width * scale));
      const height = Math.max(1, Math.round(bitmap.height * scale));
      const target = new OffscreenCanvas(width, height);
      const context = target.getContext("2d", { willReadFrequently: true });
      if (context === null) throw new Error("This browser cannot decode images in a worker.");
      context.imageSmoothingQuality = "high";
      context.drawImage(bitmap, 0, 0, width, height);
      const { data } = context.getImageData(0, 0, width, height);
      premultiply(data);
      if (scale < 1) {
        post({
          type: "notice",
          message: `That image was larger than this painting, so it was scaled to fit (${width} × ${height}).`,
        });
      }
      const rect = {
        x: Math.floor((document.width - width) / 2),
        y: Math.floor((document.height - height) / 2),
        width,
        height,
      };
      const imported = tilesFromImage(data, rect);
      if (history?.enabled === true) {
        history.record({
          type: "raster",
          kind: "import",
          name: input.name,
          blob: history.storeTiles(imported),
        });
      }
      document.addRasterLayer(input.name, imported);
      // An imported image is what the artist is working on next, like a stroke they just made.
      document.recentBounds = rect;
      invalidate(rect);
      changed();
    } finally {
      bitmap.close();
    }
  },

  async "file.save"(document, { history: keep }) {
    const snapshot = document.snapshot();
    if (!keep) {
      return (await encodeProjectFile({ ...snapshot, journal: [] }, filePause())).buffer;
    }
    try {
      const files = history === null ? [] : await history.files();
      return (await encodeProjectFile(snapshot, filePause(), files)).buffer;
    } catch (error) {
      // The painting matters more than how it was made, and this may be its only way out.
      console.error(error);
      post({
        type: "alert",
        message: "The file holds the painting, but its timelapse could not be read.",
      });
      return (await encodeProjectFile(snapshot, filePause())).buffer;
    }
  },

  async "file.open"(_document, { project, name }) {
    const snapshot = decodeProjectFile(new Uint8Array(project));
    assertFits(snapshot.width, snapshot.height);
    const next = opened(snapshot);
    await switching(async () => {
      await replaceCurrent(() => arriveNew(next, name));
      if (history !== null && !(await history.adopt(snapshot.history ?? new Map()))) {
        void startHistory(next);
      }
      noteFolderMigration();
      void saveNow();
    });
  },

  async "file.startFromImage"(_document, { image, name }) {
    const bitmap = await createImageBitmap(new Blob([image]));
    try {
      const limit =
        gl === null ? MAXIMUM_DOCUMENT_SIDE : (gl.getParameter(gl.MAX_TEXTURE_SIZE) as number);
      const side = Math.min(limit, MAXIMUM_DOCUMENT_SIDE);
      const scale = Math.min(1, side / bitmap.width, side / bitmap.height);
      const width = Math.max(1, Math.round(bitmap.width * scale));
      const height = Math.max(1, Math.round(bitmap.height * scale));
      const target = new OffscreenCanvas(width, height);
      const context = target.getContext("2d", { willReadFrequently: true });
      if (context === null) throw new Error("This browser cannot decode images in a worker.");
      context.imageSmoothingQuality = "high";
      context.drawImage(bitmap, 0, 0, width, height);
      const { data } = context.getImageData(0, 0, width, height);
      premultiply(data);
      const created = new Painting(width, height);
      await switching(async () => {
        await replaceCurrent(() => arriveNew(created, name));
        void startHistory(created);
        created.addJournal([{ at: Date.now(), kind: "file.import", detail: { name } }]);
        const imported = tilesFromImage(data, created.bounds);
        if (history?.enabled === true) {
          history.record({
            type: "raster",
            kind: "import",
            name,
            blob: history.storeTiles(imported),
          });
        }
        created.addRasterLayer(name, imported);
        invalidate(created.bounds);
        changed();
        void saveNow();
      });
      if (scale < 1) {
        post({
          type: "notice",
          message: `That image was too large for this device, so it was scaled to ${width} × ${height}.`,
        });
      }
    } finally {
      bitmap.close();
    }
  },

  async "library.list"() {
    await saveNow();
    await saveCover();
    return (await library?.list()) ?? [];
  },

  async "library.open"(_document, { id }) {
    if (library === null || id === paintingId) return;
    const entry = (await library.list()).find((candidate) => candidate.id === id);
    if (entry === undefined) throw new Error("That painting is gone.");
    await switching(async () => {
      // Read first, so one that will not open leaves this one just as it was.
      const source = (library as Library).store(id);
      const snapshot = await source.load();
      const next = snapshot === null ? new Painting(entry.width, entry.height) : opened(snapshot);
      await replaceCurrent(async () => ({ next, id, name: entry.name, store: source }));
      revision = savedRevision;
      // A log with no painting is from one that was left without ever being saved.
      if (snapshot === null || (history as HistoryRecorder | null)?.exists === false) {
        void startHistory(next);
      }
      noteFolderMigration();
      publishState();
    });
  },

  async "library.rename"(_document, { id, name }) {
    await library?.rename(id, name);
    if (id === paintingId) {
      paintingName = name;
      publishState();
    }
  },

  async "library.duplicate"(_document, { id }) {
    if (library === null) return;
    await saveNow();
    const entry = (await library.list()).find((candidate) => candidate.id === id);
    if (entry !== undefined) await library.duplicate(id, `${entry.name} copy`.slice(0, 80));
  },

  async "library.remove"(_document, { id }) {
    if (library === null) return;
    if (id !== paintingId) {
      await library.remove(id);
      // That may have made the room this one was waiting for.
      if (saveFailing) void saveNow();
      return;
    }
    await switching(async () => {
      await history?.flush().catch(() => {});
      await saving;
      const active = library as Library;
      const newest = await active.latest(id);
      let next: Painting | null = null;
      let source: PaintingStore | undefined;
      if (newest !== undefined) {
        try {
          source = active.store(newest.id);
          const snapshot = await source.load();
          next = snapshot === null ? new Painting(newest.width, newest.height) : opened(snapshot);
        } catch (error) {
          // It stays in the Sketchbook, and a new sheet opens here.
          console.error(error);
        }
      }
      await active.remove(id);
      if (newest === undefined || next === null) {
        const { width, height } = _document;
        const fresh = new Painting(width, height);
        await enter(await arriveNew(fresh, UNTITLED));
        void startHistory(fresh);
        return;
      }
      await enter({ next, id: newest.id, name: newest.name, ...(source && { store: source }) });
      if (history !== null && !(history as HistoryRecorder).exists) void startHistory(next);
      noteFolderMigration();
      publishState();
    });
  },

  async "library.download"(_document, { id }) {
    await saveNow();
    await history?.flush().catch(() => {});
    return projectBytes(id);
  },

  "document.settle"() {
    return settled();
  },

  async "library.backup"(_document, { brushes }) {
    if (library === null) throw new Error(NOT_KEPT);
    await saveNow();
    await history?.flush().catch(() => {});
    const entries = await library.list();
    const archive = new ArchiveWriter();
    const used = new Set<string>();
    const skipped: string[] = [];
    let total = 0;
    for (const entry of entries) {
      let bytes: ArrayBuffer;
      try {
        bytes = await projectBytes(entry.id);
      } catch (error) {
        console.error(error);
        skipped.push(entry.name);
        continue;
      }
      if (total + bytes.byteLength > BACKUP_MAXIMUM_BYTES) {
        skipped.push(entry.name);
        continue;
      }
      total += bytes.byteLength;
      let file = `${safeFileName(entry.name)}.blossom`;
      for (let copy = 2; used.has(file); copy += 1) {
        file = `${safeFileName(entry.name)} ${copy}.blossom`;
      }
      used.add(file);
      // Each project is a zip already, so it goes in as it is.
      archive.store(file, new Uint8Array(bytes));
    }
    for (const [index, { name, text }] of brushes.entries()) {
      const file = `brushes/${index + 1} ${safeFileName(name)}${BRUSH_FILE_EXTENSION}`;
      archive.store(file, new TextEncoder().encode(text));
    }
    return { bytes: archive.finish().buffer, skipped };
  },

  async "library.restore"(_document, { backup }) {
    if (library === null) throw new Error(NOT_KEPT);
    const files = unzipSync(new Uint8Array(backup), {
      filter: ({ name, originalSize }) =>
        /\.blossom$/i.test(name) ||
        (name.toLowerCase().endsWith(BRUSH_FILE_EXTENSION) &&
          originalSize <= BRUSH_FILE_MAXIMUM_BYTES),
    });
    const brushes: string[] = [];
    let restored = 0;
    const skipped: string[] = [];
    for (const [file, bytes] of Object.entries(files)) {
      if (file.toLowerCase().endsWith(BRUSH_FILE_EXTENSION)) {
        brushes.push(new TextDecoder().decode(bytes));
        continue;
      }
      const name = file.replace(/\.blossom$/i, "").slice(0, 80);
      let id: string | null = null;
      try {
        const snapshot = decodeProjectFile(bytes);
        id = await library.create(name, snapshot.width, snapshot.height);
        const target = library.store(id);
        await target.save(snapshot);
        const recorder = await HistoryRecorder.open(target);
        await recorder.adopt(snapshot.history ?? new Map());
        restored += 1;
      } catch (error) {
        console.error(error);
        skipped.push(name);
        if (id !== null) await library.remove(id).catch(() => {});
      }
    }
    return { restored, skipped, brushes };
  },

  async "file.exportPsd"(document) {
    const { width, height } = document;
    const data = new Uint8ClampedArray(width * height * 4);
    document.composite(document.bounds, data, false);
    const { snapshotToPsd, writePsdFile } = await loadPsd();
    const bytes = writePsdFile(snapshotToPsd(document.snapshot(), { width, height, data }));
    // The writer's buffer is usually larger than the file, and only then is a copy needed.
    return bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
      ? (bytes.buffer as ArrayBuffer)
      : (bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
  },

  async "file.openPsd"(_document, { project, name }) {
    const { psdToSnapshot, readPsdFile } = await loadPsd();
    const psd = readPsdFile(project);
    assertFits(psd.width, psd.height);
    const { snapshot, notes } = psdToSnapshot(psd);
    if (snapshot.layers.length > MAXIMUM_LAYERS_READ) {
      throw Object.assign(
        new Error(
          `That file has ${snapshot.layers.length} layers, and Blossom can keep ${MAXIMUM_LAYERS_READ}. Merge some in the app that made it, then try again.`,
        ),
        { name: "TooLarge" },
      );
    }
    const opened = Painting.fromSnapshot(snapshot);
    await switching(async () => {
      await replaceCurrent(() => arriveNew(opened, name));
      void startHistory(opened);
      void saveNow();
    });
    return notes;
  },

  "adjust.histogram"(document, { id }) {
    const layer = document.layers.find((candidate) => candidate.id === id);
    if (layer === undefined) return Array.from({ length: 256 }, () => 0);
    return lightnessHistogram(
      layer.tiles,
      document.selection?.bounds ?? document.bounds,
      document.selection,
    );
  },

  "canvas.cutOff"(document, { rect }) {
    return document.layers.filter(({ tiles }) => hasPaintOutside(tiles, rect)).length;
  },

  "debug.adjustParity"(document, { id, adjustment }) {
    if (presenter === null) throw new Error("There is no GPU composite to compare.");
    adjustTarget = { id, adjustment, visible: document.bounds };
    adjustPending = true;
    applyPendingAdjust();
    dirty = unionRect(dirty, document.bounds);
    flushDirty();
    const rect = document.bounds;
    const gpu = presenter.readDocument(rect);
    const applied = Painting.fromSnapshot(document.snapshot());
    applied.selection = document.selection;
    applied.adjustLayer(id, adjustment);
    const cpu = new Uint8ClampedArray(rect.width * rect.height * 4);
    applied.composite(rect, cpu);
    clearAdjustPreview();
    invalidate(rect);
    let worst = 0;
    let differing = 0;
    for (let index = 0; index < cpu.length; index += 1) {
      const difference = Math.abs((cpu[index] as number) - (gpu[index] as number));
      if (difference > 0) differing += 1;
      if (difference > worst) worst = difference;
    }
    return { worst, differing };
  },

  "debug.flush"() {
    return saveNow();
  },

  "debug.selection"(document, { x, y }) {
    const { selection } = document;
    return {
      coverage: selection === null ? 0 : coverageAt(selection, x, y),
      bounds: selection?.bounds ?? null,
    };
  },

  "debug.pixel"(document, { x, y }) {
    const output = new Uint8ClampedArray(4);
    document.composite({ x, y, width: 1, height: 1 }, output);
    return Array.from(output);
  },

  "debug.screen"(_document, { x, y }) {
    if (presenter === null || contextLost || gl?.isContextLost() === true) return [];
    flushDirty();
    presenter.draw(view, screenWidth, screenHeight);
    return presenter.readScreenPixel(x, y, pixelRatio);
  },

  "debug.parity"(document) {
    if (presenter === null) throw new Error("There is no GPU composite to compare.");
    flushDirty();
    const rect = document.bounds;
    const gpu = presenter.readDocument(rect);
    const cpu = new Uint8ClampedArray(rect.width * rect.height * 4);
    document.composite(rect, cpu);
    // The GPU keeps real transparency, which the CPU's opaque result is the same as over white.
    if (document.paper === null) {
      for (let at = 0; at < gpu.length; at += 4) {
        const under = 255 - (gpu[at + 3] as number);
        gpu[at] = Math.min(255, (gpu[at] as number) + under);
        gpu[at + 1] = Math.min(255, (gpu[at + 1] as number) + under);
        gpu[at + 2] = Math.min(255, (gpu[at + 2] as number) + under);
        gpu[at + 3] = 255;
      }
    }
    let worst = 0;
    let differing = 0;
    for (let index = 0; index < cpu.length; index += 1) {
      const difference = Math.abs((cpu[index] as number) - (gpu[index] as number));
      if (difference > 0) differing += 1;
      if (difference > worst) worst = difference;
    }
    return { worst, differing };
  },

  "debug.bench"(document) {
    if (presenter === null || gl === null) throw new Error("There is no GPU to measure.");
    const rect = document.bounds;
    const output = new Uint8Array(4);
    const measure = (run: () => void) => {
      const started = performance.now();
      for (let pass = 0; pass < 10; pass += 1) run();
      return (performance.now() - started) / 10;
    };
    const cpu = new Uint8ClampedArray(rect.width * rect.height * 4);
    const presented = presenter;
    return {
      renderer: presented.rendererName(),
      cpuCompositeMs: measure(() => document.composite(rect, cpu)),
      gpuCompositeMs: measure(() => {
        presented.compose(rect, document.compositeStack(), document.paper);
        presented.draw(view, screenWidth, screenHeight);
        // Reading back waits for the GPU, so this is the real cost and not just the submission.
        gl?.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, output);
      }),
    };
  },

  "debug.hash"(document) {
    const pixels = new Uint8ClampedArray(document.width * document.height * 4);
    document.composite(document.bounds, pixels);
    let hash = 2166136261;
    for (let index = 0; index < pixels.length; index += 1) {
      hash = Math.imul(hash ^ (pixels[index] as number), 16777619);
    }
    return (hash >>> 0).toString(16);
  },

  "debug.loseContext"() {
    // Held on to, because a lost context may not hand out extensions.
    contextLoser = gl?.getExtension(LOSE_CONTEXT) ?? null;
    contextLoser?.loseContext();
  },

  "debug.restoreContext"() {
    contextLoser?.restoreContext();
  },

  "debug.timing"(_document, { reset }) {
    const report = { ...timing };
    if (reset === true) {
      timing.frames = 0;
      timing.worstMs = 0;
      timing.totalMs = 0;
      timing.batches = 0;
      timing.worstBatchMs = 0;
      timing.batchMs = 0;
    }
    return report;
  },
};

async function handleRequest(message: RequestMessage): Promise<void> {
  try {
    // Without a GPU nothing is ever opened, and a backup reads what was saved.
    if (painting === null && message.name !== "library.backup") {
      throw new Error("The painting is not ready.");
    }
    // Requests read the pixels, and must see every edit sent before them.
    applyPendingTransform();
    const handler = handlers[message.name] as (
      document: Painting,
      input: unknown,
    ) => Promise<unknown> | unknown;
    const result = await handler(painting as Painting, message.input);
    const transfer: Transferable[] = [];
    if (result instanceof ArrayBuffer) transfer.push(result);
    else if (typeof result === "object" && result !== null && "png" in result) {
      transfer.push((result as { png: ArrayBuffer }).png);
    } else if (typeof result === "object" && result !== null && "skipped" in result) {
      if ("bytes" in result) transfer.push(result.bytes as ArrayBuffer);
    }
    post({ type: "reply", id: message.id, result }, transfer);
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error));
    post({ type: "failure", id: message.id, name: failure.name, message: failure.message });
  }
}

function dispatch(message: Command | RequestMessage): void {
  if (message.type === "request") void handleRequest(message);
  else handleCommand(message);
}

scope.onmessage = (event) => {
  const message = event.data;
  if (message.type === "init") dispatch(message);
  else if (waiting !== null) waiting.push(message);
  else dispatch(message);
};
