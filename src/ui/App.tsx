import {
  BlossomColorPicker,
  DEFAULT_COLORS,
  type BlossomColorPickerColor,
} from "@dayflow/blossom-color-picker-react";
import {
  ArrowDown,
  ArrowUp,
  Contrast,
  CopyPlus,
  Check,
  DraftingCompass,
  Ellipsis,
  Eraser,
  Eye,
  EyeOff,
  FilePlus2,
  Fingerprint,
  FlipHorizontal2,
  FlipVertical2,
  Folder,
  FolderMinus,
  FolderOpen,
  FolderPlus,
  Hand,
  Highlighter,
  Layers,
  LassoSelect,
  Maximize2,
  Merge,
  Minimize2,
  Minus,
  Move,
  PaintBucket,
  Pen,
  Pipette,
  Plus,
  Redo2,
  RotateCcw,
  RotateCw,
  Scan,
  SquareDashed,
  Trash2,
  Undo2,
  X,
  ChevronDown,
} from "lucide-react";
import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ChangeEvent,
  type JSX,
  type PointerEvent,
} from "react";

import { canUseOAuth, startOAuth } from "../assist/oauth";
import { isRecommended, RECOMMENDED_MODELS } from "../assist/catalog";
import { ASSIST_MODES } from "../assist/prompt";

import { DESKTOP_QUERY, type Studio } from "../app/studio";
import { BLEND_MODES } from "../engine/blend";
import {
  WHITE_PAPER,
  type GroupInfo,
  type LayerId,
  type LayerInfo,
  type Paper,
} from "../engine/painting";
import { documentToScreen } from "../input/view";
import { keys } from "./keys";
import { buildRows, GROUP_BLEND_OPTIONS, placementAtGap, type Row } from "./layer-rows";
import {
  BrandMark,
  EdgeSlider,
  IconButton,
  StepperRange,
  StrokePreview,
  ZoomReadout,
} from "./controls";
import { BrushEditor } from "./brush-editor";
import { BrushShelf } from "./brush-shelf";
import { BrushCursor } from "./cursor";
import { DesktopShell } from "./desktop";
import {
  AboutDialog,
  BackgroundPicker,
  ExportDialog,
  PaperDialog,
  ShortcutsDialog,
  StopRecordingDialog,
  UnsavedDialog,
  TimelapseProgress,
  TimelapseReadyDialog,
} from "./dialogs";
import { HistoryDialog } from "./history";
import { Menus } from "./menus";
import { Sketchbook, Welcome } from "./sketchbook";
import { Combobox, Dialog, Select, Switch, type ComboOption } from "./popups";
import { CropOverlay, MarkOverlay, SelectionOverlay, TransformOverlay } from "./overlay";
import { AdjustDialog, CanvasScaleDialog, CanvasSizeDialog } from "./adjust-dialogs";

type Props = { readonly studio: Studio };

const LAYER_DRAG_PX = 6;
const LAYER_HOLD_MS = 500;
const SIZE_LIMIT = 500;
const PAUSES = [1000, 2000, 4000, 8000] as const;
/** Most useful brush sizes are small, so the slider gives them most of its travel. */
function sizeToSlider(size: number): number {
  return Math.sqrt((size - 1) / (SIZE_LIMIT - 1));
}

function sliderToSize(value: number): number {
  return Math.round(1 + value * value * (SIZE_LIMIT - 1));
}

/** Paint comes in black and white too, and the shade arc runs a neutral through every grey. */
const PALETTE = [...DEFAULT_COLORS, "#000000", "#ffffff", "#808080"];

/** Sizes change in proportion, so one step always shows and is never too coarse. */
function stepSize(size: number, direction: 1 | -1): number {
  const step = Math.max(1, Math.round(size * 0.1));
  return Math.min(SIZE_LIMIT, Math.max(1, size + direction * step));
}

const ZOOM_STEP = 1.25;
const percent = (value: number) => `${Math.round(value * 100)}%`;

function Surface({ studio }: Props): JSX.Element {
  const host = useRef<HTMLDivElement>(null);

  // The canvas belongs to the Studio and outlives any render, because it can only be transferred to
  // the worker once. React just gives it a place in the page.
  useEffect(() => {
    const element = host.current;
    if (element === null) return undefined;
    element.append(studio.canvas);
    const observer = new ResizeObserver(() => {
      studio.resize(element.clientWidth, element.clientHeight);
    });
    observer.observe(element);
    studio.canvas.focus({ preventScroll: true });
    return () => observer.disconnect();
  }, [studio]);

  return <div className="stage" ref={host} />;
}

/** A changed view must never be mistaken for a changed painting. */
function ViewNote({ studio }: Props): JSX.Element | null {
  const mirrored = useSyncExternalStore(
    (listener) => studio.subscribeView(listener),
    () => studio.view.mirrored === true,
  );
  const valueCheck = studio.store.use((state) => state.valueCheck);
  const notes = [mirrored ? "Mirrored view" : null, valueCheck ? "Values only" : null].filter(
    (note) => note !== null,
  );
  if (notes.length === 0) return null;
  return <p className="view-note">{notes.join(" · ")}. Your painting is unchanged.</p>;
}

function ProposalOutline({ studio }: Props): JSX.Element | null {
  const edit = studio.store.use((state) => (state.assist.hidden ? null : state.assist.edit));
  const polygon = useRef<SVGPolygonElement>(null);

  useEffect(() => {
    if (edit === null) return undefined;
    const place = () => {
      const corners = [
        { x: edit.x, y: edit.y },
        { x: edit.x + edit.width, y: edit.y },
        { x: edit.x + edit.width, y: edit.y + edit.height },
        { x: edit.x, y: edit.y + edit.height },
      ];
      const points = corners.map((corner) => {
        const { x, y } = documentToScreen(studio.view, corner);
        return `${x},${y}`;
      });
      polygon.current?.setAttribute("points", points.join(" "));
    };
    place();
    return studio.subscribeView(place);
  }, [edit, studio]);

  if (edit === null) return null;
  return (
    <svg className="outline" aria-hidden="true">
      <polygon ref={polygon} />
    </svg>
  );
}

function EdgeSliders({ studio }: Props): JSX.Element {
  const tool = studio.store.use((state) => state.tool);
  const size = studio.store.use((state) => state.size);
  const opacity = studio.store.use((state) => state.opacity[state.tool]);
  return (
    <div className="pill edge-sliders">
      <EdgeSlider
        label="Size"
        value={sizeToSlider(size)}
        min={0}
        max={1}
        display={String(size)}
        onStep={(direction) => studio.setSize(stepSize(size, direction))}
        onChange={(value) => studio.setSize(sliderToSize(value))}
      />
      <EdgeSlider
        label={tool === "smudge" ? "Strength" : "Opacity"}
        value={opacity}
        min={0.02}
        max={1}
        display={percent(opacity)}
        onChange={(value) => studio.setOpacity(value)}
      />
    </div>
  );
}

function ColorPicker({ studio }: Props): JSX.Element {
  const value = studio.store.use((state) => state.pickerValue);
  const host = useRef<HTMLDivElement>(null);
  return (
    <div
      className="blossom-picker"
      ref={host}
      aria-label="Color"
      onClickCapture={(event) => {
        // Choosing a petal is the end of the choice, so the flower closes itself.
        if (!(event.target instanceof Element) || event.target.closest(".bcp-petal") === null) {
          return;
        }
        queueMicrotask(() => {
          host.current
            ?.querySelector<HTMLButtonElement>(".bcp-core:not(.bcp-trigger-btn)")
            ?.click();
        });
      }}
    >
      <BlossomColorPicker
        adaptivePositioning
        animationDuration={220}
        colors={PALETTE}
        coreSize={42}
        openOnHover={false}
        petalSize={34}
        showShadeSlider
        value={value}
        onChange={(color: BlossomColorPickerColor) => studio.setPickerColor(color, color.hex)}
      />
    </div>
  );
}

function Tools({ studio }: Props): JSX.Element {
  const tool = studio.store.use((state) => state.tool);
  const mode = studio.store.use((state) => state.mode);
  const panel = studio.store.use((state) => state.panel);
  const hasSelection = studio.store.use((state) => state.hasSelection);
  const assistVisible = studio.store.use((state) => state.assistVisible);
  return (
    <nav className="pill tools" aria-label="Painting tools">
      <IconButton
        label="Brush"
        tip="Brush (B). Click again or right-click for settings"
        onMenu={() => studio.openToolPanel("paint")}
        tile
        active={mode === "paint" && tool === "paint"}
        onClick={() => studio.pickTool("paint")}
      >
        <Pen size={22} strokeWidth={1.75} />
      </IconButton>
      <IconButton
        label="Eraser"
        tip="Eraser (E). Click again or right-click for settings"
        onMenu={() => studio.openToolPanel("erase")}
        tile
        active={mode === "paint" && tool === "erase"}
        onClick={() => studio.pickTool("erase")}
      >
        <Eraser size={22} strokeWidth={1.75} />
      </IconButton>
      <IconButton
        label="Smudge"
        tip="Smudge (S). Click again or right-click for settings"
        onMenu={() => studio.openToolPanel("smudge")}
        tile
        className="desktop-only"
        active={mode === "paint" && tool === "smudge"}
        onClick={() => studio.pickTool("smudge")}
      >
        <Fingerprint size={22} strokeWidth={1.75} />
      </IconButton>
      <IconButton
        label="Paint bucket"
        tip="Paint bucket (F)"
        tile
        className="desktop-only"
        active={mode === "fill"}
        onClick={() => studio.pickFill()}
      >
        <PaintBucket size={22} strokeWidth={1.75} />
      </IconButton>
      <IconButton
        label="Select"
        tip="Select (L). Click again or right-click for options"
        onMenu={() => studio.openSelectPanel()}
        tile
        active={mode === "select"}
        onClick={() => studio.pickSelect()}
      >
        <LassoSelect size={22} strokeWidth={1.75} />
        {hasSelection && <span className="selection-dot" data-testid="selection-dot" />}
      </IconButton>
      <IconButton
        label="Transform"
        tip="Transform (T)"
        tile
        active={mode === "transform"}
        onClick={() => void studio.beginTransform()}
      >
        <Move size={22} strokeWidth={1.75} />
      </IconButton>
      <IconButton
        label="Assist"
        tip="Assist"
        tile
        active={panel === "settings"}
        onClick={() => (assistVisible ? studio.togglePanel("settings") : studio.openAssist())}
      >
        <DraftingCompass size={22} strokeWidth={1.75} />
      </IconButton>
      <ColorPicker studio={studio} />
      <IconButton
        label="Eyedropper"
        tip="Eyedropper (I)"
        tile
        className="desktop-only"
        active={mode === "pick"}
        onClick={() => studio.pickColor()}
      >
        <Pipette size={22} strokeWidth={1.75} />
      </IconButton>
      <IconButton
        label="More"
        tile
        active={panel === "more"}
        onClick={() => studio.togglePanel("more")}
      >
        <Ellipsis size={22} strokeWidth={1.75} />
      </IconButton>
      <IconButton
        label="Layers"
        tile
        className="console-only"
        active={panel === "layers"}
        onClick={() => studio.togglePanel("layers")}
      >
        <Layers size={20} strokeWidth={1.75} />
      </IconButton>
    </nav>
  );
}

function useFullscreen(): boolean {
  const [fullscreen, setFullscreen] = useState(false);
  useEffect(() => {
    const update = () => setFullscreen(document.fullscreenElement !== null);
    document.addEventListener("fullscreenchange", update);
    return () => document.removeEventListener("fullscreenchange", update);
  }, []);
  return fullscreen;
}

function ViewPill({ studio }: Props): JSX.Element {
  const rotated = useSyncExternalStore(
    (listener) => studio.subscribeView(listener),
    () => Math.abs(studio.view.rotation) > 0.002,
  );
  const hand = studio.store.use((state) => state.mode === "hand");
  return (
    <div className="pill view-pill">
      <IconButton label="Fit" tip="Fit to screen (0)" onClick={() => studio.fit()}>
        <Scan size={18} strokeWidth={1.75} />
      </IconButton>
      <IconButton label="Zoom out" repeat onClick={() => studio.zoomBy(1 / ZOOM_STEP)}>
        <Minus size={18} strokeWidth={1.75} />
      </IconButton>
      <ZoomReadout studio={studio} />
      <IconButton label="Zoom in" repeat onClick={() => studio.zoomBy(ZOOM_STEP)}>
        <Plus size={18} strokeWidth={1.75} />
      </IconButton>
      <IconButton
        label="Hand"
        tip="Hand: drag to move the view"
        active={hand}
        onClick={() => studio.toggleHandTool()}
      >
        <Hand size={18} strokeWidth={1.75} />
      </IconButton>
      {rotated && (
        <IconButton label="Reset rotation" onClick={() => studio.resetRotation()}>
          <RotateCcw size={18} strokeWidth={1.75} />
        </IconButton>
      )}
    </div>
  );
}

function TopBar({ studio }: Props): JSX.Element {
  // Undo backs out of a transform in progress, which the history does not know about yet.
  const canUndo = studio.store.use(
    (state) =>
      state.canUndo || state.mode === "transform" || (state.mode === "mark" && state.markCount > 0),
  );
  const canRedo = studio.store.use((state) => state.canRedo);
  const panel = studio.store.use((state) => state.panel);
  const fullscreen = useFullscreen();
  return (
    <header className="top chrome">
      <div className="top-left">
        <BrandMark onClick={() => studio.openSketchbook()} />
        <ViewPill studio={studio} />
      </div>
      <div className="pill actions">
        <IconButton
          label="Undo"
          tip={keys("Undo (Ctrl Z)")}
          repeat
          disabled={!canUndo}
          onClick={() => studio.undo()}
        >
          <Undo2 size={20} strokeWidth={1.75} />
        </IconButton>
        <IconButton
          label="Redo"
          tip={keys("Redo (Ctrl Y)")}
          repeat
          disabled={!canRedo}
          onClick={() => studio.redo()}
        >
          <Redo2 size={20} strokeWidth={1.75} />
        </IconButton>
        <IconButton label="New painting" onClick={() => studio.openNewDialog()}>
          <FilePlus2 size={20} strokeWidth={1.75} />
        </IconButton>
        <IconButton
          label="File"
          active={panel === "file"}
          onClick={() => studio.togglePanel("file")}
        >
          <FolderOpen size={20} strokeWidth={1.75} />
        </IconButton>
        {document.fullscreenEnabled && (
          <IconButton
            label={fullscreen ? "Exit fullscreen" : "Fullscreen"}
            active={fullscreen}
            onClick={() => {
              const change =
                document.fullscreenElement === null
                  ? document.documentElement.requestFullscreen()
                  : document.exitFullscreen();
              void change.catch(() => {});
            }}
          >
            {fullscreen ? (
              <Minimize2 size={20} strokeWidth={1.75} />
            ) : (
              <Maximize2 size={20} strokeWidth={1.75} />
            )}
          </IconButton>
        )}
      </div>
    </header>
  );
}

function ToolPanel({ studio }: Props): JSX.Element {
  const tool = studio.store.use((state) => state.tool);
  const color = studio.store.use((state) => state.color);
  const size = studio.store.use((state) => state.size);
  const opacity = studio.store.use((state) => state.opacity[state.tool]);
  const stabilization = studio.store.use((state) => state.stabilization);
  const Icon = tool === "erase" ? Eraser : tool === "smudge" ? Fingerprint : Pen;
  const title = tool === "erase" ? "Eraser" : tool === "smudge" ? "Smudge" : "Brush";
  return (
    <section className="panel" aria-label={title}>
      <div className="panel-head">
        <h2>
          <Icon size={18} strokeWidth={1.75} />
          {title}
        </h2>
        {tool !== "smudge" && (
          <StrokePreview color={color} size={size} opacity={opacity} tool={tool} />
        )}
      </div>
      {tool !== "smudge" && <BrushShelf studio={studio} tool={tool} />}
      <div className="grid console-only">
        <button type="button" onClick={() => studio.pickColor()}>
          Pick color
        </button>
        <button type="button" onClick={() => studio.pickFill()}>
          Paint bucket
        </button>
        <button
          type="button"
          aria-pressed={tool === "smudge"}
          onClick={() => studio.selectTool(tool === "smudge" ? "paint" : "smudge")}
        >
          Smudge
        </button>
      </div>
      <StepperRange
        label="Size"
        value={sizeToSlider(size)}
        display={`${size} px`}
        min={0}
        max={1}
        step={0.01}
        onStep={(direction) => studio.setSize(stepSize(size, direction))}
        onChange={(value) => studio.setSize(sliderToSize(value))}
      />
      <StepperRange
        label={tool === "smudge" ? "Strength" : "Opacity"}
        value={opacity}
        display={percent(opacity)}
        min={0.02}
        max={1}
        step={0.01}
        onChange={(value) => studio.setOpacity(value)}
      />
      <StepperRange
        label="Stabilization"
        value={stabilization}
        display={stabilization === 0 ? "Off" : percent(stabilization)}
        min={0}
        max={1}
        step={0.01}
        onChange={(value) => studio.setStabilization(value)}
      />
    </section>
  );
}

const SELECT_SHAPES = [
  { id: "lasso", label: "Lasso" },
  { id: "rectangle", label: "Rectangle" },
  { id: "ellipse", label: "Ellipse" },
  { id: "wand", label: "Wand" },
] as const;

const SELECT_MODES = [
  { id: "new", label: "New" },
  { id: "add", label: "Add" },
  { id: "subtract", label: "Remove" },
] as const;

/** Small on purpose: it stays while you select, so the area being selected is never hidden. */
function SelectPanel({ studio }: Props): JSX.Element {
  const shape = studio.store.use((state) => state.selectShape);
  const mode = studio.store.use((state) => state.selectMode);
  const hasSelection = studio.store.use((state) => state.hasSelection);
  const tolerance = studio.store.use((state) => state.wandTolerance);
  const contiguous = studio.store.use((state) => state.wandContiguous);
  const allLayers = studio.store.use((state) => state.wandAllLayers);
  const edge = studio.store.use((state) => state.selectEdge);
  const painting = studio.store.use((state) => state.painting);
  const [more, setMore] = useState(false);

  // The longer list is for choosing, and selecting needs the room back.
  useEffect(() => {
    if (painting) setMore(false);
  }, [painting]);

  return (
    <section className="panel select-panel" aria-label="Select">
      {more && (
        <div className="select-group select-more">
          <div className="grid three">
            <button
              type="button"
              disabled={!hasSelection}
              onClick={() => studio.changeSelectionEdge("feather")}
            >
              Soften
            </button>
            <button
              type="button"
              disabled={!hasSelection}
              onClick={() => studio.changeSelectionEdge("grow")}
            >
              Grow
            </button>
            <button
              type="button"
              disabled={!hasSelection}
              onClick={() => studio.changeSelectionEdge("shrink")}
            >
              Shrink
            </button>
          </div>
          <StepperRange
            label="Edge amount"
            value={Math.min(edge, 64)}
            display={`${edge} px`}
            min={1}
            max={64}
            step={1}
            onChange={(value) => studio.setSelectEdge(value)}
          />
          <div className="grid three">
            <button type="button" onClick={() => studio.selectAll()}>
              All
            </button>
            <button type="button" onClick={() => studio.invertSelection()}>
              Invert
            </button>
            <button type="button" onClick={() => studio.selectLayerPaint()}>
              Layer paint
            </button>
          </div>
          <div className="grid four-even">
            <button type="button" onClick={() => void studio.copy()}>
              Copy
            </button>
            <button type="button" disabled={!hasSelection} onClick={() => void studio.copy(true)}>
              Cut
            </button>
            <button type="button" onClick={() => void studio.paste()}>
              Paste
            </button>
            <button type="button" disabled={!hasSelection} onClick={() => studio.eraseSelected()}>
              Clear
            </button>
          </div>
          <p className="hint">Brushes, the eraser, and transforms stay inside the selection.</p>
        </div>
      )}
      {shape === "wand" && (
        <div className="select-group select-wand">
          <StepperRange
            label="Tolerance"
            value={tolerance}
            display={String(tolerance)}
            min={0}
            max={255}
            step={1}
            onChange={(value) => studio.setWandOptions({ wandTolerance: value })}
          />
          <div className="select-switches">
            <Switch
              label="Only connected"
              checked={contiguous}
              onChange={(value) => studio.setWandOptions({ wandContiguous: value })}
            />
            <Switch
              label="All layers"
              checked={allLayers}
              onChange={(value) => studio.setWandOptions({ wandAllLayers: value })}
            />
          </div>
        </div>
      )}
      <div className="segments" role="group" aria-label="Shape">
        {SELECT_SHAPES.map(({ id, label }) => (
          <button
            key={id}
            type="button"
            aria-pressed={shape === id}
            onClick={() => studio.setSelectShape(id)}
          >
            {label}
          </button>
        ))}
      </div>
      <div className="select-row">
        <div className="segments" role="group" aria-label="Combine">
          {SELECT_MODES.map(({ id, label }) => (
            <button
              key={id}
              type="button"
              aria-pressed={mode === id}
              onClick={() => studio.setSelectMode(id)}
            >
              {label}
            </button>
          ))}
        </div>
        <button type="button" disabled={!hasSelection} onClick={() => studio.deselect()}>
          Deselect
        </button>
        <button
          type="button"
          className="select-more-button"
          aria-label="More selection options"
          aria-expanded={more}
          onClick={() => setMore(!more)}
        >
          <ChevronDown size={18} strokeWidth={1.75} />
        </button>
      </div>
    </section>
  );
}

/** A selection silently limits painting, so it has to say so wherever the tools have gone. */
function SelectionChip({ studio }: Props): JSX.Element | null {
  const hasSelection = studio.store.use((state) => state.hasSelection);
  const panel = studio.store.use((state) => state.panel);
  const mode = studio.store.use((state) => state.mode);
  if (!hasSelection || panel === "select" || mode === "transform") return null;
  return (
    <div className="selection-chip chrome" data-testid="selection-chip">
      <LassoSelect size={16} strokeWidth={1.75} />
      <span>Selection on</span>
      <button type="button" onClick={() => studio.deselect()}>
        Deselect
      </button>
    </div>
  );
}

function MorePanel({ studio }: Props): JSX.Element {
  const hand = studio.store.use((state) => state.hand);
  const valueCheck = studio.store.use((state) => state.valueCheck);
  const dim = studio.store.use((state) => state.dimWorkspace);
  const mirrored = useSyncExternalStore(
    (listener) => studio.subscribeView(listener),
    () => studio.view.mirrored === true,
  );
  return (
    <section className="panel" aria-label="More options">
      <h2>More</h2>
      <button
        type="button"
        className="wide"
        aria-pressed={hand === "left"}
        onClick={() => studio.toggleHand()}
      >
        Left-handed layout
      </button>
      <div className="grid">
        <button type="button" aria-pressed={mirrored} onClick={() => studio.toggleMirror()}>
          Mirror view
        </button>
        <button type="button" aria-pressed={valueCheck} onClick={() => studio.toggleValueCheck()}>
          Check values
        </button>
        <button type="button" aria-pressed={dim} onClick={() => studio.toggleDimWorkspace()}>
          Dim workspace
        </button>
        <button type="button" onClick={() => studio.openHistory()}>
          History
        </button>
      </div>
      <div className="grid">
        <button type="button" onClick={() => studio.openAdjust("adjustHsl")}>
          Hue and saturation
        </button>
        <button type="button" onClick={() => studio.openAdjust("adjustLevels")}>
          Levels
        </button>
        <button type="button" onClick={() => studio.openAdjust("adjustBlur")}>
          Blur
        </button>
      </div>
      <p className="hint">
        Two fingers tap to undo, and three to redo. Space or two fingers move the view.
      </p>
    </section>
  );
}

function FilePanel({ studio }: Props): JSX.Element {
  const recording = studio.store.use((state) => state.historyEnabled);
  const paused = studio.store.use((state) => state.historyPaused);
  const project = useRef<HTMLInputElement>(null);
  const image = useRef<HTMLInputElement>(null);

  /** The canvas is what matters next, so each action closes the panel. */
  const finish = (action: () => void) => {
    studio.openPanel(null);
    action();
  };
  const chosen = (event: ChangeEvent<HTMLInputElement>, use: (file: File) => void) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (file !== undefined) finish(() => use(file));
  };

  return (
    <section className="panel file-panel" aria-label="File">
      <h2>Painting</h2>
      <p className="hint">
        Every painting stays in your Sketchbook, in this browser. Download one to keep it elsewhere.
      </p>
      <button
        type="button"
        className="primary wide with-icon"
        onClick={() => studio.openNewDialog()}
      >
        <FilePlus2 size={18} strokeWidth={1.75} />
        New painting
      </button>
      <div className="grid">
        <button type="button" onClick={() => finish(() => studio.openSketchbook())}>
          Sketchbook
        </button>
        <button type="button" onClick={() => project.current?.click()}>
          Open
        </button>
        <button type="button" onClick={() => image.current?.click()}>
          Import
        </button>
        <button type="button" onClick={() => finish(() => studio.openDialog("export"))}>
          Export
        </button>
        <button type="button" onClick={() => finish(() => studio.openDialog("paper"))}>
          Paper
        </button>
        <button type="button" onClick={() => finish(() => studio.openDialog("canvasSize"))}>
          Canvas size
        </button>
        <button type="button" onClick={() => finish(() => studio.openDialog("canvasScale"))}>
          Scale
        </button>
        <button type="button" onClick={() => finish(() => studio.beginCrop())}>
          Crop
        </button>
        {recording ? (
          <>
            <button
              type="button"
              onClick={() => finish(() => void studio.setHistoryPaused(!paused))}
            >
              {paused ? "Resume recording" : "Pause recording"}
            </button>
            <button type="button" onClick={() => finish(() => studio.openDialog("recording"))}>
              Delete recording
            </button>
          </>
        ) : (
          <button type="button" onClick={() => finish(() => void studio.setHistoryEnabled(true))}>
            Start recording
          </button>
        )}
      </div>
      <input
        ref={project}
        aria-label="Open painting file"
        className="hidden"
        type="file"
        accept=".blossom,.psd,.zip,image/*"
        onChange={(event) => chosen(event, (file) => void studio.openFile(file))}
      />
      <input
        ref={image}
        aria-label="Import image file"
        className="hidden"
        type="file"
        accept="image/*"
        onChange={(event) => chosen(event, (file) => void studio.importImage(file))}
      />
    </section>
  );
}

function LayerThumbnail({
  studio,
  layer,
  mask = false,
}: {
  readonly studio: Studio;
  readonly layer: LayerInfo;
  readonly mask?: boolean;
}): JSX.Element {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const draw = () => {
      const image = studio.thumbnail(layer.id, mask);
      const element = canvas.current;
      if (image === undefined || element === null) return;
      element.width = image.width;
      element.height = image.height;
      element.getContext("2d")?.putImageData(image, 0, 0);
    };
    draw();
    return studio.subscribeThumbnails(draw);
  }, [layer.id, mask, studio]);
  return <canvas ref={canvas} aria-hidden="true" />;
}

interface LayerPress {
  readonly id: number;
  readonly index: number;
  readonly x: number;
  readonly y: number;
  active: boolean;
}

function GroupSettings({ studio, group }: Props & { readonly group: GroupInfo }): JSX.Element {
  const gesture = useRef(0);
  return (
    <section className="panel" aria-label="Group settings">
      <label className="field">
        Name
        <input
          key={group.id}
          defaultValue={group.name}
          maxLength={80}
          onBlur={(event) => {
            const value = event.target.value.trim();
            if (value !== "" && value !== group.name) {
              studio.changeGroup(group.id, { field: "name", value });
            }
          }}
        />
      </label>
      <StepperRange
        label="Group opacity"
        value={group.opacity}
        display={percent(group.opacity)}
        min={0}
        max={1}
        step={0.01}
        onPress={() => {
          gesture.current = studio.beginGesture();
        }}
        onChange={(value) =>
          studio.changeGroup(
            group.id,
            { field: "opacity", value },
            gesture.current === 0 ? null : gesture.current,
          )
        }
      />
      <div className="field">
        Blend
        <Select
          label="Blend"
          value={group.blend}
          options={GROUP_BLEND_OPTIONS}
          onChange={(value) => studio.changeGroup(group.id, { field: "blend", value })}
        />
      </div>
      <Switch
        label="Show what is inside"
        checked={!group.collapsed}
        onChange={(open) => studio.setGroupCollapsed(group.id, !open)}
      />
      <Switch
        label="Locked"
        checked={group.locked}
        onChange={(value) => studio.changeGroup(group.id, { field: "locked", value })}
      />
      <div className="grid three">
        <IconButton
          label="Move group up"
          tile
          disabled={!studio.canMoveSelection(1)}
          onClick={() => studio.moveSelection(1)}
        >
          <ArrowUp size={20} strokeWidth={1.75} />
        </IconButton>
        <IconButton
          label="Move group down"
          tile
          disabled={!studio.canMoveSelection(-1)}
          onClick={() => studio.moveSelection(-1)}
        >
          <ArrowDown size={20} strokeWidth={1.75} />
        </IconButton>
        <IconButton label="Duplicate group" tile onClick={() => studio.duplicateLayers([group.id])}>
          <CopyPlus size={20} strokeWidth={1.75} />
        </IconButton>
        <IconButton label="Merge group" tile onClick={() => studio.mergeGroup(group.id)}>
          <Merge size={20} strokeWidth={1.75} />
        </IconButton>
        <IconButton label="Ungroup" tile onClick={() => studio.ungroup(group.id)}>
          <FolderMinus size={20} strokeWidth={1.75} />
        </IconButton>
        <IconButton
          label="Delete group"
          tile
          className="danger"
          onClick={() => studio.removeLayers([group.id])}
        >
          <Trash2 size={20} strokeWidth={1.75} />
        </IconButton>
      </div>
    </section>
  );
}

function MaskSettings({ studio, layer }: Props & { readonly layer: LayerInfo }): JSX.Element {
  const editingMask = studio.store.use((state) => state.editingMask);
  const mask = layer.mask;
  if (mask === null) {
    return (
      <button
        type="button"
        className="add-mask"
        disabled={layer.frozen}
        onClick={() => studio.addMask(layer.id)}
      >
        <SquareDashed size={17} strokeWidth={1.75} />
        Add mask
      </button>
    );
  }
  return (
    <>
      <div className="segmented" role="group" aria-label="Paint on">
        <button
          type="button"
          aria-pressed={!editingMask}
          onClick={() => studio.selectLayer(layer.id)}
        >
          Layer
        </button>
        <button type="button" aria-pressed={editingMask} onClick={() => studio.pickMask(layer.id)}>
          Mask
        </button>
      </div>
      <Switch
        label="Use the mask"
        checked={mask.enabled}
        onChange={(enabled) => studio.setMaskEnabled(layer.id, enabled)}
      />
      <div className="grid three">
        <IconButton
          label="Invert mask"
          tile
          disabled={layer.frozen}
          onClick={() => studio.invertMask(layer.id)}
        >
          <Contrast size={20} strokeWidth={1.75} />
        </IconButton>
        <IconButton
          label="Apply mask"
          tile
          disabled={layer.frozen || !mask.enabled}
          onClick={() => studio.applyMask(layer.id)}
        >
          <Check size={20} strokeWidth={1.75} />
        </IconButton>
        <IconButton
          label="Delete mask"
          tile
          disabled={layer.frozen}
          onClick={() => studio.removeMask(layer.id)}
        >
          <Trash2 size={20} strokeWidth={1.75} />
        </IconButton>
      </div>
    </>
  );
}

function LayerRail({
  studio,
  renaming,
  onRenamed,
}: Props & { readonly renaming: number | null; readonly onRenamed: () => void }): JSX.Element {
  const layers = studio.store.use((state) => state.layers);
  const groups = studio.store.use((state) => state.groups);
  const root = studio.store.use((state) => state.root);
  const activeLayerId = studio.store.use((state) => state.activeLayerId);
  const selectedGroup = studio.store.use((state) => state.selectedGroup);
  const editingMask = studio.store.use((state) => state.editingMask);
  const panel = studio.store.use((state) => state.panel);
  const gesture = useRef(0);
  const list = useRef<HTMLOListElement>(null);
  const nameField = useRef<HTMLInputElement>(null);
  const press = useRef<LayerPress | null>(null);
  const dragged = useRef(false);
  const [drag, setDrag] = useState<{ readonly id: number; readonly gap: number } | null>(null);
  const rows = buildRows(layers, groups, root);
  const active = layers.find(({ id }) => id === activeLayerId);
  const group = groups.find(({ id }) => id === selectedGroup);
  const open = panel === "layers";

  useEffect(() => {
    list.current
      ?.querySelector('[aria-current="true"]')
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeLayerId, layers.length]);

  useEffect(() => {
    if (renaming === null || !open) return;
    if (renaming !== activeLayerId && renaming !== selectedGroup) return;
    nameField.current?.focus();
    nameField.current?.select();
    onRenamed();
  }, [renaming, activeLayerId, selectedGroup, open, onRenamed]);

  /** Dragging is for a mouse or pen. A finger on this list is scrolling it, or holding for the menu. */
  const pressRow = (event: PointerEvent<HTMLButtonElement>, row: Row, index: number) => {
    const id = row.kind === "layer" ? row.layer.id : row.group.id;
    if (event.pointerType === "touch") {
      armHold(event, row);
      return;
    }
    if (event.button !== 0) return;
    press.current = { id, index, x: event.clientX, y: event.clientY, active: false };
  };

  const openRowMenu = (row: Row, x: number, y: number) => {
    if (row.kind === "layer") {
      studio.selectLayer(row.layer.id);
      studio.openLayerMenu(row.layer.id, x, y);
    } else {
      studio.pickGroup(row.group.id);
      studio.openGroupMenu(row.group.id, x, y);
    }
  };

  const armHold = (event: PointerEvent<HTMLButtonElement>, row: Row) => {
    const { clientX, clientY } = event;
    const timer = setTimeout(() => {
      dragged.current = true;
      openRowMenu(row, clientX, clientY);
    }, LAYER_HOLD_MS);
    const stop = () => {
      clearTimeout(timer);
      window.removeEventListener("pointerup", stop);
      window.removeEventListener("pointercancel", stop);
      window.removeEventListener("pointermove", moved);
    };
    const moved = (next: globalThis.PointerEvent) => {
      if (Math.hypot(next.clientX - clientX, next.clientY - clientY) > LAYER_DRAG_PX) stop();
    };
    window.addEventListener("pointerup", stop);
    window.addEventListener("pointercancel", stop);
    window.addEventListener("pointermove", moved);
  };

  const moveLayerDrag = (event: PointerEvent<HTMLButtonElement>) => {
    const current = press.current;
    if (current === null) return;
    if (!current.active) {
      if (Math.hypot(event.clientX - current.x, event.clientY - current.y) < LAYER_DRAG_PX) return;
      current.active = true;
      dragged.current = true;
      event.currentTarget.setPointerCapture(event.pointerId);
    }
    const items = [...(list.current?.children ?? [])];
    const sideways =
      list.current !== null && getComputedStyle(list.current).flexDirection === "row";
    const position = sideways ? event.clientX : event.clientY;
    let gap = items.findIndex((row) => {
      const box = row.getBoundingClientRect();
      return position < (sideways ? box.left + box.width / 2 : box.top + box.height / 2);
    });
    if (gap < 0) gap = items.length;
    setDrag({ id: current.id, gap });
  };

  const cancelLayerDrag = () => {
    press.current = null;
    setDrag(null);
  };

  const endLayerDrag = () => {
    const current = press.current;
    const gap = drag?.gap;
    cancelLayerDrag();
    if (current === null || !current.active || gap === undefined) return;
    if (gap === current.index || gap === current.index + 1) return;
    const depth = rows[gap - 1]?.depth ?? 0;
    const placement = placementAtGap(rows, gap, depth, [current.id], groups, root);
    if (placement !== null) studio.placeNodes([current.id], placement.parent, placement.index);
  };

  return (
    <aside className="layer-rail chrome" data-open={open} aria-label="Layers">
      {open && (
        <ol className="layer-names" aria-label="Layer list">
          {rows.map((row) => {
            const id = row.kind === "layer" ? row.layer.id : row.group.id;
            const name = row.kind === "layer" ? row.layer.name : row.group.name;
            const current = row.kind === "layer" ? id === activeLayerId : id === selectedGroup;
            return (
              <li key={`${row.kind}:${id}`}>
                <button
                  type="button"
                  aria-label={`Go to ${name}`}
                  aria-current={current ? "true" : undefined}
                  style={{ paddingLeft: 12 + row.depth * 14 }}
                  onClick={() =>
                    row.kind === "layer" ? studio.selectLayer(id) : studio.pickGroup(id)
                  }
                >
                  {row.kind === "group" && <Folder size={15} strokeWidth={1.75} />}
                  <span>{name}</span>
                </button>
              </li>
            );
          })}
        </ol>
      )}
      {open && group !== undefined && <GroupSettings studio={studio} group={group} />}
      {open && group === undefined && active !== undefined && (
        <section className="panel" aria-label="Layer settings">
          <label className="field">
            Name
            <input
              ref={nameField}
              key={active.id}
              defaultValue={active.name}
              maxLength={80}
              onBlur={(event) => {
                const value = event.target.value.trim();
                if (value !== "" && value !== active.name) {
                  studio.changeLayer(active.id, { field: "name", value });
                }
              }}
            />
          </label>
          <StepperRange
            label="Layer opacity"
            value={active.opacity}
            display={percent(active.opacity)}
            min={0}
            max={1}
            step={0.01}
            onPress={() => {
              gesture.current = studio.beginGesture();
            }}
            onChange={(value) =>
              studio.changeLayer(
                active.id,
                { field: "opacity", value },
                gesture.current === 0 ? null : gesture.current,
              )
            }
          />
          <div className="field">
            Blend
            <Select
              label="Blend"
              value={active.blend}
              options={BLEND_MODES.map(({ id, label }) => ({ value: id, label }))}
              onChange={(value) => studio.changeLayer(active.id, { field: "blend", value })}
            />
          </div>
          <Switch
            label="Clip to the layer below"
            checked={active.clipped}
            disabled={layers.indexOf(active) <= 0}
            onChange={(value) => studio.changeLayer(active.id, { field: "clipped", value })}
          />
          <Switch
            label="Paint only on existing paint"
            checked={active.alphaLocked}
            onChange={(value) => studio.changeLayer(active.id, { field: "alphaLocked", value })}
          />
          <MaskSettings studio={studio} layer={active} />
          <div className="grid three">
            <IconButton
              label="Move layer up"
              tile
              disabled={!studio.canMoveSelection(1)}
              onClick={() => studio.moveSelection(1)}
            >
              <ArrowUp size={20} strokeWidth={1.75} />
            </IconButton>
            <IconButton
              label="Move layer down"
              tile
              disabled={!studio.canMoveSelection(-1)}
              onClick={() => studio.moveSelection(-1)}
            >
              <ArrowDown size={20} strokeWidth={1.75} />
            </IconButton>
            <IconButton
              label="Duplicate layer"
              tile
              onClick={() => studio.duplicateLayer(activeLayerId)}
            >
              <CopyPlus size={20} strokeWidth={1.75} />
            </IconButton>
            <IconButton
              label="Merge down"
              tile
              disabled={!studio.canMergeDown(activeLayerId)}
              onClick={() => studio.mergeDown(activeLayerId)}
            >
              <Merge size={20} strokeWidth={1.75} />
            </IconButton>
            <IconButton label="Group" tile onClick={() => studio.newGroup([activeLayerId])}>
              <FolderPlus size={20} strokeWidth={1.75} />
            </IconButton>
            <IconButton
              label="Delete layer"
              tile
              className="danger"
              disabled={layers.length <= 1}
              onClick={() => studio.removeLayer(activeLayerId)}
            >
              <Trash2 size={20} strokeWidth={1.75} />
            </IconButton>
          </div>
        </section>
      )}
      <nav className="pill layer-stack">
        <IconButton
          label="Layers"
          tile
          className="desktop-only"
          active={open}
          onClick={() => studio.togglePanel("layers")}
        >
          <Layers size={20} strokeWidth={1.75} />
        </IconButton>
        <ol ref={list}>
          {rows.map((row, index) => {
            const id = row.kind === "layer" ? row.layer.id : row.group.id;
            const drop =
              drag?.gap === index
                ? "before"
                : drag?.gap === index + 1 && index === rows.length - 1
                  ? "after"
                  : undefined;
            if (row.kind === "group") {
              const { group: info } = row;
              return (
                <li
                  key={`group:${id}`}
                  data-drop={drop}
                  data-dragging={drag?.id === id}
                  data-grouped={row.depth > 0}
                >
                  <button
                    type="button"
                    className="thumbnail group-thumbnail"
                    aria-label={`Select ${info.name}`}
                    aria-current={id === selectedGroup ? "true" : undefined}
                    aria-expanded={!info.collapsed}
                    data-hidden={!info.shown || !info.visible}
                    data-tip={info.name}
                    onClick={() => {
                      if (dragged.current) {
                        dragged.current = false;
                        return;
                      }
                      if (id === selectedGroup) studio.setGroupCollapsed(id, !info.collapsed);
                      else studio.pickGroup(id);
                    }}
                    onContextMenu={(event) => {
                      event.preventDefault();
                      openRowMenu(row, event.clientX, event.clientY);
                    }}
                    onPointerDown={(event) => pressRow(event, row, index)}
                    onPointerMove={moveLayerDrag}
                    onPointerUp={endLayerDrag}
                    onPointerCancel={cancelLayerDrag}
                  >
                    {info.collapsed ? (
                      <Folder size={20} strokeWidth={1.75} />
                    ) : (
                      <FolderOpen size={20} strokeWidth={1.75} />
                    )}
                    {info.collapsed && <span className="group-count">{row.count}</span>}
                  </button>
                  <button
                    type="button"
                    className="layer-eye"
                    aria-label={info.visible ? `Hide ${info.name}` : `Show ${info.name}`}
                    aria-pressed={!info.visible}
                    data-tip={info.visible ? "Hide" : "Show"}
                    onClick={() =>
                      studio.changeGroup(id, { field: "visible", value: !info.visible })
                    }
                  >
                    {info.visible ? (
                      <Eye size={14} strokeWidth={1.75} />
                    ) : (
                      <EyeOff size={14} strokeWidth={1.75} />
                    )}
                  </button>
                </li>
              );
            }
            const { layer } = row;
            const isActive = selectedGroup === null && layer.id === activeLayerId;
            return (
              <li
                key={layer.id}
                data-drop={drop}
                data-dragging={drag?.id === id}
                data-grouped={row.depth > 0}
              >
                <button
                  type="button"
                  className="thumbnail"
                  aria-label={`Select ${layer.name}`}
                  aria-current={isActive ? "true" : undefined}
                  data-hidden={!layer.shown}
                  data-clipped={layer.clipped}
                  data-tip={layer.name}
                  onClick={() => {
                    if (dragged.current) dragged.current = false;
                    else studio.selectLayer(layer.id);
                  }}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    openRowMenu(row, event.clientX, event.clientY);
                  }}
                  onPointerDown={(event) => pressRow(event, row, index)}
                  onPointerMove={moveLayerDrag}
                  onPointerUp={endLayerDrag}
                  onPointerCancel={cancelLayerDrag}
                >
                  <LayerThumbnail studio={studio} layer={layer} />
                  {layer.mask !== null && (
                    <span
                      className="mask-badge"
                      data-target={isActive && editingMask}
                      data-off={!layer.mask.enabled}
                    >
                      <LayerThumbnail studio={studio} layer={layer} mask />
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  className="layer-eye"
                  aria-label={layer.visible ? `Hide ${layer.name}` : `Show ${layer.name}`}
                  aria-pressed={!layer.visible}
                  data-tip={layer.visible ? "Hide" : "Show"}
                  onClick={() =>
                    studio.changeLayer(layer.id, { field: "visible", value: !layer.visible })
                  }
                >
                  {layer.visible ? (
                    <Eye size={14} strokeWidth={1.75} />
                  ) : (
                    <EyeOff size={14} strokeWidth={1.75} />
                  )}
                </button>
              </li>
            );
          })}
        </ol>
        <IconButton label="Add layer" tile onClick={() => studio.addLayer()}>
          <Plus size={22} strokeWidth={1.75} />
        </IconButton>
      </nav>
    </aside>
  );
}

function ModelSelect({ studio }: Props): JSX.Element {
  const model = studio.store.use((state) => state.model);
  const models = studio.store.use((state) => state.models);
  const loaded = new Set(models.map(({ id }) => id));
  const recommended = RECOMMENDED_MODELS.filter(({ id }) => models.length === 0 || loaded.has(id));
  const options: ComboOption[] = [
    ...recommended.map(({ id, name, cost }) => ({
      id,
      name,
      detail: `~${cost}`,
      group: "Recommended",
    })),
    ...models
      .filter(({ id }) => !isRecommended(id))
      .map(({ id, name }) => ({ id, name, group: "All models" })),
  ];
  const known = options.find(({ id }) => id === model);
  const chosen = RECOMMENDED_MODELS.find(({ id }) => id === model);
  return (
    <div className="field">
      Model
      <Combobox
        label="Model"
        value={model}
        display={known?.name ?? model}
        options={options}
        placeholder="Search models"
        onChange={(id) => studio.setModel(id)}
      />
      {chosen !== undefined && (
        <span className="hint">
          Usually about {chosen.cost} and {chosen.wait} a suggestion
        </span>
      )}
    </div>
  );
}

function SettingsPanel({ studio }: Props): JSX.Element {
  const key = studio.store.use((state) => state.key);
  const modelsError = studio.store.use((state) => state.modelsError);
  const mode = studio.store.use((state) => state.assistMode);
  const automatic = studio.store.use((state) => state.assist.automatic);
  const idleMs = studio.store.use((state) => state.assist.idleMs);
  const draft = useRef<HTMLInputElement>(null);
  const hint = ASSIST_MODES.find(({ id }) => id === mode)?.hint;

  return (
    <section className="panel assist-panel" aria-label="Assist settings">
      <h2>
        <span className="panel-icon">
          <DraftingCompass size={17} strokeWidth={1.75} />
        </span>
        Assist
      </h2>
      {key === null && (
        <>
          <p className="hint">
            AI suggestions use your own OpenRouter account. Asking for one sends an image of your
            painting to the model through OpenRouter. Your key stays in this browser.
          </p>
          {canUseOAuth() && (
            <button type="button" className="primary wide" onClick={() => void startOAuth()}>
              Connect OpenRouter
            </button>
          )}
          <form
            className="key-form"
            onSubmit={(event) => {
              event.preventDefault();
              studio.setKey(draft.current?.value ?? null);
            }}
          >
            <input
              ref={draft}
              aria-label="OpenRouter key"
              type="password"
              placeholder="Or paste a key"
              autoComplete="off"
            />
            <button type="submit">Connect</button>
          </form>
          <button type="button" className="wide" onClick={() => studio.setAssistVisible(false)}>
            Hide Assist
          </button>
        </>
      )}
      {key !== null && (
        <>
          <div className="field">
            Suggestion
            <div className="segments" role="group" aria-label="Suggestion type">
              {ASSIST_MODES.map(({ id, label }) => (
                <button
                  key={id}
                  type="button"
                  aria-pressed={mode === id}
                  onClick={() => studio.setAssistMode(id)}
                >
                  {label}
                </button>
              ))}
            </div>
            <p className="hint">{hint}</p>
          </div>
          <ModelSelect studio={studio} />
          {modelsError !== null && <p role="status">{modelsError}</p>}
          <Switch
            label="Suggest when I pause"
            checked={automatic}
            onChange={(value) => studio.setAutomatic(value)}
          />
          {/* Always here, so switching this on cannot resize the panel under the pointer. */}
          <div className="field" data-off={!automatic}>
            Pause
            <Select
              label="Pause"
              value={idleMs}
              disabled={!automatic}
              options={PAUSES.map((pause) => ({
                value: pause,
                label: `${pause / 1000} seconds`,
              }))}
              onChange={(value) => studio.setIdleMs(value)}
            />
          </div>
          <p className="hint" data-off={!automatic}>
            Each suggestion is billed to your account, even if you paint on before it arrives.
          </p>
          <div className="connected">
            <span>
              <Check size={16} strokeWidth={2} />
              OpenRouter connected
            </span>
            <button type="button" onClick={() => studio.setKey(null)}>
              Forget key
            </button>
          </div>
          <button type="button" className="wide" onClick={() => studio.setAssistVisible(false)}>
            Hide Assist
          </button>
        </>
      )}
    </section>
  );
}

const SHAPES = [
  { id: "square", label: "Square", across: 1, down: 1 },
  { id: "portrait", label: "Portrait", across: 3, down: 4 },
  { id: "landscape", label: "Landscape", across: 4, down: 3 },
  { id: "wide", label: "Wide", across: 16, down: 9 },
  { id: "tall", label: "Tall", across: 9, down: 16 },
] as const;

const SIZES = [
  { id: "small", label: "Small", side: 1200 },
  { id: "medium", label: "Medium", side: 2048 },
  { id: "large", label: "Large", side: 4096 },
] as const;

type SizeChoice = (typeof SIZES)[number]["id"] | "custom";

function sheetSize(across: number, down: number, side: number): readonly [number, number] {
  const even = (value: number) => Math.round(value / 2) * 2;
  return across >= down
    ? [side, even((side * down) / across)]
    : [even((side * across) / down), side];
}

const SHEET_BOX = 220;

/** The new sheet itself, at its true shape and on its true paper, as the choices are made. */
function NewPaintingDialog({ studio }: Props): JSX.Element {
  const [shapeId, setShapeId] = useState<(typeof SHAPES)[number]["id"]>("square");
  const [sizeId, setSizeId] = useState<SizeChoice>("medium");
  const [customWidth, setCustomWidth] = useState("2048");
  const [customHeight, setCustomHeight] = useState("2048");
  const [problem, setProblem] = useState<string | null>(null);
  const [paper, setPaper] = useState<Paper>(WHITE_PAPER);
  const [record, setRecord] = useState(true);
  const shape = SHAPES.find(({ id }) => id === shapeId) ?? SHAPES[0];
  const size = SIZES.find(({ id }) => id === sizeId);
  const [width, height] =
    size === undefined
      ? [Number(customWidth), Number(customHeight)]
      : sheetSize(shape.across, shape.down, size.side);
  const usable = width > 0 && height > 0;
  const scale = usable ? SHEET_BOX / Math.max(width, height) : 0;

  return (
    <Dialog title="New painting" onClose={() => studio.closeDialog()}>
      <form
        className="new-sheet"
        onSubmit={(event) => {
          event.preventDefault();
          setProblem(studio.newDocument(width, height, paper, record));
        }}
      >
        <div className="sheet-stage" aria-hidden="true">
          <div
            className={paper === null ? "sheet checker" : "sheet"}
            style={{
              width: width * scale,
              height: height * scale,
              ...(paper === null ? {} : { backgroundColor: `rgb(${paper.join(" ")})` }),
            }}
          />
        </div>
        <div className="sheet-choices">
          <div className="field">
            Shape
            <div className="bar-segments sheet-segments" role="group" aria-label="Shape">
              {SHAPES.map(({ id, label }) => (
                <button
                  key={id}
                  type="button"
                  aria-pressed={sizeId !== "custom" && shapeId === id}
                  onClick={() => {
                    setShapeId(id);
                    if (sizeId === "custom") setSizeId("medium");
                    setProblem(null);
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          <div className="field">
            Size
            <div className="bar-segments sheet-segments" role="group" aria-label="Size">
              {SIZES.map(({ id, label }) => (
                <button
                  key={id}
                  type="button"
                  aria-pressed={sizeId === id}
                  onClick={() => {
                    setSizeId(id);
                    setProblem(null);
                  }}
                >
                  {label}
                </button>
              ))}
              <button
                type="button"
                aria-pressed={sizeId === "custom"}
                onClick={() => {
                  setCustomWidth(String(width));
                  setCustomHeight(String(height));
                  setSizeId("custom");
                }}
              >
                Custom
              </button>
            </div>
            {sizeId === "custom" ? (
              <div className="size-fields">
                <label className="field">
                  Width
                  <input
                    type="text"
                    inputMode="numeric"
                    value={customWidth}
                    onChange={(event) => setCustomWidth(event.target.value)}
                  />
                </label>
                <span aria-hidden="true">×</span>
                <label className="field">
                  Height
                  <input
                    type="text"
                    inputMode="numeric"
                    value={customHeight}
                    onChange={(event) => setCustomHeight(event.target.value)}
                  />
                </label>
              </div>
            ) : (
              <small className="hint sheet-size">
                {width} × {height} pixels
              </small>
            )}
          </div>
          <div className="field">
            Paper
            <BackgroundPicker value={paper} onChange={setPaper} />
          </div>
        </div>
        <div className="dialog-message">
          {problem !== null && (
            <p className="hint" role="alert" data-error="true">
              {problem}
            </p>
          )}
        </div>
        <div className="dialog-actions">
          <Switch label="Record for a timelapse" checked={record} onChange={setRecord} />
          <span />
          <button type="button" onClick={() => studio.closeDialog()}>
            Cancel
          </button>
          <button type="submit" className="primary" data-autofocus>
            Start painting
          </button>
        </div>
      </form>
    </Dialog>
  );
}

/** A long wait needs a sign of life, and models can take most of a minute. */
function Elapsed(): JSX.Element {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const started = performance.now();
    const timer = setInterval(() => {
      setSeconds(Math.floor((performance.now() - started) / 1000));
    }, 1000);
    return () => clearInterval(timer);
  }, []);
  return <span aria-hidden="true">{seconds > 0 ? ` ${seconds} s` : ""}</span>;
}

/** The one place that always says where the next stroke lands, because a mistake here is silent. */
function MaskBanner({ studio }: Props): JSX.Element | null {
  const editingMask = studio.store.use((state) => state.editingMask);
  const name = studio.store.use(
    (state) => state.layers.find(({ id }) => id === state.activeLayerId)?.name ?? "",
  );
  const activeId = studio.store.use((state) => state.activeLayerId);
  const color = studio.store.use((state) => state.color);
  const mode = studio.store.use((state) => state.mode);
  if (!editingMask || mode === "transform") return null;
  const value = [
    Number.parseInt(color.slice(1, 3), 16),
    Number.parseInt(color.slice(3, 5), 16),
    Number.parseInt(color.slice(5, 7), 16),
  ] as const;
  const gray = Math.round(0.3 * value[0] + 0.59 * value[1] + 0.11 * value[2]);
  return (
    <div className="mask-banner chrome" role="status">
      <span className="mask-banner-dot" aria-hidden="true" />
      <span className="mask-banner-text">
        Painting on the mask of <b>{name}</b>. Black hides, white reveals.
      </span>
      <button
        type="button"
        className="mask-swatch"
        aria-label="Paint black to hide"
        aria-pressed={gray === 0}
        style={{ background: "#000" }}
        onClick={() => studio.setColor("#000000")}
      />
      <button
        type="button"
        className="mask-swatch"
        aria-label="Paint white to reveal"
        aria-pressed={gray === 255}
        style={{ background: "#fff" }}
        onClick={() => studio.setColor("#ffffff")}
      />
      <button
        type="button"
        className="mask-banner-back"
        onClick={() => studio.selectLayer(activeId)}
      >
        Back to layer
      </button>
    </div>
  );
}

function TransformBar({ studio }: Props): JSX.Element {
  const notice = studio.store.use((state) => state.notice);
  return (
    <div className="assist-bar transform-bar chrome">
      <span className="pill status" role="status" data-hint={notice === null}>
        {notice ?? "Drag to move. Pull a handle to resize or turn."}
      </span>
      <div className="pill assist-actions">
        <button type="button" className="primary" onClick={() => studio.settleTransform()}>
          <Check size={18} strokeWidth={2} />
          Done
        </button>
        <button type="button" onClick={() => studio.cancelTransform()}>
          <X size={18} strokeWidth={1.75} />
          Cancel
        </button>
        <IconButton label="Flip horizontally" onClick={() => studio.flipTransform("x")}>
          <FlipHorizontal2 size={18} strokeWidth={1.75} />
        </IconButton>
        <IconButton label="Flip vertically" onClick={() => studio.flipTransform("y")}>
          <FlipVertical2 size={18} strokeWidth={1.75} />
        </IconButton>
      </div>
    </div>
  );
}

function CropBar({ studio }: Props): JSX.Element {
  const notice = studio.store.use((state) => state.notice);
  const ratio = studio.store.use((state) => state.cropRatio);
  return (
    <div className="assist-bar transform-bar chrome">
      <span className="pill status" role="status" data-hint={notice === null}>
        {notice ?? "Pull a handle or drag out a frame."}
      </span>
      <div className="pill assist-actions">
        <button type="button" className="primary" onClick={() => studio.applyCrop()}>
          <Check size={18} strokeWidth={2} />
          Crop
        </button>
        <button type="button" onClick={() => studio.cancelCrop()}>
          <X size={18} strokeWidth={1.75} />
          Cancel
        </button>
        <button
          type="button"
          aria-label="Crop shape"
          onClick={() =>
            studio.setCropRatio(
              ratio === "free" ? "square" : ratio === "square" ? "original" : "free",
            )
          }
        >
          {ratio === "free" ? "Free" : ratio === "square" ? "Square" : "Original"}
        </button>
      </div>
    </div>
  );
}

function AssistBar({ studio }: Props): JSX.Element {
  const assist = studio.store.use((state) => state.assist);
  const notice = studio.store.use((state) => state.notice);
  const storageFailed = studio.store.use((state) => state.storageFailed);
  const instruction = studio.store.use((state) => state.instruction);
  const marking = studio.store.use((state) => state.mode === "mark");
  const markCount = studio.store.use((state) => state.markCount);
  const visible = studio.store.use((state) => state.assistVisible);
  const connected = studio.store.use((state) => state.key !== null);
  const { phase, message, strength, hidden } = assist;
  const working = phase === "preparing" || phase === "requesting";
  const status =
    notice ??
    (working
      ? phase === "preparing"
        ? "Preparing the painting…"
        : "Creating a suggestion…"
      : hidden
        ? "Suggestion safe, hidden while you paint"
        : phase === "ready"
          ? `Preview, not in your painting yet${message === null ? "" : ` · ${message}`}`
          : message) ??
    (marking ? "Circle or point at where to paint. Marks are not added to the painting." : null) ??
    (storageFailed ? "This browser is not keeping your painting. Save a file." : null);

  return (
    <div className="assist-bar chrome">
      {status !== null && (
        <span
          className="pill status"
          role="status"
          data-error={phase === "failed" && notice === null}
        >
          {working && <span className="thinking" aria-hidden="true" />}
          {status}
          {working && notice === null && <Elapsed />}
        </span>
      )}
      {(visible || phase !== "idle") && (
        <div className="pill assist-actions" data-idle={phase === "idle" || phase === "failed"}>
          {phase === "ready" ? (
            <>
              {/* The same buttons in the same places, hidden or not, so none changes under a finger. */}
              <button type="button" className="primary" onClick={() => studio.acceptSuggestion()}>
                <Check size={18} strokeWidth={2} />
                Accept
              </button>
              <button type="button" onClick={() => studio.dismissSuggestion()}>
                <X size={18} strokeWidth={1.75} />
                Dismiss
              </button>
              <button type="button" onClick={() => studio.requestSuggestion()}>
                <RotateCw size={16} strokeWidth={1.75} />
                Another
              </button>
              <button
                type="button"
                className="show-toggle"
                data-attention={hidden}
                onClick={() => studio.setSuggestionHidden(!hidden)}
              >
                {hidden ? (
                  <Eye size={16} strokeWidth={1.75} />
                ) : (
                  <EyeOff size={16} strokeWidth={1.75} />
                )}
                {hidden ? "Show" : "Hide"}
              </button>
              <label className="strength">
                <span>Strength</span>
                <input
                  className="instrument-range"
                  style={{
                    background: `linear-gradient(to right, var(--accent) ${
                      ((strength - 0.05) / 0.95) * 100
                    }%, var(--track) 0)`,
                  }}
                  aria-label="Strength"
                  type="range"
                  min={0.05}
                  max={1}
                  step={0.01}
                  value={strength}
                  onChange={(event) => studio.setStrength(event.target.valueAsNumber)}
                />
              </label>
            </>
          ) : working ? (
            <button type="button" onClick={() => studio.cancelSuggestion()}>
              Cancel
            </button>
          ) : (
            <>
              <button
                type="button"
                className="mark-button"
                aria-pressed={marking}
                onClick={() => studio.pickMark()}
              >
                <Highlighter size={17} strokeWidth={1.75} />
                Mark up
                {markCount > 0 && <span className="count">{markCount}</span>}
              </button>
              {markCount > 0 && (
                <IconButton label="Clear marks" onClick={() => studio.clearMarks()}>
                  <X size={16} strokeWidth={1.75} />
                </IconButton>
              )}
              <input
                className="prompt-input"
                aria-label="Prompt"
                placeholder="What would you like to add or change?"
                maxLength={500}
                value={instruction}
                onChange={(event) => studio.setInstruction(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    event.currentTarget.blur();
                    studio.requestSuggestion();
                  }
                }}
              />
              <button type="button" className="primary" onClick={() => studio.requestSuggestion()}>
                <DraftingCompass size={18} strokeWidth={1.75} />
                {!connected ? "Connect" : phase === "failed" ? "Try again" : "Suggest"}
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}

/** Stays until read, above everything, because it says something went wrong or did not come across. */
function AlertNotice({ studio }: Props): JSX.Element | null {
  const alert = studio.store.use((state) => state.alert);
  if (alert === null) return null;
  return (
    <div className="alert-notice" role="status">
      <p>{alert}</p>
      <IconButton label="Close message" onClick={() => studio.dismissAlert()}>
        <X size={16} strokeWidth={2} />
      </IconButton>
    </div>
  );
}

function DropVeil({ studio }: Props): JSX.Element | null {
  const dropping = studio.store.use((state) => state.dropping);
  if (!dropping) return null;
  return (
    <div className="drop-veil" aria-hidden="true">
      <p>Drop to open it here</p>
    </div>
  );
}

function useDesktop(): boolean {
  return useSyncExternalStore(
    (listener) => {
      const query = window.matchMedia(DESKTOP_QUERY);
      query.addEventListener("change", listener);
      return () => query.removeEventListener("change", listener);
    },
    () => window.matchMedia(DESKTOP_QUERY).matches,
  );
}

export function App({ studio }: Props): JSX.Element {
  const desktop = useDesktop();
  const panel = studio.store.use((state) => state.panel);
  const fatal = studio.store.use((state) => state.fatal);
  const canBackUp = studio.store.use((state) => state.canBackUp);
  const alert = studio.store.use((state) => (state.canBackUp ? state.alert : null));
  const notice = studio.store.use((state) => (state.canBackUp ? state.notice : null));
  const painting = studio.store.use((state) => state.painting);
  const hand = studio.store.use((state) => state.hand);
  const mode = studio.store.use((state) => state.mode);
  const dialog = studio.store.use((state) => state.dialog);
  const [renaming, setRenaming] = useState<LayerId | null>(null);

  if (fatal !== null) {
    return (
      <main className="fatal">
        <h1>Blossom can’t run here</h1>
        <p>{fatal}</p>
        {canBackUp && (
          <>
            <p>Your paintings are still here, and you can save them.</p>
            <button type="button" className="primary-link" onClick={() => void studio.backUpAll()}>
              Back up everything
            </button>
            <p role="status">{alert ?? notice}</p>
          </>
        )}
      </main>
    );
  }
  const canvasArea = (
    <>
      <Surface studio={studio} />
      <BrushCursor studio={studio} />
      <ProposalOutline studio={studio} />
      <SelectionOverlay studio={studio} />
      <Welcome studio={studio} />
      <ViewNote studio={studio} />
      <MarkOverlay studio={studio} />
      <TimelapseProgress studio={studio} />
      <MaskBanner studio={studio} />
      {mode === "transform" && <TransformOverlay studio={studio} />}
      {(mode === "crop" || dialog === "canvasSize") && <CropOverlay studio={studio} />}
      {!desktop &&
        (mode === "transform" ? (
          <TransformBar studio={studio} />
        ) : mode === "crop" ? (
          <CropBar studio={studio} />
        ) : (
          <AssistBar studio={studio} />
        ))}
      {!desktop && <SelectionChip studio={studio} />}
    </>
  );

  const shared = (
    <>
      <Menus
        studio={studio}
        onRename={(id) => {
          if (studio.store.get().groups.some((group) => group.id === id)) studio.pickGroup(id);
          else studio.selectLayer(id);
          if (!desktop) studio.openPanel("layers");
          setRenaming(id);
        }}
      />
      <AlertNotice studio={studio} />
      <DropVeil studio={studio} />
      {dialog === "new" && <NewPaintingDialog studio={studio} />}
      {dialog === "sketchbook" && <Sketchbook studio={studio} />}
      {dialog === "export" && <ExportDialog studio={studio} />}
      {dialog === "paper" && <PaperDialog studio={studio} />}
      {dialog === "adjustHsl" && <AdjustDialog studio={studio} kind="hsl" />}
      {dialog === "adjustLevels" && <AdjustDialog studio={studio} kind="levels" />}
      {dialog === "adjustBlur" && <AdjustDialog studio={studio} kind="blur" />}
      {dialog === "canvasSize" && <CanvasSizeDialog studio={studio} />}
      {dialog === "canvasScale" && <CanvasScaleDialog studio={studio} />}
      {dialog === "history" && <HistoryDialog studio={studio} />}
      {dialog === "timelapse" && <ExportDialog studio={studio} startFormat="timelapse" />}
      {dialog === "timelapseReady" && <TimelapseReadyDialog studio={studio} />}
      {dialog === "shortcuts" && <ShortcutsDialog studio={studio} />}
      {dialog === "about" && <AboutDialog studio={studio} />}
      {(dialog === "unsaved" || dialog === "rescued") && (
        <UnsavedDialog key={dialog} studio={studio} rescued={dialog === "rescued"} />
      )}
      {dialog === "recording" && <StopRecordingDialog studio={studio} />}
      {dialog === "brush" && <BrushEditor studio={studio} />}
    </>
  );

  if (desktop) {
    return (
      <main className="studio desktop" data-painting={painting} data-mode={mode}>
        <DesktopShell
          studio={studio}
          assist={<SettingsPanel studio={studio} />}
          renaming={renaming}
          onRenamed={() => setRenaming(null)}
          onRename={(id) => setRenaming(id)}
        >
          {canvasArea}
        </DesktopShell>
        {shared}
      </main>
    );
  }

  return (
    <main
      className="studio"
      data-painting={painting}
      data-hand={hand}
      data-mode={mode}
      data-panel={panel ?? undefined}
    >
      {canvasArea}
      <TopBar studio={studio} />
      <div className="instrument chrome">
        <div className="rail">
          {mode === "paint" && <EdgeSliders studio={studio} />}
          <Tools studio={studio} />
        </div>
        {panel === "tool" && <ToolPanel studio={studio} />}
        {panel === "select" && <SelectPanel studio={studio} />}
        {panel === "more" && <MorePanel studio={studio} />}
        {panel === "settings" && <SettingsPanel studio={studio} />}
      </div>
      {panel === "file" && (
        <div className="file-anchor chrome">
          <FilePanel studio={studio} />
        </div>
      )}
      <LayerRail studio={studio} renaming={renaming} onRenamed={() => setRenaming(null)} />
      {shared}
    </main>
  );
}
