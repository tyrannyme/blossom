import {
  ArrowDown,
  ArrowUp,
  Blend,
  Check,
  Contrast,
  Circle,
  CornerRightDown,
  Crop,
  CopyPlus,
  DraftingCompass,
  Droplets,
  Eye,
  EyeOff,
  FlipHorizontal2,
  FlipVertical2,
  Grid2x2Check,
  FolderMinus,
  FolderOpen,
  FolderPlus,
  Highlighter,
  Layers,
  Lock,
  Merge,
  Move,
  Palette,
  Pencil,
  Pipette,
  Redo2,
  RotateCcw,
  RotateCw,
  Scan,
  SlidersHorizontal,
  SquareDashed,
  Trash2,
  Undo2,
  X,
} from "lucide-react";
import { useEffect, useState, type JSX } from "react";

import type { Studio } from "../app/studio";
import type { LayerInfo } from "../engine/painting";
import { Menu, type MenuLine } from "./popups";

const ICON = 16;
const STROKE = 1.75;
const ROTATE_STEP = Math.PI / 12;

function cropLines(studio: Studio): readonly MenuLine[] {
  return [
    {
      label: "Crop to frame",
      icon: <Check size={ICON} strokeWidth={2} />,
      shortcut: "Enter",
      onSelect: () => studio.applyCrop(),
    },
    {
      label: "Cancel",
      icon: <X size={ICON} strokeWidth={STROKE} />,
      shortcut: "Esc",
      onSelect: () => studio.cancelCrop(),
    },
  ];
}

function transformLines(studio: Studio): readonly MenuLine[] {
  return [
    {
      label: "Done",
      icon: <Check size={ICON} strokeWidth={2} />,
      shortcut: "Enter",
      onSelect: () => studio.settleTransform(),
    },
    {
      label: "Cancel",
      icon: <X size={ICON} strokeWidth={STROKE} />,
      shortcut: "Esc",
      onSelect: () => studio.cancelTransform(),
    },
    "separator",
    {
      label: "Flip horizontally",
      icon: <FlipHorizontal2 size={ICON} strokeWidth={STROKE} />,
      onSelect: () => studio.flipTransform("x"),
    },
    {
      label: "Flip vertically",
      icon: <FlipVertical2 size={ICON} strokeWidth={STROKE} />,
      onSelect: () => studio.flipTransform("y"),
    },
  ];
}

function suggestionLines(studio: Studio): readonly MenuLine[] {
  const { hidden } = studio.store.get().assist;
  return [
    {
      label: "Accept suggestion",
      icon: <Check size={ICON} strokeWidth={2} />,
      shortcut: "Tab",
      onSelect: () => studio.acceptSuggestion(),
    },
    {
      label: "Dismiss suggestion",
      icon: <X size={ICON} strokeWidth={STROKE} />,
      shortcut: "Esc",
      onSelect: () => studio.dismissSuggestion(),
    },
    {
      label: "Another suggestion",
      icon: <RotateCw size={ICON} strokeWidth={STROKE} />,
      shortcut: "Ctrl G",
      onSelect: () => studio.requestSuggestion(),
    },
    {
      label: hidden ? "Show suggestion" : "Hide suggestion",
      icon: hidden ? (
        <Eye size={ICON} strokeWidth={STROKE} />
      ) : (
        <EyeOff size={ICON} strokeWidth={STROKE} />
      ),
      shortcut: "H",
      onSelect: () => studio.setSuggestionHidden(!hidden),
    },
    "separator",
  ];
}

function CanvasMenu({
  studio,
  x,
  y,
  sample,
}: {
  readonly studio: Studio;
  readonly x: number;
  readonly y: number;
  readonly sample: { readonly x: number; readonly y: number };
}): JSX.Element {
  const state = studio.store.get();
  const close = () => studio.closeMenu();
  const rotated = Math.abs(studio.view.rotation) > 0.002;
  const selected = state.hasSelection;
  const [hereIds, setHereIds] = useState<readonly number[]>([]);
  useEffect(() => {
    let live = true;
    void studio.layersAt(sample).then((ids) => {
      if (live) setHereIds(ids);
    });
    return () => {
      live = false;
    };
  }, [studio, sample]);
  const here = hereIds.flatMap((id) => state.layers.filter((layer) => layer.id === id));

  const lines: readonly MenuLine[] =
    state.mode === "transform"
      ? transformLines(studio)
      : state.mode === "crop"
        ? cropLines(studio)
        : [
            ...(state.assist.phase === "ready" ? suggestionLines(studio) : []),
            {
              label: "Undo",
              icon: <Undo2 size={ICON} strokeWidth={STROKE} />,
              shortcut: "Ctrl Z",
              disabled: !state.canUndo,
              onSelect: () => studio.undo(),
            },
            {
              label: "Redo",
              icon: <Redo2 size={ICON} strokeWidth={STROKE} />,
              shortcut: "Ctrl Y",
              disabled: !state.canRedo,
              onSelect: () => studio.redo(),
            },
            "separator",
            {
              label: "Select all",
              icon: <SquareDashed size={ICON} strokeWidth={STROKE} />,
              shortcut: "Ctrl A",
              onSelect: () => studio.selectAll(),
            },
            {
              label: "Deselect",
              icon: <X size={ICON} strokeWidth={STROKE} />,
              shortcut: "Ctrl D",
              disabled: !selected,
              onSelect: () => studio.deselect(),
            },
            "separator",
            {
              label: "Transform",
              icon: <Move size={ICON} strokeWidth={STROKE} />,
              shortcut: "T",
              onSelect: () => void studio.beginTransform(),
            },
            {
              label: "Crop",
              icon: <Crop size={ICON} strokeWidth={STROKE} />,
              shortcut: "C",
              onSelect: () => studio.beginCrop(),
            },
            ...here
              .filter((layer) => layer.id !== state.activeLayerId)
              .slice(0, 3)
              .map((layer) => ({
                label: `Go to ${layer.name.length > 26 ? `${layer.name.slice(0, 25)}…` : layer.name}`,
                icon: <Layers size={ICON} strokeWidth={STROKE} />,
                onSelect: () => studio.selectLayer(layer.id),
              })),
            ...(state.mode === "paint"
              ? [
                  {
                    label: "Change brush size",
                    icon: <Circle size={ICON} strokeWidth={STROKE} />,
                    shortcut: "[ ]",
                    onSelect: () => studio.armSizeDrag(),
                  },
                ]
              : []),
            {
              label: "Pick this color",
              icon: <Pipette size={ICON} strokeWidth={STROKE} />,
              shortcut: "I",
              onSelect: () => void studio.pickColorAt(sample),
            },
            "separator",
            {
              label: "Fit to screen",
              icon: <Scan size={ICON} strokeWidth={STROKE} />,
              shortcut: "0",
              onSelect: () => studio.fit(),
            },
            {
              label: "Turn left",
              icon: <RotateCcw size={ICON} strokeWidth={STROKE} />,
              onSelect: () => studio.rotateBy(-ROTATE_STEP),
            },
            {
              label: "Turn right",
              icon: <RotateCw size={ICON} strokeWidth={STROKE} />,
              onSelect: () => studio.rotateBy(ROTATE_STEP),
            },
            ...(rotated
              ? [
                  {
                    label: "Reset rotation",
                    icon: <RotateCcw size={ICON} strokeWidth={STROKE} />,
                    onSelect: () => studio.resetRotation(),
                  },
                ]
              : []),
            ...(state.assistVisible
              ? ([
                  "separator",
                  {
                    label: "Suggest",
                    icon: <DraftingCompass size={ICON} strokeWidth={STROKE} />,
                    shortcut: "Ctrl G",
                    onSelect: () => studio.requestSuggestion(),
                  },
                  {
                    label: "Mark up for suggestion",
                    icon: <Highlighter size={ICON} strokeWidth={STROKE} />,
                    shortcut: "M",
                    onSelect: () => studio.pickMark(),
                  },
                  ...(state.markCount > 0
                    ? [
                        {
                          label: "Clear marks",
                          icon: <Trash2 size={ICON} strokeWidth={STROKE} />,
                          onSelect: () => studio.clearMarks(),
                        },
                      ]
                    : []),
                ] as const)
              : []),
          ];
  const header =
    state.mode === "transform" || state.mode === "crop" ? undefined : (
      <div className="menu-tools">
        <label>
          <span>Size</span>
          <input
            className="instrument-range"
            type="range"
            aria-label="Brush size"
            min={1}
            max={200}
            value={Math.min(200, state.size)}
            onChange={(event) => studio.setSize(event.target.valueAsNumber)}
          />
          <output>{state.size}</output>
        </label>
        {state.recentColors.length > 0 && (
          <div className="menu-colors" role="group" aria-label="Recent colors">
            {state.recentColors.slice(0, 9).map((swatch) => (
              <button
                key={swatch}
                type="button"
                aria-label={`Use ${swatch}`}
                style={{ backgroundColor: swatch }}
                onClick={() => {
                  studio.setColor(swatch);
                  close();
                }}
              />
            ))}
          </div>
        )}
      </div>
    );
  return <Menu x={x} y={y} label="Canvas" lines={lines} header={header} onClose={close} />;
}

function maskLines(studio: Studio, layer: LayerInfo, several: boolean): readonly MenuLine[] {
  const { id, mask } = layer;
  if (several) return [];
  if (mask === null) {
    return [
      {
        label: "Add mask",
        icon: <SquareDashed size={ICON} strokeWidth={STROKE} />,
        disabled: layer.frozen,
        onSelect: () => studio.addMask(id),
      },
    ];
  }
  return [
    studio.store.get().editingMask
      ? {
          label: "Paint on the layer",
          icon: <Pencil size={ICON} strokeWidth={STROKE} />,
          onSelect: () => studio.selectLayer(id),
        }
      : {
          label: "Paint on the mask",
          icon: <Pencil size={ICON} strokeWidth={STROKE} />,
          onSelect: () => studio.pickMask(id),
        },
    {
      label: mask.enabled ? "Turn mask off" : "Turn mask on",
      icon: mask.enabled ? (
        <EyeOff size={ICON} strokeWidth={STROKE} />
      ) : (
        <Eye size={ICON} strokeWidth={STROKE} />
      ),
      onSelect: () => studio.setMaskEnabled(id, !mask.enabled),
    },
    {
      label: "Invert mask",
      icon: <Contrast size={ICON} strokeWidth={STROKE} />,
      disabled: layer.frozen,
      onSelect: () => studio.invertMask(id),
    },
    {
      label: "Apply mask",
      icon: <Check size={ICON} strokeWidth={STROKE} />,
      disabled: layer.frozen || !mask.enabled,
      onSelect: () => studio.applyMask(id),
    },
    {
      label: "Delete mask",
      icon: <Trash2 size={ICON} strokeWidth={STROKE} />,
      disabled: layer.frozen,
      onSelect: () => studio.removeMask(id),
    },
  ];
}

function GroupMenu({
  studio,
  x,
  y,
  id,
  onRename,
}: {
  readonly studio: Studio;
  readonly x: number;
  readonly y: number;
  readonly id: number;
  readonly onRename: () => void;
}): JSX.Element | null {
  const group = studio.store.get().groups.find((candidate) => candidate.id === id);
  if (group === undefined) return null;
  const lines: readonly MenuLine[] = [
    {
      label: "Rename",
      icon: <Pencil size={ICON} strokeWidth={STROKE} />,
      onSelect: onRename,
    },
    {
      label: group.visible ? "Hide group" : "Show group",
      icon: group.visible ? (
        <EyeOff size={ICON} strokeWidth={STROKE} />
      ) : (
        <Eye size={ICON} strokeWidth={STROKE} />
      ),
      onSelect: () => studio.changeGroup(id, { field: "visible", value: !group.visible }),
    },
    {
      label: group.collapsed ? "Open group" : "Close group",
      icon: <FolderOpen size={ICON} strokeWidth={STROKE} />,
      onSelect: () => studio.setGroupCollapsed(id, !group.collapsed),
    },
    {
      label: group.locked ? "Unlock" : "Lock",
      icon: <Lock size={ICON} strokeWidth={STROKE} />,
      onSelect: () => studio.changeGroup(id, { field: "locked", value: !group.locked }),
    },
    "separator",
    {
      label: "Duplicate group",
      icon: <CopyPlus size={ICON} strokeWidth={STROKE} />,
      onSelect: () => studio.duplicateLayers([id]),
    },
    {
      label: "Merge group",
      icon: <Merge size={ICON} strokeWidth={STROKE} />,
      onSelect: () => studio.mergeGroup(id),
    },
    {
      label: "Ungroup",
      icon: <FolderMinus size={ICON} strokeWidth={STROKE} />,
      onSelect: () => studio.ungroup(id),
    },
    "separator",
    {
      label: "Move up",
      icon: <ArrowUp size={ICON} strokeWidth={STROKE} />,
      disabled: !studio.canMoveSelection(1),
      onSelect: () => studio.moveSelection(1),
    },
    {
      label: "Move down",
      icon: <ArrowDown size={ICON} strokeWidth={STROKE} />,
      disabled: !studio.canMoveSelection(-1),
      onSelect: () => studio.moveSelection(-1),
    },
    "separator",
    {
      label: "Delete group",
      icon: <Trash2 size={ICON} strokeWidth={STROKE} />,
      danger: true,
      onSelect: () => studio.removeLayers([id]),
    },
  ];
  return <Menu x={x} y={y} label={group.name} lines={lines} onClose={() => studio.closeMenu()} />;
}

function LayerMenu({
  studio,
  x,
  y,
  id,
  onRename,
}: {
  readonly studio: Studio;
  readonly x: number;
  readonly y: number;
  readonly id: number;
  readonly onRename: () => void;
}): JSX.Element | null {
  const { layers, selectedLayers } = studio.store.get();
  const several = selectedLayers.length > 1;
  const layer = layers.find((candidate) => candidate.id === id);
  const index = layers.indexOf(layer as (typeof layers)[number]);
  if (layer === undefined) return null;
  // Adjustments act on the current layer, so right-clicking another one makes it the current one.
  const openAdjust = (kind: "adjustHsl" | "adjustLevels" | "adjustBlur") => {
    studio.pickLayer(id);
    studio.openAdjust(kind);
  };
  const lines: readonly MenuLine[] = [
    {
      label: "Rename",
      icon: <Pencil size={ICON} strokeWidth={STROKE} />,
      onSelect: onRename,
    },
    {
      label: layer.visible ? "Hide layer" : "Show layer",
      icon: layer.visible ? (
        <EyeOff size={ICON} strokeWidth={STROKE} />
      ) : (
        <Eye size={ICON} strokeWidth={STROKE} />
      ),
      onSelect: () =>
        studio.changeLayers(selectedLayers, { field: "visible", value: !layer.visible }),
    },
    {
      label: layer.clipped ? "Stop clipping" : "Clip to layer below",
      icon: <CornerRightDown size={ICON} strokeWidth={STROKE} />,
      disabled: index === 0,
      onSelect: () =>
        studio.changeLayers(selectedLayers, { field: "clipped", value: !layer.clipped }),
    },
    "separator",
    {
      label: layer.locked ? "Unlock" : "Lock",
      icon: <Lock size={ICON} strokeWidth={STROKE} />,
      onSelect: () =>
        studio.changeLayers(selectedLayers, { field: "locked", value: !layer.locked }),
    },
    {
      label: layer.alphaLocked ? "Let paint go anywhere" : "Paint only on existing paint",
      icon: <Grid2x2Check size={ICON} strokeWidth={STROKE} />,
      onSelect: () =>
        studio.changeLayers(selectedLayers, {
          field: "alphaLocked",
          value: !layer.alphaLocked,
        }),
    },
    {
      label: "Make white transparent",
      icon: <Blend size={ICON} strokeWidth={STROKE} />,
      disabled: layer.frozen || several,
      onSelect: () => studio.whiteToTransparent(id),
    },
    {
      label: "Hue and saturation…",
      icon: <Palette size={ICON} strokeWidth={STROKE} />,
      disabled: layer.frozen,
      onSelect: () => openAdjust("adjustHsl"),
    },
    {
      label: "Levels…",
      icon: <SlidersHorizontal size={ICON} strokeWidth={STROKE} />,
      disabled: layer.frozen,
      onSelect: () => openAdjust("adjustLevels"),
    },
    {
      label: "Blur…",
      icon: <Droplets size={ICON} strokeWidth={STROKE} />,
      disabled: layer.frozen,
      onSelect: () => openAdjust("adjustBlur"),
    },
    "separator",
    ...maskLines(studio, layer, several),
    "separator",
    {
      label: "New group",
      icon: <FolderPlus size={ICON} strokeWidth={STROKE} />,
      onSelect: () => studio.newGroup(selectedLayers),
    },
    ...(layer.parent === null
      ? []
      : ([
          {
            label: "Take out of group",
            icon: <FolderMinus size={ICON} strokeWidth={STROKE} />,
            onSelect: () => studio.moveOutOfGroup(selectedLayers),
          },
        ] satisfies MenuLine[])),
    {
      label: "Select this layer's paint",
      icon: <SquareDashed size={ICON} strokeWidth={STROKE} />,
      onSelect: () => studio.selectLayerPaint(id),
    },
    {
      label: several ? "Duplicate selected" : "Duplicate",
      icon: <CopyPlus size={ICON} strokeWidth={STROKE} />,
      onSelect: () => studio.duplicateLayers(selectedLayers),
    },
    {
      label: several ? "Merge selected" : "Merge down",
      icon: <Merge size={ICON} strokeWidth={STROKE} />,
      disabled: !several && !studio.canMergeDown(id),
      onSelect: () => (several ? studio.mergeLayers(selectedLayers) : studio.mergeDown(id)),
    },
    "separator",
    {
      label: "Move up",
      icon: <ArrowUp size={ICON} strokeWidth={STROKE} />,
      disabled: !studio.canMoveSelection(1),
      onSelect: () => studio.moveSelection(1),
    },
    {
      label: "Move down",
      icon: <ArrowDown size={ICON} strokeWidth={STROKE} />,
      disabled: !studio.canMoveSelection(-1),
      onSelect: () => studio.moveSelection(-1),
    },
    "separator",
    {
      label: several ? "Delete selected" : "Delete layer",
      icon: <Trash2 size={ICON} strokeWidth={STROKE} />,
      danger: true,
      disabled: selectedLayers.length >= layers.length,
      onSelect: () => studio.removeLayers(selectedLayers),
    },
  ];
  return <Menu x={x} y={y} label={layer.name} lines={lines} onClose={() => studio.closeMenu()} />;
}

export function Menus({
  studio,
  onRename,
}: {
  readonly studio: Studio;
  readonly onRename: (id: number) => void;
}): JSX.Element | null {
  const menu = studio.store.use((state) => state.menu);
  if (menu === null) return null;
  if (menu.kind === "group") {
    return (
      <GroupMenu
        studio={studio}
        x={menu.x}
        y={menu.y}
        id={menu.id}
        onRename={() => onRename(menu.id)}
      />
    );
  }
  if (menu.kind === "layer") {
    return (
      <LayerMenu
        studio={studio}
        x={menu.x}
        y={menu.y}
        id={menu.id}
        onRename={() => onRename(menu.id)}
      />
    );
  }
  return <CanvasMenu studio={studio} x={menu.x} y={menu.y} sample={menu.sample} />;
}
