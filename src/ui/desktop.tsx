import {
  ArrowLeftRight,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  CircleDashed,
  Contrast,
  DraftingCompass,
  Eraser,
  Eye,
  EyeOff,
  Fingerprint,
  FlipHorizontal2,
  Hand,
  Highlighter,
  LassoSelect,
  Maximize2,
  Minimize2,
  Minus,
  Move,
  PaintBucket,
  Pen,
  Pipette,
  Plus,
  Redo2,
  Scan,
  SquareDashed,
  Undo2,
  WandSparkles,
  X,
} from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore, type JSX, type ReactNode } from "react";

import { RECOMMENDED_MODELS } from "../assist/catalog";
import type { Studio } from "../app/studio";
import { keys } from "./keys";
import { ColorPanel } from "./color-panel";
import { BrushShelf } from "./brush-shelf";
import { BrandMark, BrushSwatch, IconButton, ZoomReadout } from "./controls";
import { LayersPanel } from "./layers-panel";
import { Menu, NumberField, Popover, Switch, type MenuLine } from "./popups";

type Props = { readonly studio: Studio };

const ZOOM_STEP = 1.25;
const ROTATE_STEP = Math.PI / 12;
const SIZE_LIMIT = 500;
const sizeToSlider = (size: number) => Math.sqrt((size - 1) / (SIZE_LIMIT - 1));
const sliderToSize = (value: number) => Math.round(1 + value * value * (SIZE_LIMIT - 1));

const MENU_NAMES = ["File", "Edit", "Selection", "Layer", "View", "Help"] as const;
type MenuName = (typeof MENU_NAMES)[number];

interface FileActions {
  readonly open: () => void;
  readonly image: () => void;
  readonly rename: (id: number) => void;
}

function toggleFullscreen(): void {
  const change =
    document.fullscreenElement === null
      ? document.documentElement.requestFullscreen()
      : document.exitFullscreen();
  void change.catch(() => {});
}

function recordingLines(studio: Studio): readonly MenuLine[] {
  const { historyEnabled, historyPaused } = studio.store.get();
  if (!historyEnabled) {
    return [{ label: "Start recording", onSelect: () => void studio.setHistoryEnabled(true) }];
  }
  return [
    historyPaused
      ? { label: "Resume recording", onSelect: () => void studio.setHistoryPaused(false) }
      : { label: "Pause recording", onSelect: () => void studio.setHistoryPaused(true) },
    { label: "Delete recording…", onSelect: () => studio.openDialog("recording") },
  ];
}

function CropRatioControl({ studio }: { readonly studio: Studio }): JSX.Element {
  const ratio = studio.store.use((state) => state.cropRatio);
  const options = [
    ["free", "Free"],
    ["square", "Square"],
    ["original", "Original"],
  ] as const;
  return (
    <div className="bar-segments" role="group" aria-label="Crop shape">
      {options.map(([id, label]) => (
        <button
          key={id}
          type="button"
          aria-pressed={ratio === id}
          onClick={() => studio.setCropRatio(id)}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

function menuLines(name: MenuName, studio: Studio, files: FileActions): readonly MenuLine[] {
  const state = studio.store.get();
  const { layers, selectedLayers, activeLayerId, hasSelection, canUndo, canRedo } = state;
  const index = layers.findIndex(({ id }) => id === activeLayerId);
  const active = layers[index];
  const several = selectedLayers.length > 1;
  switch (name) {
    case "File":
      return [
        { label: "New painting…", onSelect: () => studio.openNewDialog() },
        { label: "Open…", onSelect: files.open },
        { label: "Sketchbook…", onSelect: () => studio.openSketchbook() },
        "separator",
        { label: "Import image…", onSelect: files.image },
        { label: "Paper…", onSelect: () => studio.openDialog("paper") },
        { label: "Canvas size…", onSelect: () => studio.openDialog("canvasSize") },
        { label: "Scale painting…", onSelect: () => studio.openDialog("canvasScale") },
        ...recordingLines(studio),
        "separator",
        { label: "Export…", shortcut: "Ctrl ⇧ S", onSelect: () => studio.openDialog("export") },
      ];
    case "Edit":
      return [
        { label: "Undo", shortcut: "Ctrl Z", disabled: !canUndo, onSelect: () => studio.undo() },
        { label: "Redo", shortcut: "Ctrl Y", disabled: !canRedo, onSelect: () => studio.redo() },
        "separator",
        {
          label: "Cut",
          shortcut: "Ctrl X",
          disabled: !hasSelection,
          onSelect: () => void studio.copy(true),
        },
        { label: "Copy", shortcut: "Ctrl C", onSelect: () => void studio.copy() },
        { label: "Paste", shortcut: "Ctrl V", onSelect: () => void studio.paste() },
        "separator",
        { label: "Transform", shortcut: "T", onSelect: () => void studio.beginTransform() },
        { label: "Crop", shortcut: "C", onSelect: () => studio.beginCrop() },
      ];
    case "Selection":
      return [
        { label: "Select all", shortcut: "Ctrl A", onSelect: () => studio.selectAll() },
        {
          label: "Deselect",
          shortcut: "Ctrl D",
          disabled: !hasSelection,
          onSelect: () => studio.deselect(),
        },
        { label: "Invert", shortcut: "Ctrl I", onSelect: () => studio.invertSelection() },
        "separator",
        { label: "Select by color", onSelect: () => studio.selectByColor() },
        { label: "Select this layer's paint", onSelect: () => studio.selectLayerPaint() },
        "separator",
        {
          label: `Soften edge by ${state.selectEdge} px`,
          disabled: !hasSelection,
          onSelect: () => studio.changeSelectionEdge("feather"),
        },
        {
          label: `Grow by ${state.selectEdge} px`,
          disabled: !hasSelection,
          onSelect: () => studio.changeSelectionEdge("grow"),
        },
        {
          label: `Shrink by ${state.selectEdge} px`,
          disabled: !hasSelection,
          onSelect: () => studio.changeSelectionEdge("shrink"),
        },
        "separator",
        {
          label: "Clear selected pixels",
          shortcut: "Del",
          disabled: !hasSelection,
          onSelect: () => studio.eraseSelected(),
        },
      ];
    case "Layer":
      return [
        {
          label: "Rename",
          disabled: several,
          onSelect: () => files.rename(activeLayerId),
        },
        "separator",
        { label: "New layer", onSelect: () => studio.addLayer() },
        { label: "New group", onSelect: () => studio.newGroup(selectedLayers) },
        {
          label: several ? "Duplicate selected" : "Duplicate",
          onSelect: () => studio.duplicateLayers(selectedLayers),
        },
        "separator",
        {
          label: several ? "Merge selected" : "Merge down",
          disabled: !several && !studio.canMergeDown(activeLayerId),
          onSelect: () =>
            several ? studio.mergeLayers(selectedLayers) : studio.mergeDown(activeLayerId),
        },
        {
          label: "Make white transparent",
          disabled: active?.frozen === true || several,
          onSelect: () => studio.whiteToTransparent(activeLayerId),
        },
        {
          label: "Hue and saturation…",
          disabled: active?.frozen === true,
          onSelect: () => studio.openAdjust("adjustHsl"),
        },
        {
          label: "Levels…",
          disabled: active?.frozen === true,
          onSelect: () => studio.openAdjust("adjustLevels"),
        },
        {
          label: "Blur…",
          disabled: active?.frozen === true,
          onSelect: () => studio.openAdjust("adjustBlur"),
        },
        "separator",
        {
          label: active?.locked === true ? "Unlock" : "Lock",
          onSelect: () =>
            studio.changeLayers(selectedLayers, {
              field: "locked",
              value: active?.locked !== true,
            }),
        },
        {
          label:
            active?.alphaLocked === true ? "Let paint go anywhere" : "Paint only on existing paint",
          onSelect: () =>
            studio.changeLayers(selectedLayers, {
              field: "alphaLocked",
              value: active?.alphaLocked !== true,
            }),
        },
        "separator",
        ...(active?.mask == null
          ? [
              {
                label: "Add mask",
                disabled: several || active?.frozen === true,
                onSelect: () => studio.addMask(activeLayerId),
              },
            ]
          : [
              {
                label: state.editingMask ? "Paint on the layer" : "Paint on the mask",
                onSelect: () =>
                  state.editingMask
                    ? studio.selectLayer(activeLayerId)
                    : studio.pickMask(activeLayerId),
              },
              {
                label: active.mask.enabled ? "Turn mask off" : "Turn mask on",
                onSelect: () =>
                  studio.setMaskEnabled(
                    activeLayerId,
                    !(active.mask as { enabled: boolean }).enabled,
                  ),
              },
              {
                label: "Invert mask",
                disabled: active.frozen,
                onSelect: () => studio.invertMask(activeLayerId),
              },
              {
                label: "Apply mask",
                disabled: active.frozen || !active.mask.enabled,
                onSelect: () => studio.applyMask(activeLayerId),
              },
              {
                label: "Delete mask",
                disabled: active.frozen,
                onSelect: () => studio.removeMask(activeLayerId),
              },
            ]),
        "separator",
        { label: "Delete empty layers", onSelect: () => studio.removeEmptyLayers() },
        {
          label: several ? "Delete selected" : "Delete layer",
          danger: true,
          disabled: selectedLayers.length >= layers.length,
          onSelect: () => studio.removeLayers(selectedLayers),
        },
      ];
    case "Help":
      return [
        { label: "Keyboard shortcuts…", onSelect: () => studio.openDialog("shortcuts") },
        { label: "About Blossom…", onSelect: () => studio.openDialog("about") },
      ];
    case "View":
      return [
        { label: "Zoom in", onSelect: () => studio.zoomBy(ZOOM_STEP) },
        { label: "Zoom out", onSelect: () => studio.zoomBy(1 / ZOOM_STEP) },
        { label: "Fit to screen", shortcut: "0", onSelect: () => studio.fit() },
        { label: "Actual size", onSelect: () => studio.actualSize() },
        "separator",
        { label: "Turn left", onSelect: () => studio.rotateBy(-ROTATE_STEP) },
        { label: "Turn right", onSelect: () => studio.rotateBy(ROTATE_STEP) },
        { label: "Reset rotation", onSelect: () => studio.resetRotation() },
        "separator",
        {
          label: studio.view.mirrored === true ? "Stop mirroring" : "Mirror view",
          shortcut: "⇧ M",
          onSelect: () => studio.toggleMirror(),
        },
        {
          label: state.valueCheck ? "Show color" : "Check values",
          shortcut: "⇧ V",
          onSelect: () => studio.toggleValueCheck(),
        },
        {
          label: state.dimWorkspace ? "Light workspace" : "Dim workspace",
          onSelect: () => studio.toggleDimWorkspace(),
        },
        "separator",
        { label: "History…", onSelect: () => studio.openHistory() },
        {
          label: state.assistVisible ? "Hide Assist" : "Show Assist",
          onSelect: () =>
            state.assistVisible ? studio.setAssistVisible(false) : studio.openAssist(),
        },
        { label: "Fullscreen", onSelect: toggleFullscreen },
      ];
  }
}

function MenuBar({
  studio,
  files,
}: Props & {
  readonly files: FileActions;
}): JSX.Element {
  const [open, setOpen] = useState<{ name: MenuName; x: number; y: number } | null>(null);

  const show = (name: MenuName, element: HTMLElement) => {
    const box = element.getBoundingClientRect();
    setOpen({ name, x: box.left, y: box.bottom + 4 });
  };

  return (
    <nav className="menu-bar" aria-label="Menu">
      {MENU_NAMES.map((name) => (
        <button
          key={name}
          type="button"
          data-menu-title
          aria-haspopup="menu"
          aria-expanded={open?.name === name}
          onPointerEnter={(event) => {
            if (open !== null && open.name !== name) show(name, event.currentTarget);
          }}
          onClick={(event) => {
            if (open?.name === name) setOpen(null);
            else show(name, event.currentTarget);
          }}
        >
          {name}
        </button>
      ))}
      {open !== null && (
        <Menu
          key={open.name}
          x={open.x}
          y={open.y}
          label={open.name}
          lines={menuLines(open.name, studio, files)}
          onClose={() => setOpen(null)}
        />
      )}
    </nav>
  );
}

function ViewControls({ studio }: Props): JSX.Element {
  const turned = useSyncExternalStore(
    (listener) => studio.subscribeView(listener),
    () => Math.round((studio.view.rotation * 180) / Math.PI),
  );
  const mirrored = useSyncExternalStore(
    (listener) => studio.subscribeView(listener),
    () => studio.view.mirrored === true,
  );
  const hand = studio.store.use((state) => state.mode === "hand");
  const valueCheck = studio.store.use((state) => state.valueCheck);
  return (
    <div className="bar-group">
      {/* Always in the layout, so turning the view moves nothing here. */}
      <button
        type="button"
        className="readout rotation"
        data-off={turned === 0}
        disabled={turned === 0}
        aria-label={`Turned ${turned} degrees. Reset rotation`}
        data-tip="Reset rotation (R)"
        onClick={() => studio.resetRotation()}
      >
        {turned}°
      </button>
      <IconButton label="Fit" tip="Fit to screen (0)" onClick={() => studio.fit()}>
        <Scan size={17} strokeWidth={1.75} />
      </IconButton>
      <IconButton label="Zoom out" repeat onClick={() => studio.zoomBy(1 / ZOOM_STEP)}>
        <Minus size={17} strokeWidth={1.75} />
      </IconButton>
      <ZoomReadout studio={studio} />
      <IconButton label="Zoom in" repeat onClick={() => studio.zoomBy(ZOOM_STEP)}>
        <Plus size={17} strokeWidth={1.75} />
      </IconButton>
      <IconButton
        label="Hand"
        tip="Hand: drag to move the view (H)"
        active={hand}
        onClick={() => studio.toggleHandTool()}
      >
        <Hand size={17} strokeWidth={1.75} />
      </IconButton>
      <IconButton
        label="Mirror view"
        tip="Mirror the view (Shift M)"
        active={mirrored}
        onClick={() => studio.toggleMirror()}
      >
        <FlipHorizontal2 size={17} strokeWidth={1.75} />
      </IconButton>
      <IconButton
        label="Check values"
        tip="Check values (Shift V)"
        active={valueCheck}
        onClick={() => studio.toggleValueCheck()}
      >
        <Contrast size={17} strokeWidth={1.75} />
      </IconButton>
    </div>
  );
}

function PaintingName({ studio }: Props): JSX.Element {
  const id = studio.store.use((state) => state.paintingId);
  const name = studio.store.use((state) => state.paintingName);
  return (
    <input
      key={`${id}:${name}`}
      className="painting-name"
      aria-label="Painting name"
      defaultValue={name}
      maxLength={80}
      spellCheck={false}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === "Escape") {
          if (event.key === "Escape") event.currentTarget.value = name;
          event.currentTarget.blur();
        }
      }}
      onBlur={(event) => {
        if (event.target.value.trim() !== name) void studio.renamePainting(id, event.target.value);
      }}
    />
  );
}

/** Always says whether this painting is being recorded, because nobody should have to guess. */
function RecordingLight({ studio }: Props): JSX.Element {
  const enabled = studio.store.use((state) => state.historyEnabled);
  const paused = studio.store.use((state) => state.historyPaused);
  const state = !enabled ? "off" : paused ? "paused" : "on";
  const tip = {
    off: "Not recording. Nothing about how this is made is kept",
    paused: "Recording paused",
    on: "Recording how this is made, for a timelapse. It stays in this browser",
  }[state];
  return (
    <button
      type="button"
      className="recording-light"
      data-state={state}
      aria-label={tip}
      data-tip={tip}
      onClick={() => studio.openHistory()}
    >
      <span />
    </button>
  );
}

function AppBar({
  studio,
  files,
}: Props & {
  readonly files: FileActions;
}): JSX.Element {
  const canUndo = studio.store.use(
    (state) =>
      state.canUndo || state.mode === "transform" || (state.mode === "mark" && state.markCount > 0),
  );
  const canRedo = studio.store.use((state) => state.canRedo);
  const assistVisible = studio.store.use((state) => state.assistVisible);
  const [fullscreen, setFullscreen] = useState(false);
  useEffect(() => {
    const update = () => setFullscreen(document.fullscreenElement !== null);
    document.addEventListener("fullscreenchange", update);
    return () => document.removeEventListener("fullscreenchange", update);
  }, []);
  return (
    <header className="app-bar">
      <BrandMark onClick={() => studio.openSketchbook()} />
      <MenuBar studio={studio} files={files} />
      <PaintingName studio={studio} />
      <RecordingLight studio={studio} />
      <span className="bar-space" />
      <button
        type="button"
        className="assist-toggle"
        aria-pressed={assistVisible}
        onClick={() => (assistVisible ? studio.setAssistVisible(false) : studio.openAssist())}
      >
        <DraftingCompass size={16} strokeWidth={1.75} />
        Assist
      </button>
      <div className="bar-group">
        <IconButton
          label="Undo"
          tip={keys("Undo (Ctrl Z)")}
          repeat
          disabled={!canUndo}
          onClick={() => studio.undo()}
        >
          <Undo2 size={18} strokeWidth={1.75} />
        </IconButton>
        <IconButton
          label="Redo"
          tip={keys("Redo (Ctrl Y)")}
          repeat
          disabled={!canRedo}
          onClick={() => studio.redo()}
        >
          <Redo2 size={18} strokeWidth={1.75} />
        </IconButton>
      </div>
      <ViewControls studio={studio} />
      {document.fullscreenEnabled && (
        <IconButton
          label={fullscreen ? "Exit fullscreen" : "Fullscreen"}
          active={fullscreen}
          onClick={toggleFullscreen}
        >
          {fullscreen ? (
            <Minimize2 size={18} strokeWidth={1.75} />
          ) : (
            <Maximize2 size={18} strokeWidth={1.75} />
          )}
        </IconButton>
      )}
    </header>
  );
}

function ColorSwatches({ studio }: Props): JSX.Element {
  const color = studio.store.use((state) => state.color);
  const background = studio.store.use((state) => state.backgroundColor);
  const recent = studio.store.use((state) => state.recentColors);
  const [editing, setEditing] = useState<"back" | null>(null);
  const anchor = useRef<HTMLDivElement>(null);
  return (
    <div className="rail-swatches" ref={anchor}>
      <button
        type="button"
        className="swatch back"
        aria-label="Second color"
        data-tip="Second color"
        style={{ backgroundColor: background }}
        onClick={() => setEditing(editing === "back" ? null : "back")}
      />
      <button
        type="button"
        className="swatch front"
        aria-label="Color"
        data-tip="Color"
        style={{ backgroundColor: color }}
        onClick={() => {
          setEditing(null);
          studio.setColorDockOpen(true);
        }}
      />
      <button
        type="button"
        className="swatch-swap"
        aria-label="Swap colors"
        data-tip="Swap colors (X)"
        onClick={() => studio.swapColors()}
      >
        <ArrowLeftRight size={12} strokeWidth={2} />
      </button>
      {editing !== null && (
        <Popover anchor={anchor} side="right" label="Second color" onClose={() => setEditing(null)}>
          <ColorPanel
            value={background}
            recent={recent}
            onPick={(hex) => studio.setBackgroundColor(hex)}
          />
        </Popover>
      )}
    </div>
  );
}

function ToolRail({ studio }: Props): JSX.Element {
  const hasSelection = studio.store.use((state) => state.hasSelection);
  const tool = studio.store.use((state) => state.tool);
  const mode = studio.store.use((state) => state.mode);
  const pick = (next: "paint" | "erase" | "smudge") => studio.selectTool(next);
  return (
    <nav className="tool-rail" aria-label="Painting tools">
      <IconButton
        label="Brush"
        tip="Brush (B)"
        tile
        active={mode === "paint" && tool === "paint"}
        onClick={() => pick("paint")}
      >
        <Pen size={20} strokeWidth={1.75} />
      </IconButton>
      <IconButton
        label="Eraser"
        tip="Eraser (E)"
        tile
        active={mode === "paint" && tool === "erase"}
        onClick={() => pick("erase")}
      >
        <Eraser size={20} strokeWidth={1.75} />
      </IconButton>
      <IconButton
        label="Smudge"
        tip="Smudge (S)"
        tile
        active={mode === "paint" && tool === "smudge"}
        onClick={() => pick("smudge")}
      >
        <Fingerprint size={20} strokeWidth={1.75} />
      </IconButton>
      <IconButton
        label="Paint bucket"
        tip="Paint bucket (F)"
        tile
        active={mode === "fill"}
        onClick={() => studio.pickFill()}
      >
        <PaintBucket size={20} strokeWidth={1.75} />
      </IconButton>
      <hr />
      <IconButton
        label="Select"
        tip="Select (L)"
        tile
        active={mode === "select"}
        onClick={() => studio.chooseSelect()}
      >
        <LassoSelect size={20} strokeWidth={1.75} />
        {hasSelection && <span className="selection-dot" data-testid="selection-dot" />}
      </IconButton>
      <IconButton
        label="Transform"
        tip="Transform (T)"
        tile
        active={mode === "transform"}
        onClick={() => void studio.beginTransform()}
      >
        <Move size={20} strokeWidth={1.75} />
      </IconButton>
      <IconButton
        label="Eyedropper"
        tip="Eyedropper (I)"
        tile
        active={mode === "pick"}
        onClick={() => studio.pickColor()}
      >
        <Pipette size={20} strokeWidth={1.75} />
      </IconButton>
      <span className="bar-space" />
      <ColorSwatches studio={studio} />
    </nav>
  );
}

function InlineSlider({
  label,
  value,
  field,
  min = 0,
  max = 1,
  step = 0.01,
  onChange,
}: {
  readonly label: string;
  readonly value: number;
  readonly field: ReactNode;
  readonly min?: number;
  readonly max?: number;
  readonly step?: number;
  readonly onChange: (value: number) => void;
}): JSX.Element {
  const fill = ((value - min) / (max - min)) * 100;
  return (
    <label className="inline-slider">
      <span>{label}</span>
      <input
        className="instrument-range"
        style={{
          background: `linear-gradient(to right, var(--accent) ${fill}%, var(--track) ${fill}%)`,
        }}
        type="range"
        aria-label={label}
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(event) => onChange(event.target.valueAsNumber)}
      />
      {field}
    </label>
  );
}

function Segments<Value extends string>({
  label,
  value,
  options,
  onChange,
}: {
  readonly label: string;
  readonly value: Value;
  readonly options: readonly {
    readonly id: Value;
    readonly label: string;
    /** Shown instead of the words, which then become the hover help. */
    readonly icon?: ReactNode;
  }[];
  readonly onChange: (value: Value) => void;
}): JSX.Element {
  return (
    <div className="bar-segments" role="group" aria-label={label}>
      {options.map((option) => (
        <button
          key={option.id}
          type="button"
          aria-pressed={option.id === value}
          aria-label={option.label}
          data-tip={option.icon === undefined ? undefined : option.label}
          data-icon={option.icon === undefined ? undefined : "true"}
          onClick={() => onChange(option.id)}
        >
          {option.icon ?? option.label}
        </button>
      ))}
    </div>
  );
}

/** Always takes up its place in the bar, so choosing the wand moves nothing beside it. */
function WandOptionsButton({ studio, shown }: Props & { readonly shown: boolean }): JSX.Element {
  const tolerance = studio.store.use((state) => state.wandTolerance);
  const contiguous = studio.store.use((state) => state.wandContiguous);
  const allLayers = studio.store.use((state) => state.wandAllLayers);
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  return (
    <div className="bar-buttons bar-wand" data-hidden={!shown}>
      <button
        ref={anchor}
        type="button"
        aria-expanded={open}
        aria-label="Wand options"
        data-tip="How the wand decides what to select"
        tabIndex={shown ? undefined : -1}
        onClick={() => setOpen(!open)}
      >
        Wand {tolerance}
        <ChevronDown size={13} strokeWidth={1.75} />
      </button>
      {open && shown && (
        <Popover anchor={anchor} side="below" label="Wand options" onClose={() => setOpen(false)}>
          <div className="edge-popover">
            <InlineSlider
              label="Tolerance"
              value={tolerance}
              min={0}
              max={255}
              step={1}
              field={
                <NumberField
                  label="Tolerance"
                  value={tolerance}
                  min={0}
                  max={255}
                  onCommit={(value) => studio.setWandOptions({ wandTolerance: Math.round(value) })}
                />
              }
              onChange={(value) => studio.setWandOptions({ wandTolerance: value })}
            />
            <Switch
              label="Only connected areas"
              checked={contiguous}
              onChange={(value) => studio.setWandOptions({ wandContiguous: value })}
            />
            <Switch
              label="Sample all layers"
              checked={allLayers}
              onChange={(value) => studio.setWandOptions({ wandAllLayers: value })}
            />
          </div>
        </Popover>
      )}
    </div>
  );
}

function SelectionEdgeButton({ studio }: Props): JSX.Element {
  const amount = studio.store.use((state) => state.selectEdge);
  const hasSelection = studio.store.use((state) => state.hasSelection);
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button
        ref={anchor}
        type="button"
        aria-expanded={open}
        data-tip="Soften, grow, or shrink the selection"
        onClick={() => setOpen(!open)}
      >
        Edge
        <ChevronDown size={13} strokeWidth={1.75} />
      </button>
      {open && (
        <Popover anchor={anchor} side="below" label="Selection edge" onClose={() => setOpen(false)}>
          <div className="edge-popover">
            <InlineSlider
              label="Amount"
              value={Math.min(amount, 64)}
              min={1}
              max={64}
              step={1}
              field={
                <NumberField
                  label="Amount"
                  value={amount}
                  min={1}
                  max={250}
                  suffix=" px"
                  onCommit={(value) => studio.setSelectEdge(Math.round(value))}
                />
              }
              onChange={(value) => studio.setSelectEdge(value)}
            />
            <div className="bar-buttons">
              <button
                type="button"
                disabled={!hasSelection}
                onClick={() => studio.changeSelectionEdge("feather")}
              >
                Soften edge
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
            <div className="bar-buttons">
              <button type="button" onClick={() => studio.selectLayerPaint()}>
                Select this layer's paint
              </button>
            </div>
          </div>
        </Popover>
      )}
    </>
  );
}

function BrushPicker({ studio }: Props): JSX.Element {
  const tool = studio.store.use((state) => state.tool);
  const brush = studio.store.use((state) =>
    state.tool === "erase" ? state.eraserBrush : state.brush,
  );
  // Subscribing means a change in the editor shows here.
  studio.store.use((state) => state.customBrushes);
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  // The slot stays, so the sliders after it do not jump between tools.
  if (tool === "smudge")
    return <span className="brush-button" data-empty="true" aria-hidden="true" />;
  const chosen = studio.brushById(brush);
  return (
    <>
      <button
        ref={anchor}
        type="button"
        className="brush-button"
        aria-label={`Brush: ${chosen.name}`}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <BrushSwatch profile={chosen.profile} />
        <span>{chosen.name}</span>
        <ChevronDown size={14} strokeWidth={1.75} />
      </button>
      {open && (
        <Popover anchor={anchor} side="below" label="Brushes" onClose={() => setOpen(false)}>
          <BrushShelf studio={studio} tool={tool} onPicked={() => setOpen(false)} />
        </Popover>
      )}
    </>
  );
}

function OptionsBar({ studio }: Props): JSX.Element {
  const mode = studio.store.use((state) => state.mode);
  const tool = studio.store.use((state) => state.tool);
  const size = studio.store.use((state) => state.size);
  const opacity = studio.store.use((state) => state.opacity[state.tool]);
  const paintOpacity = studio.store.use((state) => state.opacity.paint);
  const stabilization = studio.store.use((state) => state.stabilization);
  const shape = studio.store.use((state) => state.selectShape);
  const selectMode = studio.store.use((state) => state.selectMode);
  const hasSelection = studio.store.use((state) => state.hasSelection);
  const tolerance = studio.store.use((state) => state.fillTolerance);
  const expand = studio.store.use((state) => state.fillExpand);
  const allLayers = studio.store.use((state) => state.fillAllLayers);

  let content: ReactNode;
  if (mode === "paint") {
    const opacityLabel = tool === "smudge" ? "Strength" : "Opacity";
    content = (
      <>
        <strong>{tool === "erase" ? "Eraser" : tool === "smudge" ? "Smudge" : "Brush"}</strong>
        <BrushPicker studio={studio} />
        <InlineSlider
          label="Size"
          value={sizeToSlider(size)}
          field={
            <NumberField
              label="Size"
              value={size}
              min={1}
              max={SIZE_LIMIT}
              suffix=" px"
              onCommit={(value) => studio.setSize(Math.round(value))}
            />
          }
          onChange={(value) => studio.setSize(sliderToSize(value))}
        />
        <InlineSlider
          label={opacityLabel}
          value={opacity}
          min={0.02}
          field={
            <NumberField
              label={opacityLabel}
              value={Math.round(opacity * 100)}
              min={2}
              max={100}
              suffix="%"
              onCommit={(value) => studio.setOpacity(value / 100)}
            />
          }
          onChange={(value) => studio.setOpacity(value)}
        />
        <InlineSlider
          label="Stabilization"
          value={stabilization}
          field={
            <NumberField
              label="Stabilization"
              value={Math.round(stabilization * 100)}
              min={0}
              max={100}
              suffix="%"
              onCommit={(value) => studio.setStabilization(value / 100)}
            />
          }
          onChange={(value) => studio.setStabilization(value)}
        />
      </>
    );
  } else if (mode === "fill") {
    content = (
      <>
        <strong>Paint bucket</strong>
        <InlineSlider
          label="Tolerance"
          value={tolerance}
          min={0}
          max={255}
          step={1}
          field={
            <NumberField
              label="Tolerance"
              value={tolerance}
              min={0}
              max={255}
              onCommit={(value) => studio.setFillOptions({ fillTolerance: Math.round(value) })}
            />
          }
          onChange={(value) => studio.setFillOptions({ fillTolerance: value })}
        />
        <InlineSlider
          label="Expand"
          value={expand}
          min={0}
          max={8}
          step={1}
          field={
            <NumberField
              label="Expand"
              value={expand}
              min={0}
              max={8}
              suffix=" px"
              onCommit={(value) => studio.setFillOptions({ fillExpand: Math.round(value) })}
            />
          }
          onChange={(value) => studio.setFillOptions({ fillExpand: value })}
        />
        <InlineSlider
          label="Opacity"
          value={paintOpacity}
          min={0.02}
          field={
            <NumberField
              label="Opacity"
              value={Math.round(paintOpacity * 100)}
              min={2}
              max={100}
              suffix="%"
              onCommit={(value) => studio.setPaintOpacity(value / 100)}
            />
          }
          onChange={(value) => studio.setPaintOpacity(value)}
        />
        <Switch
          label="Sample all layers"
          checked={allLayers}
          onChange={(value) => studio.setFillOptions({ fillAllLayers: value })}
        />
      </>
    );
  } else if (mode === "select") {
    content = (
      <>
        <strong>Select</strong>
        <Segments
          label="Shape"
          value={shape}
          options={[
            { id: "lasso", label: "Lasso", icon: <LassoSelect size={17} strokeWidth={1.75} /> },
            {
              id: "rectangle",
              label: "Rectangle",
              icon: <SquareDashed size={17} strokeWidth={1.75} />,
            },
            {
              id: "ellipse",
              label: "Ellipse",
              icon: <CircleDashed size={17} strokeWidth={1.75} />,
            },
            { id: "wand", label: "Wand", icon: <WandSparkles size={17} strokeWidth={1.75} /> },
          ]}
          onChange={(value) => studio.setSelectShape(value)}
        />
        <Segments
          label="Combine"
          value={selectMode}
          options={[
            { id: "new", label: "New" },
            { id: "add", label: "Add" },
            { id: "subtract", label: "Remove" },
          ]}
          onChange={(value) => studio.setSelectMode(value)}
        />
        <WandOptionsButton studio={studio} shown={shape === "wand"} />
        <div className="bar-buttons">
          <button type="button" disabled={!hasSelection} onClick={() => studio.deselect()}>
            Deselect
          </button>
          <SelectionEdgeButton studio={studio} />
          <button type="button" className="bar-spare" onClick={() => studio.selectAll()}>
            All
          </button>
          <button type="button" className="bar-spare" onClick={() => studio.invertSelection()}>
            Invert
          </button>
        </div>
      </>
    );
  } else if (mode === "mark") {
    content = (
      <>
        <strong>Mark up</strong>
        <span className="bar-hint">
          Circle or point at where to paint. Marks are not added to the painting.
        </span>
      </>
    );
  } else if (mode === "transform") {
    content = (
      <>
        <strong>Transform</strong>
        <span className="bar-hint">Drag to move. Pull a handle to resize or turn.</span>
        <div className="bar-buttons">
          <button type="button" onClick={() => studio.flipTransform("x")}>
            Flip horizontally
          </button>
          <button type="button" onClick={() => studio.flipTransform("y")}>
            Flip vertically
          </button>
          <button type="button" onClick={() => studio.cancelTransform()}>
            Cancel
          </button>
          <button type="button" className="primary" onClick={() => studio.settleTransform()}>
            Done
          </button>
        </div>
      </>
    );
  } else if (mode === "crop") {
    content = (
      <>
        <strong>Crop</strong>
        <span className="bar-hint">Pull a handle or drag out a frame. Keep what is inside it.</span>
        <CropRatioControl studio={studio} />
        <div className="bar-buttons">
          <button type="button" onClick={() => studio.cancelCrop()}>
            Cancel
          </button>
          <button type="button" className="primary" onClick={() => studio.applyCrop()}>
            Crop
          </button>
        </div>
      </>
    );
  } else if (mode === "hand") {
    content = (
      <>
        <strong>Hand</strong>
        <span className="bar-hint">Drag to move the view.</span>
      </>
    );
  } else {
    content = (
      <>
        <strong>Eyedropper</strong>
        <span className="bar-hint">Press on the painting to take a color.</span>
      </>
    );
  }
  return (
    <div className="options-bar" data-select={mode === "select" ? "true" : undefined}>
      {content}
    </div>
  );
}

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

/**
 * The whole AI flow in one strip below the painting. Its two rows are always there at the same
 * size, because anything that grew or moved here would slide the canvas under a raised pen.
 */
function AssistStrip({ studio, settings }: Props & { readonly settings: ReactNode }): JSX.Element {
  const assist = studio.store.use((state) => state.assist);
  const instruction = studio.store.use((state) => state.instruction);
  const marking = studio.store.use((state) => state.mode === "mark");
  const markCount = studio.store.use((state) => state.markCount);
  const model = studio.store.use((state) => state.model);
  const models = studio.store.use((state) => state.models);
  const panel = studio.store.use((state) => state.panel);
  const connected = studio.store.use((state) => state.key !== null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const settingsButton = useRef<HTMLButtonElement>(null);
  const { phase, message, strength, hidden } = assist;
  const working = phase === "preparing" || phase === "requesting";
  const ready = phase === "ready";
  const recommended = RECOMMENDED_MODELS.find(({ id }) => id === model);
  const modelName = recommended?.name ?? models.find(({ id }) => id === model)?.name ?? model;

  // The app asks for these settings when it needs a key.
  useEffect(() => {
    if (panel === "settings") {
      setSettingsOpen(true);
      studio.store.set({ panel: null });
      void studio.loadModels();
    }
  }, [panel, studio]);

  let topRow: ReactNode;
  if (ready) {
    topRow = (
      <div className="preview-banner" role="note" data-hidden={hidden}>
        {/* Keyed, so that becoming hidden plays its change instead of swapping in silently. */}
        <span key={String(hidden)} className="preview-state">
          <span className="preview-badge">{hidden ? "Hidden" : "Preview"}</span>
          <span className="preview-text">
            {hidden
              ? "Your suggestion is safe, hidden while you paint. Press Show to bring it back."
              : "This is not in your painting until you accept it."}
          </span>
          {!hidden && message !== null && <small className="preview-cost">{message}</small>}
        </span>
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
          <output>{Math.round(strength * 100)}%</output>
        </label>
        <div className="preview-actions">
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
          <button type="button" onClick={() => studio.dismissSuggestion()}>
            <X size={16} strokeWidth={1.75} />
            Dismiss
          </button>
          <button type="button" className="primary" onClick={() => studio.acceptSuggestion()}>
            <Check size={16} strokeWidth={2} />
            Accept
          </button>
        </div>
      </div>
    );
  } else if (working) {
    topRow = (
      <p className="strip-status" role="status">
        <span className="thinking" aria-hidden="true" />
        {phase === "preparing" ? "Preparing the painting…" : "Creating a suggestion…"}
        <Elapsed />
      </p>
    );
  } else if (phase === "failed") {
    topRow = (
      <p className="strip-status" role="status" data-error="true">
        {message}
      </p>
    );
  } else {
    topRow = (
      <p className="strip-status">
        {connected
          ? `Nothing lands until you accept it. ${modelName}${
              recommended === undefined
                ? ""
                : `, usually about ${recommended.cost} and ${recommended.wait}`
            }.`
          : "AI suggestions send an image of your painting to a model through your own OpenRouter account."}
      </p>
    );
  }

  return (
    <div className="assist-strip">
      <div className="strip-top">{topRow}</div>
      <div className="prompt-row">
        <button
          type="button"
          className="strip-button"
          aria-pressed={marking}
          onClick={() => studio.pickMark()}
        >
          <Highlighter size={16} strokeWidth={1.75} />
          Mark up
          <span className="count" data-empty={markCount === 0}>
            {markCount}
          </span>
        </button>
        <IconButton
          label="Clear marks"
          className="clear-marks"
          disabled={markCount === 0}
          onClick={() => studio.clearMarks()}
        >
          <X size={15} strokeWidth={1.75} />
        </IconButton>
        <input
          className="prompt-input"
          aria-label="Prompt"
          placeholder="What would you like to add or change?"
          maxLength={500}
          value={instruction}
          onChange={(event) => studio.setInstruction(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !working) {
              event.preventDefault();
              event.currentTarget.blur();
              studio.requestSuggestion();
            }
          }}
        />
        <button
          ref={settingsButton}
          type="button"
          className="strip-button model-button"
          aria-label="Assist settings"
          aria-expanded={settingsOpen}
          onClick={() => {
            setSettingsOpen(!settingsOpen);
            void studio.loadModels();
          }}
        >
          <span>Settings</span>
          <ChevronUp size={14} strokeWidth={1.75} />
        </button>
        {working ? (
          <button
            type="button"
            className="strip-button request-button"
            data-tip="Stops waiting. The provider may still bill for it"
            onClick={() => studio.cancelSuggestion()}
          >
            Cancel
          </button>
        ) : phase === "failed" && message?.includes("key") === true ? (
          <button
            type="button"
            className="strip-button request-button primary"
            onClick={() => {
              setSettingsOpen(true);
              void studio.loadModels();
            }}
          >
            Check key
          </button>
        ) : connected ? (
          <button
            type="button"
            className="strip-button request-button primary"
            data-tip={recommended === undefined ? undefined : `About ${recommended.cost}`}
            onClick={() => studio.requestSuggestion()}
          >
            <DraftingCompass size={16} strokeWidth={1.75} />
            {ready ? "Another" : phase === "failed" ? "Try again" : "Suggest"}
          </button>
        ) : (
          <button
            type="button"
            className="strip-button request-button primary"
            onClick={() => studio.openAssist()}
          >
            Connect
          </button>
        )}
      </div>
      {settingsOpen && (
        <Popover
          anchor={settingsButton}
          side="above"
          label="Assist settings"
          onClose={() => setSettingsOpen(false)}
        >
          {settings}
        </Popover>
      )}
    </div>
  );
}

/** Messages float over the painting for a moment, so showing one moves nothing. */
function Notices({ studio }: Props): JSX.Element | null {
  const notice = studio.store.use((state) => state.notice);
  const storageFailed = studio.store.use((state) => state.storageFailed);
  const text =
    notice ?? (storageFailed ? "This browser is not keeping your painting. Save a file." : null);
  if (text === null) return null;
  return (
    <p className="toast" role="status">
      {text}
    </p>
  );
}

function DockColor({ studio }: Props): JSX.Element {
  const color = studio.store.use((state) => state.color);
  const recent = studio.store.use((state) => state.recentColors);
  const open = studio.store.use((state) => state.colorDockOpen);
  return (
    <section className="dock-color" aria-label="Color">
      <button
        type="button"
        className="dock-heading"
        aria-expanded={open}
        onClick={() => studio.setColorDockOpen(!open)}
      >
        {open ? (
          <ChevronDown size={14} strokeWidth={1.75} />
        ) : (
          <ChevronRight size={14} strokeWidth={1.75} />
        )}
        Color
        <span className="dock-color-chip" style={{ backgroundColor: color }} />
      </button>
      {open && <ColorPanel value={color} recent={recent} onPick={(hex) => studio.setColor(hex)} />}
    </section>
  );
}

export function DesktopShell({
  studio,
  assist,
  children,
  renaming,
  onRenamed,
  onRename,
}: Props & {
  readonly assist: ReactNode;
  readonly children: ReactNode;
  readonly renaming: number | null;
  readonly onRenamed: () => void;
  readonly onRename: (id: number) => void;
}): JSX.Element {
  const project = useRef<HTMLInputElement>(null);
  const image = useRef<HTMLInputElement>(null);
  const showAssist = studio.store.use(
    (state) => state.assistVisible || state.assist.phase !== "idle",
  );
  const files: FileActions = {
    open: () => project.current?.click(),
    image: () => image.current?.click(),
    rename: onRename,
  };

  return (
    <>
      <AppBar studio={studio} files={files} />
      <OptionsBar studio={studio} />
      <ToolRail studio={studio} />
      <div className="workspace">
        {children}
        <Notices studio={studio} />
      </div>
      {showAssist && <AssistStrip studio={studio} settings={assist} />}
      <aside className="dock">
        <DockColor studio={studio} />
        <LayersPanel studio={studio} renaming={renaming} onRenamed={onRenamed} />
      </aside>
      <input
        ref={project}
        aria-label="Open painting file"
        className="hidden"
        type="file"
        accept=".blossom,.psd,.zip,image/*"
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file !== undefined) void studio.openFile(file);
        }}
      />
      <input
        ref={image}
        aria-label="Import image file"
        className="hidden"
        type="file"
        accept="image/*"
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file !== undefined) void studio.importImage(file);
        }}
      />
    </>
  );
}
