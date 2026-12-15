import { CopyPlus, Download, Pencil, Trash2, Upload, Circle } from "lucide-react";
import { useRef, useState, type JSX } from "react";

import type { ResolvedBrush } from "../app/brushes";
import type { Studio } from "../app/studio";
import type { BrushId, Tool } from "../engine/brush";
import { BRUSH_FILE_EXTENSION, BRUSH_LIBRARY } from "../engine/brush-profile";
import { BrushSwatch } from "./controls";
import { Menu, type MenuLine } from "./popups";

const ICON = 15;
const STROKE = 1.75;

function ShelfButton({
  brush,
  chosen,
  onPick,
  onMenu,
}: {
  readonly brush: ResolvedBrush;
  readonly chosen: boolean;
  readonly onPick: () => void;
  readonly onMenu: (x: number, y: number) => void;
}): JSX.Element {
  return (
    <button
      type="button"
      aria-pressed={chosen}
      aria-label={brush.name}
      onClick={onPick}
      onContextMenu={(event) => {
        event.preventDefault();
        onMenu(event.clientX, event.clientY);
      }}
    >
      <BrushSwatch profile={brush.profile} />
      <span>{brush.name}</span>
    </button>
  );
}

/**
 * Every brush the artist can paint with, on the docked panel and the compact one. What belongs to
 * the chosen brush is always on show in the row underneath, so nothing depends on a right-click.
 */
export function BrushShelf({
  studio,
  tool,
  onPicked,
}: {
  readonly studio: Studio;
  readonly tool: Tool;
  readonly onPicked?: () => void;
}): JSX.Element {
  const custom = studio.store.use((state) => state.customBrushes);
  const current = studio.store.use((state) =>
    state.tool === "erase" ? state.eraserBrush : state.brush,
  );
  const [menu, setMenu] = useState<{
    readonly id: BrushId;
    readonly x: number;
    readonly y: number;
  } | null>(null);
  const file = useRef<HTMLInputElement>(null);

  const pick = (id: BrushId) => {
    studio.selectTool(tool, id);
    onPicked?.();
  };
  const finish = (action: () => void) => {
    onPicked?.();
    action();
  };
  const mine = custom.some((brush) => brush.id === menu?.id);

  const menuLines: readonly MenuLine[] =
    menu === null
      ? []
      : [
          {
            label: "Edit",
            icon: <Pencil size={ICON} strokeWidth={STROKE} />,
            onSelect: () => finish(() => studio.openBrushEditor(menu.id)),
          },
          {
            label: "Duplicate",
            icon: <CopyPlus size={ICON} strokeWidth={STROKE} />,
            onSelect: () => finish(() => pick(studio.duplicateBrush(menu.id))),
          },
          {
            label: "Save to a file",
            icon: <Download size={ICON} strokeWidth={STROKE} />,
            onSelect: () => studio.exportBrush(menu.id),
          },
          ...(mine
            ? ([
                "separator",
                {
                  label: "Delete",
                  icon: <Trash2 size={ICON} strokeWidth={STROKE} />,
                  danger: true,
                  onSelect: () => studio.deleteBrush(menu.id),
                },
              ] as const)
            : []),
        ];

  const shelfOf = (brushes: readonly ResolvedBrush[], label: string) => (
    <div className="brush-library" role="group" aria-label={label}>
      {brushes.map((brush) => (
        <ShelfButton
          key={brush.id}
          brush={brush}
          chosen={current === brush.id}
          onPick={() => pick(brush.id)}
          onMenu={(x, y) => setMenu({ id: brush.id, x, y })}
        />
      ))}
    </div>
  );

  return (
    <div className="brush-shelf">
      {shelfOf(
        BRUSH_LIBRARY.map(({ id, label, profile }) => ({
          id,
          name: label,
          profile,
          builtIn: true,
        })),
        "Brush",
      )}
      {custom.length > 0 && (
        <>
          <p className="brush-shelf-title">My brushes</p>
          {shelfOf(
            custom.map((brush) => ({ ...brush, builtIn: false })),
            "My brushes",
          )}
        </>
      )}
      <div className="brush-actions">
        <button type="button" onClick={() => finish(() => studio.openBrushEditor())}>
          <Pencil size={ICON} strokeWidth={STROKE} />
          Edit
        </button>
        <button type="button" onClick={() => finish(() => pick(studio.duplicateBrush(current)))}>
          <CopyPlus size={ICON} strokeWidth={STROKE} />
          Duplicate
        </button>
        <button type="button" onClick={() => studio.exportBrush(current)}>
          <Download size={ICON} strokeWidth={STROKE} />
          Save
        </button>
        <button type="button" onClick={() => file.current?.click()}>
          <Upload size={ICON} strokeWidth={STROKE} />
          Import
        </button>
        <button type="button" onClick={() => finish(() => studio.armSizeDrag())}>
          <Circle size={ICON} strokeWidth={STROKE} />
          Set size on canvas
        </button>
      </div>
      <input
        ref={file}
        aria-label="Import brush file"
        className="hidden"
        type="file"
        accept={`${BRUSH_FILE_EXTENSION},application/json`}
        onChange={(event) => {
          const chosen = event.target.files?.[0];
          event.target.value = "";
          if (chosen !== undefined) void studio.importBrush(chosen);
        }}
      />
      {menu !== null && (
        <Menu
          x={menu.x}
          y={menu.y}
          label={studio.brushById(menu.id).name}
          lines={menuLines}
          onClose={() => setMenu(null)}
        />
      )}
    </div>
  );
}
