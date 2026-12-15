import {
  ChevronDown,
  ChevronRight,
  CopyPlus,
  CornerRightDown,
  Eye,
  EyeOff,
  Folder,
  FolderPlus,
  Grid2x2Check,
  Lock,
  LockOpen,
  Merge,
  Plus,
  Sparkles,
  Trash2,
} from "lucide-react";
import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type JSX,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
} from "react";

import type { Studio } from "../app/studio";
import { BLEND_MODES } from "../engine/blend";
import type { GroupId, LayerId, LayerInfo } from "../engine/painting";
import { IconButton } from "./controls";
import {
  buildRows,
  GROUP_BLEND_OPTIONS,
  placementAtGap,
  placementInside,
  type Placement,
  type Row,
} from "./layer-rows";
import { NumberField, Select } from "./popups";

const DRAG_PX = 5;
const SCROLL_EDGE_PX = 32;
const SCROLL_STEP_PX = 14;
const OPEN_GROUP_MS = 600;
const INDENT_PX = 14;
/** Deep nesting keeps working, but indenting forever would push names out of the panel. */
const MAXIMUM_INDENT = 5;

function Thumbnail({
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

function NameField({
  value,
  label,
  onCommit,
  onCancel,
}: {
  readonly value: string;
  readonly label: string;
  readonly onCommit: (name: string) => void;
  readonly onCancel: () => void;
}): JSX.Element {
  const input = useRef<HTMLInputElement>(null);
  const finished = useRef(false);
  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, []);
  const commit = () => {
    if (finished.current) return;
    finished.current = true;
    const name = input.current?.value.trim() ?? "";
    if (name === "" || name === value) onCancel();
    else onCommit(name);
  };
  return (
    <input
      ref={input}
      className="layer-name-field"
      aria-label={label}
      defaultValue={value}
      maxLength={80}
      onBlur={commit}
      onClick={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Enter") commit();
        else if (event.key === "Escape") {
          finished.current = true;
          onCancel();
        }
      }}
    />
  );
}

interface Drag {
  readonly ids: readonly number[];
  readonly x: number;
  readonly y: number;
  active: boolean;
}

type Drop =
  | { readonly gap: number; readonly placement: Placement | null; readonly depth: number }
  | { readonly inside: GroupId };

/** A mask's circle in a frame: a layer that is partly hidden. */
function MaskIcon({ size }: { readonly size: number }): JSX.Element {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      aria-hidden="true"
    >
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <circle cx="12" cy="12" r="4.5" />
    </svg>
  );
}

export function LayersPanel({
  studio,
  renaming,
  onRenamed,
}: {
  readonly studio: Studio;
  readonly renaming: number | null;
  readonly onRenamed: () => void;
}): JSX.Element {
  const layers = studio.store.use((state) => state.layers);
  const groups = studio.store.use((state) => state.groups);
  const root = studio.store.use((state) => state.root);
  const activeId = studio.store.use((state) => state.activeLayerId);
  const selected = studio.store.use((state) => state.selectedLayers);
  const selectedGroup = studio.store.use((state) => state.selectedGroup);
  const editingMask = studio.store.use((state) => state.editingMask);
  const suggestion = studio.store.use(({ assist }) =>
    assist.phase !== "ready" ? "none" : assist.hidden ? "hidden" : "shown",
  );
  const list = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag | null>(null);
  const dragged = useRef(false);
  const gesture = useRef(0);
  const maskSlot = useRef<HTMLSpanElement>(null);
  const openTimer = useRef<{ id: GroupId; timer: ReturnType<typeof setTimeout> } | null>(null);
  const [editing, setEditing] = useState<number | null>(null);
  const [drop, setDrop] = useState<Drop | null>(null);
  const [opacityDraft, setOpacityDraft] = useState<number | null>(null);

  useEffect(() => {
    if (renaming === null) return;
    setEditing(renaming);
    onRenamed();
  }, [renaming, onRenamed]);

  useEffect(() => {
    list.current?.querySelector('[data-active="true"]')?.scrollIntoView({ block: "nearest" });
  }, [activeId, layers.length]);

  const active = layers.find(({ id }) => id === activeId);
  const group = selectedGroup === null ? undefined : groups.find(({ id }) => id === selectedGroup);
  const picked = layers.filter(({ id }) => selected.includes(id));
  const several = group === undefined && picked.length > 1;
  const nodes = group !== undefined ? [group.id] : selected;
  const rows = buildRows(layers, groups, root);
  const blends = new Set(picked.map(({ blend }) => blend));
  const allLocked = picked.length > 0 && picked.every(({ locked }) => locked);
  const allClipped = picked.length > 0 && picked.every(({ clipped }) => clipped);
  const allAlpha = picked.length > 0 && picked.every(({ alphaLocked }) => alphaLocked);
  const canClip = picked.every((layer) => layers.indexOf(layer) > 0);
  const opacities = new Set(picked.map(({ opacity }) => opacity));

  const clearOpenTimer = () => {
    if (openTimer.current !== null) clearTimeout(openTimer.current.timer);
    openTimer.current = null;
  };

  const press = (event: PointerEvent<HTMLElement>, ids: readonly number[]) => {
    if (event.button !== 0 || event.pointerType === "touch") return;
    drag.current = { ids, x: event.clientX, y: event.clientY, active: false };
  };

  const dropAt = (clientX: number, clientY: number, ids: readonly number[]): Drop => {
    const elements = [...(list.current?.querySelectorAll<HTMLElement>("[data-row]") ?? [])];
    const box = list.current?.getBoundingClientRect();
    const pointerDepth = Math.round(Math.max(0, clientX - (box?.left ?? 0) - 18) / INDENT_PX);
    const at = (gap: number): Drop => ({
      gap,
      placement: placementAtGap(rows, gap, pointerDepth, ids, groups, root),
      depth: Math.min(pointerDepth, rows[gap - 1]?.depth ?? 0),
    });
    for (const [index, element] of elements.entries()) {
      const rect = element.getBoundingClientRect();
      if (clientY >= rect.bottom) continue;
      const row = rows[index];
      const third = rect.height / 3;
      if (row?.kind === "group" && clientY > rect.top + third && clientY < rect.bottom - third) {
        if (!ids.includes(row.group.id)) return { inside: row.group.id };
      }
      return at(clientY < rect.top + rect.height / 2 ? index : index + 1);
    }
    return at(elements.length);
  };

  const moveDrag = (event: PointerEvent<HTMLElement>) => {
    const current = drag.current;
    if (current === null) return;
    if (!current.active) {
      if (Math.hypot(event.clientX - current.x, event.clientY - current.y) < DRAG_PX) return;
      current.active = true;
      dragged.current = true;
      event.currentTarget.setPointerCapture(event.pointerId);
    }
    const box = list.current?.getBoundingClientRect();
    if (box !== undefined && list.current !== null) {
      if (event.clientY < box.top + SCROLL_EDGE_PX) list.current.scrollTop -= SCROLL_STEP_PX;
      else if (event.clientY > box.bottom - SCROLL_EDGE_PX) {
        list.current.scrollTop += SCROLL_STEP_PX;
      }
    }
    const target = dropAt(event.clientX, event.clientY, current.ids);
    setDrop(target);
    // Holding over a closed group opens it, so a layer can be placed exactly within.
    if ("inside" in target && groups.find(({ id }) => id === target.inside)?.collapsed === true) {
      if (openTimer.current?.id !== target.inside) {
        clearOpenTimer();
        const { inside } = target;
        openTimer.current = {
          id: inside,
          timer: setTimeout(() => {
            openTimer.current = null;
            studio.setGroupCollapsed(inside, false);
          }, OPEN_GROUP_MS),
        };
      }
    } else clearOpenTimer();
  };

  const endDrag = () => {
    const current = drag.current;
    const target = drop;
    drag.current = null;
    setDrop(null);
    clearOpenTimer();
    if (current === null || !current.active || target === null) return;
    const placement =
      "inside" in target
        ? placementInside(target.inside, current.ids, groups, root)
        : target.placement;
    if (placement === null) {
      if (current.ids.some((id) => groups.some((candidate) => candidate.id === id))) {
        studio.notify("A group cannot go inside itself.");
      }
      return;
    }
    studio.placeNodes(current.ids, placement.parent, placement.index);
  };

  const cancelDrag = () => {
    drag.current = null;
    setDrop(null);
    clearOpenTimer();
  };

  const dragProps = (ids: readonly number[]) => ({
    onPointerDown: (event: PointerEvent<HTMLElement>) => press(event, ids),
    onPointerMove: moveDrag,
    onPointerUp: endDrag,
    onPointerCancel: cancelDrag,
  });

  const clickLayer = (event: MouseEvent, id: LayerId) => {
    if (dragged.current) {
      dragged.current = false;
      return;
    }
    studio.pickLayer(id, { toggle: event.ctrlKey || event.metaKey, range: event.shiftKey });
  };

  const commitOpacity = (value: number) => {
    setOpacityDraft(null);
    if (group !== undefined) studio.changeGroup(group.id, { field: "opacity", value });
    else studio.changeLayers(selected, { field: "opacity", value });
  };

  const openLayerMenu = (event: MouseEvent, layer: LayerInfo, isSelected: boolean) => {
    event.preventDefault();
    if (!isSelected) studio.pickLayer(layer.id);
    studio.openLayerMenu(layer.id, event.clientX, event.clientY);
  };

  const dropDepth = drop !== null && "depth" in drop ? drop.depth : 0;
  let rendered = -1;
  const place = (content: ReactNode, key: string | number, depth: number): ReactNode => {
    rendered += 1;
    const row = rows[rendered] as Row | undefined;
    let mark: string | undefined;
    if (drop !== null) {
      if ("inside" in drop) {
        if (row?.kind === "group" && row.group.id === drop.inside) mark = "inside";
      } else if (drop.gap === rendered) mark = "before";
      else if (drop.gap === rendered + 1 && rendered === rows.length - 1) mark = "after";
    }
    return (
      <div
        key={key}
        data-row={rendered}
        data-drop={mark}
        style={{
          paddingLeft: Math.min(depth, MAXIMUM_INDENT) * INDENT_PX,
          ...(mark === "before" || mark === "after"
            ? ({ "--drop-depth": dropDepth } as CSSProperties)
            : {}),
        }}
      >
        {content}
      </div>
    );
  };

  const shownOpacity = opacityDraft ?? group?.opacity ?? active?.opacity ?? 1;

  const renderGroup = (row: Extract<Row, { kind: "group" }>) => {
    const { group: info, count, depth } = row;
    const picked = info.id === selectedGroup;
    const closed = info.collapsed;
    return place(
      <div
        className="layer-row group-row"
        data-selected={picked}
        data-hidden={!info.shown || !info.visible}
        onContextMenu={(event) => {
          event.preventDefault();
          studio.pickGroup(info.id);
          studio.openGroupMenu(info.id, event.clientX, event.clientY);
        }}
      >
        <button
          type="button"
          className="row-icon"
          aria-label={info.visible ? `Hide ${info.name}` : `Show ${info.name}`}
          aria-pressed={!info.visible}
          onClick={() => studio.changeGroup(info.id, { field: "visible", value: !info.visible })}
        >
          {info.visible ? (
            <Eye size={16} strokeWidth={1.75} />
          ) : (
            <EyeOff size={16} strokeWidth={1.75} />
          )}
        </button>
        <button
          type="button"
          className="row-icon"
          aria-label={`${closed ? "Open" : "Close"} ${info.name}`}
          aria-expanded={!closed}
          onClick={() => studio.setGroupCollapsed(info.id, !closed)}
        >
          {closed ? (
            <ChevronRight size={15} strokeWidth={1.75} />
          ) : (
            <ChevronDown size={15} strokeWidth={1.75} />
          )}
        </button>
        <Folder size={16} strokeWidth={1.75} />
        {editing === info.id ? (
          <NameField
            value={info.name}
            label="Group name"
            onCommit={(name) => {
              setEditing(null);
              studio.changeGroup(info.id, { field: "name", value: name });
            }}
            onCancel={() => setEditing(null)}
          />
        ) : (
          <button
            type="button"
            className="row-main"
            aria-label={`Select ${info.name}`}
            {...dragProps([info.id])}
            onClick={() => {
              if (dragged.current) {
                dragged.current = false;
                return;
              }
              studio.pickGroup(info.id);
            }}
            onDoubleClick={() => setEditing(info.id)}
          >
            <span className="layer-name">{info.name}</span>
            {info.blend !== "pass-through" && (
              <small>{GROUP_BLEND_OPTIONS.find(({ value }) => value === info.blend)?.label}</small>
            )}
            {info.opacity < 1 && <small>{Math.round(info.opacity * 100)}%</small>}
            <small>{count}</small>
            {info.locked && <Lock size={13} strokeWidth={1.75} aria-label="Locked" />}
          </button>
        )}
      </div>,
      `group:${info.id}`,
      depth,
    );
  };

  const renderLayer = (row: Extract<Row, { kind: "layer" }>) => {
    const { layer, depth } = row;
    const isSelected = selectedGroup === null && selected.includes(layer.id);
    const ids = isSelected ? selected : [layer.id];
    const isActive = layer.id === activeId;
    const target = isActive && layer.mask !== null ? (editingMask ? "mask" : "paint") : undefined;
    const select = (event: MouseEvent) => clickLayer(event, layer.id);
    const nameRow = (
      <>
        {layer.clipped && <CornerRightDown size={14} strokeWidth={1.75} aria-label="Clipped" />}
        <span className="layer-name">{layer.name}</span>
        {layer.blend !== "normal" && (
          <small>{BLEND_MODES.find(({ id }) => id === layer.blend)?.label}</small>
        )}
        {layer.opacity < 1 && <small>{Math.round(layer.opacity * 100)}%</small>}
        {layer.alphaLocked && (
          <Grid2x2Check size={13} strokeWidth={1.75} aria-label="Paint only on existing paint" />
        )}
        {layer.locked && <Lock size={13} strokeWidth={1.75} aria-label="Locked" />}
      </>
    );
    return place(
      <div
        className="layer-row"
        data-active={isActive}
        data-selected={isSelected}
        data-hidden={!layer.shown}
        onContextMenu={(event) => openLayerMenu(event, layer, isSelected)}
      >
        <button
          type="button"
          className="row-icon"
          aria-label={layer.visible ? `Hide ${layer.name}` : `Show ${layer.name}`}
          aria-pressed={!layer.visible}
          onClick={() => studio.changeLayer(layer.id, { field: "visible", value: !layer.visible })}
        >
          {layer.visible ? (
            <Eye size={16} strokeWidth={1.75} />
          ) : (
            <EyeOff size={16} strokeWidth={1.75} />
          )}
        </button>
        <span
          className="layer-thumb"
          data-target={target === "paint"}
          aria-hidden="true"
          onClick={select}
          {...dragProps(ids)}
        >
          <Thumbnail studio={studio} layer={layer} />
        </span>
        {layer.mask !== null && (
          <button
            type="button"
            className="layer-thumb mask-thumb"
            data-target={target === "mask"}
            data-off={!layer.mask.enabled}
            aria-label={`Paint on the mask of ${layer.name}`}
            aria-pressed={target === "mask"}
            onClick={() => studio.pickMask(layer.id)}
          >
            <Thumbnail studio={studio} layer={layer} mask />
          </button>
        )}
        {editing === layer.id ? (
          <NameField
            value={layer.name}
            label="Name"
            onCommit={(name) => {
              setEditing(null);
              studio.changeLayer(layer.id, { field: "name", value: name });
            }}
            onCancel={() => setEditing(null)}
          />
        ) : (
          <button
            type="button"
            className="row-main"
            aria-label={`Select ${layer.name}`}
            aria-current={isActive ? "true" : undefined}
            {...dragProps(ids)}
            onClick={select}
            onDoubleClick={() => setEditing(layer.id)}
          >
            {nameRow}
          </button>
        )}
      </div>,
      layer.id,
      depth,
    );
  };

  const activeMask = active?.mask ?? null;

  return (
    <section className="layers-panel" aria-label="Layers">
      {active !== undefined && (
        <div className="layer-controls">
          {/* Always one line tall, so picking layers cannot push the list under the pointer. */}
          <div className="layer-header">
            <span className="layer-count">
              {group !== undefined
                ? group.name
                : several
                  ? `${picked.length} layers selected`
                  : "Layers"}
            </span>
            {suggestion !== "none" && (
              <span className="preview-chip" key={suggestion} role="note">
                <Sparkles size={13} strokeWidth={1.75} />
                {suggestion === "hidden" ? "Hidden, not added yet" : "Preview, not added yet"}
              </span>
            )}
          </div>
          <div className="layer-controls-row">
            {group !== undefined ? (
              <Select
                label="Blend"
                value={group.blend}
                options={GROUP_BLEND_OPTIONS}
                onChange={(value) => studio.changeGroup(group.id, { field: "blend", value })}
              />
            ) : (
              <Select
                label="Blend"
                value={active.blend}
                {...(blends.size > 1 ? { display: "Mixed" } : {})}
                options={BLEND_MODES.map(({ id, label }) => ({ value: id, label }))}
                onChange={(value) => studio.changeLayers(selected, { field: "blend", value })}
              />
            )}
            <IconButton
              label="Clip to the layer below"
              active={allClipped && group === undefined}
              disabled={!canClip || group !== undefined}
              onClick={() =>
                studio.changeLayers(selected, { field: "clipped", value: !allClipped })
              }
            >
              <CornerRightDown size={17} strokeWidth={1.75} />
            </IconButton>
            <IconButton
              label="Alpha lock: paint only on existing paint"
              active={allAlpha && group === undefined}
              disabled={group !== undefined}
              onClick={() =>
                studio.changeLayers(selected, { field: "alphaLocked", value: !allAlpha })
              }
            >
              <Grid2x2Check size={17} strokeWidth={1.75} />
            </IconButton>
            <IconButton
              label={
                group !== undefined
                  ? group.locked
                    ? "Unlock group"
                    : "Lock group"
                  : allLocked
                    ? "Unlock layer"
                    : "Lock layer"
              }
              active={group?.locked ?? allLocked}
              onClick={() => {
                if (group !== undefined) {
                  studio.changeGroup(group.id, { field: "locked", value: !group.locked });
                } else studio.changeLayers(selected, { field: "locked", value: !allLocked });
              }}
            >
              {(group?.locked ?? allLocked) ? (
                <Lock size={17} strokeWidth={1.75} />
              ) : (
                <LockOpen size={17} strokeWidth={1.75} />
              )}
            </IconButton>
            <span ref={maskSlot}>
              <IconButton
                label={activeMask === null ? "Add mask" : "Mask options"}
                active={activeMask !== null && group === undefined}
                disabled={group !== undefined || several}
                onClick={() => {
                  if (activeMask === null) {
                    studio.addMask(active.id);
                    return;
                  }
                  const rect = maskSlot.current?.getBoundingClientRect();
                  studio.openLayerMenu(active.id, rect?.right ?? 0, rect?.bottom ?? 0);
                }}
              >
                <MaskIcon size={17} />
              </IconButton>
            </span>
          </div>
          <label className="inline-slider">
            <span>Opacity</span>
            <input
              className="instrument-range"
              style={{
                background: `linear-gradient(to right, var(--accent) ${shownOpacity * 100}%, #e8eaf0 0)`,
              }}
              type="range"
              aria-label="Layer opacity"
              min={0}
              max={1}
              step={0.01}
              value={shownOpacity}
              onPointerDown={() => {
                gesture.current = studio.beginGesture();
              }}
              onChange={(event) => {
                const value = event.target.valueAsNumber;
                const stroke = gesture.current === 0 ? null : gesture.current;
                if (group !== undefined) {
                  studio.changeGroup(group.id, { field: "opacity", value }, stroke);
                } else if (several) setOpacityDraft(value);
                else studio.changeLayer(active.id, { field: "opacity", value }, stroke);
              }}
              onPointerUp={(event) => {
                if (several) commitOpacity(event.currentTarget.valueAsNumber);
              }}
              onKeyUp={(event) => {
                if (several) commitOpacity(event.currentTarget.valueAsNumber);
              }}
            />
            {group === undefined && opacities.size > 1 && opacityDraft === null ? (
              <span className="readout">Mixed</span>
            ) : (
              <NumberField
                label="Layer opacity"
                value={Math.round(shownOpacity * 100)}
                min={0}
                max={100}
                suffix="%"
                onCommit={(value) => commitOpacity(value / 100)}
              />
            )}
          </label>
        </div>
      )}
      <div className="layer-list" ref={list}>
        {rows.map((row) => (row.kind === "group" ? renderGroup(row) : renderLayer(row)))}
      </div>
      <div className="layer-actions">
        <IconButton label="Add layer" onClick={() => studio.addLayer()}>
          <Plus size={18} strokeWidth={1.75} />
        </IconButton>
        <IconButton label="New group" onClick={() => studio.newGroup(nodes)}>
          <FolderPlus size={18} strokeWidth={1.75} />
        </IconButton>
        <IconButton
          label={
            group !== undefined
              ? "Duplicate group"
              : several
                ? "Duplicate selected"
                : "Duplicate layer"
          }
          onClick={() => studio.duplicateLayers(nodes)}
        >
          <CopyPlus size={18} strokeWidth={1.75} />
        </IconButton>
        <IconButton
          label={group !== undefined ? "Merge group" : several ? "Merge selected" : "Merge down"}
          disabled={group === undefined && !several && !studio.canMergeDown(activeId)}
          onClick={() => {
            if (group !== undefined) studio.mergeGroup(group.id);
            else if (several) studio.mergeLayers(selected);
            else studio.mergeDown(activeId);
          }}
        >
          <Merge size={18} strokeWidth={1.75} />
        </IconButton>
        <IconButton
          label={
            group !== undefined ? "Delete group" : several ? "Delete selected" : "Delete layer"
          }
          className="danger"
          disabled={group === undefined && selected.length >= layers.length}
          onClick={() => studio.removeLayers(nodes)}
        >
          <Trash2 size={18} strokeWidth={1.75} />
        </IconButton>
      </div>
    </section>
  );
}
