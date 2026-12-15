import { Copy, Download, Ellipsis, Pencil, Plus, Trash2, X } from "lucide-react";
import { useEffect, useRef, useState, type JSX } from "react";

import type { Studio } from "../app/studio";
import type { PaintingEntry } from "../worker/storage";
import { IconButton } from "./controls";
import { Dialog, Menu, useFocusInside, type MenuLine } from "./popups";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const relative = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
const dated = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });

function touched(at: number): string {
  const age = Date.now() - at;
  if (age < MINUTE) return "Just now";
  if (age < HOUR) return relative.format(-Math.floor(age / MINUTE), "minute");
  if (age < DAY) return relative.format(-Math.floor(age / HOUR), "hour");
  if (age < 7 * DAY) return relative.format(-Math.floor(age / DAY), "day");
  return dated.format(at);
}

function Page({
  entry,
  current,
  renaming,
  onOpen,
  onMenu,
  onRenamed,
}: {
  readonly entry: PaintingEntry;
  readonly current: boolean;
  readonly renaming: boolean;
  readonly onOpen: () => void;
  readonly onMenu: (x: number, y: number) => void;
  readonly onRenamed: (name: string | null) => void;
}): JSX.Element {
  const [cover, setCover] = useState<string | null>(null);
  useEffect(() => {
    if (entry.thumbnail === null) return undefined;
    const url = URL.createObjectURL(new Blob([entry.thumbnail], { type: "image/png" }));
    setCover(url);
    return () => URL.revokeObjectURL(url);
  }, [entry.thumbnail]);

  return (
    <li className="page" data-current={current}>
      <button
        type="button"
        className="page-cover"
        aria-label={`Open ${entry.name}`}
        onClick={onOpen}
        onContextMenu={(event) => {
          event.preventDefault();
          onMenu(event.clientX, event.clientY);
        }}
      >
        {cover !== null ? (
          <img src={cover} alt="" draggable={false} />
        ) : (
          <span
            className="page-blank"
            style={{ aspectRatio: `${entry.width} / ${entry.height}` }}
          />
        )}
      </button>
      <div className="page-caption">
        {renaming ? (
          <input
            aria-label="Painting name"
            defaultValue={entry.name}
            maxLength={80}
            autoFocus
            onFocus={(event) => event.target.select()}
            onBlur={(event) => onRenamed(event.target.value)}
            onKeyDown={(event) => {
              event.stopPropagation();
              if (event.key === "Enter") event.currentTarget.blur();
              if (event.key === "Escape") onRenamed(null);
            }}
          />
        ) : (
          <strong title={entry.name}>{entry.name}</strong>
        )}
        <small>{current ? "Open now" : touched(entry.updatedAt)}</small>
      </div>
      <button
        type="button"
        className="page-more"
        aria-label={`More for ${entry.name}`}
        onClick={(event) => {
          const box = event.currentTarget.getBoundingClientRect();
          onMenu(box.left, box.bottom + 4);
        }}
      >
        <Ellipsis size={18} strokeWidth={1.75} />
      </button>
    </li>
  );
}

/** Where every painting lives. It is a place to go, and never something that stands in the way. */
export function Sketchbook({ studio }: { readonly studio: Studio }): JSX.Element {
  const currentId = studio.store.use((state) => state.paintingId);
  const mayBeCleared = studio.store.use((state) => state.mayBeCleared);
  const version = studio.store.use((state) => state.libraryVersion);
  const root = useRef<HTMLDivElement>(null);
  const keepFocus = useFocusInside(root);
  const file = useRef<HTMLInputElement>(null);
  const [entries, setEntries] = useState<readonly PaintingEntry[] | null>(null);
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<PaintingEntry | null>(null);

  const refresh = () => void studio.listPaintings().then(setEntries);
  useEffect(refresh, [studio, version, currentId]);

  const target = entries?.find(({ id }) => id === menu?.id);
  const lines: readonly MenuLine[] =
    target === undefined
      ? []
      : [
          {
            label: "Rename",
            icon: <Pencil size={16} strokeWidth={1.75} />,
            onSelect: () => setRenaming(target.id),
          },
          {
            label: "Duplicate",
            icon: <Copy size={16} strokeWidth={1.75} />,
            onSelect: () => void studio.duplicatePainting(target.id).then(refresh),
          },
          {
            label: "Download",
            icon: <Download size={16} strokeWidth={1.75} />,
            onSelect: () => void studio.downloadPainting(target.id, target.name),
          },
          "separator",
          {
            label: "Delete",
            icon: <Trash2 size={16} strokeWidth={1.75} />,
            danger: true,
            onSelect: () => setDeleting(target),
          },
        ];

  return (
    <div
      ref={root}
      className="sketchbook"
      role="dialog"
      aria-modal="true"
      aria-label="Sketchbook"
      tabIndex={-1}
      onKeyDown={(event) => {
        event.stopPropagation();
        keepFocus(event);
        if (event.key === "Escape" && menu === null && deleting === null) studio.closeDialog();
      }}
    >
      <header className="sketchbook-head">
        <h1>Sketchbook</h1>
        <p>
          Your paintings are kept in this browser.
          {mayBeCleared &&
            " It may clear them if space runs low or you stay away for a week, so back them up."}
        </p>
        <span className="bar-space" />
        <button type="button" onClick={() => file.current?.click()}>
          Open a file
        </button>
        <button type="button" onClick={() => void studio.backUpAll()}>
          Back up everything
        </button>
        <IconButton label="Back to painting" onClick={() => studio.closeDialog()}>
          <X size={20} strokeWidth={1.75} />
        </IconButton>
      </header>
      <ol className="pages">
        <li className="page">
          <button
            type="button"
            className="page-cover page-new"
            onClick={() => studio.openNewDialog()}
          >
            <Plus size={28} strokeWidth={1.5} />
            New painting
          </button>
        </li>
        {(entries ?? []).map((entry) => (
          <Page
            key={entry.id}
            entry={entry}
            current={entry.id === currentId}
            renaming={renaming === entry.id}
            onOpen={() => {
              if (entry.id === currentId) studio.closeDialog();
              else void studio.openPainting(entry.id);
            }}
            onMenu={(x, y) => setMenu({ id: entry.id, x, y })}
            onRenamed={(name) => {
              setRenaming(null);
              if (name !== null) void studio.renamePainting(entry.id, name).then(refresh);
            }}
          />
        ))}
      </ol>
      <input
        ref={file}
        aria-label="Open a file"
        className="hidden"
        type="file"
        accept=".blossom,.psd,.zip,image/*"
        onChange={(event) => {
          const chosen = event.target.files?.[0];
          event.target.value = "";
          if (chosen !== undefined) void studio.openFile(chosen);
        }}
      />
      {menu !== null && target !== undefined && (
        <Menu
          x={menu.x}
          y={menu.y}
          label={target.name}
          lines={lines}
          onClose={() => setMenu(null)}
        />
      )}
      {deleting !== null && (
        <Dialog title={`Delete “${deleting.name}”?`} onClose={() => setDeleting(null)}>
          <p className="hint">
            This can&rsquo;t be undone. Download it first if you might want it.
          </p>
          <div className="dialog-actions">
            <span />
            <button type="button" data-autofocus onClick={() => setDeleting(null)}>
              Keep it
            </button>
            <button
              type="button"
              className="danger-action"
              onClick={() => {
                const { id } = deleting;
                setDeleting(null);
                void studio.removePainting(id).then(refresh);
              }}
            >
              Delete
            </button>
          </div>
        </Dialog>
      )}
    </div>
  );
}

/** A first visit gets one quiet sentence on the paper, which goes away at the first mark. */
export function Welcome({ studio }: { readonly studio: Studio }): JSX.Element | null {
  const showing = studio.store.use(
    (state) => !state.welcomed && state.empty && !state.painting && state.dialog === null,
  );
  const notKept = studio.store.use((state) => state.storageFailed);
  const file = useRef<HTMLInputElement>(null);
  if (!showing) return null;
  return (
    <div className="welcome">
      <h1>A new painting</h1>
      <p>
        Paint anywhere. It&rsquo;s free, needs no account
        {notKept ? "" : ", and your paintings are kept in this browser"}. Strokes are recorded so
        you can replay them, unless you choose Pause recording.
      </p>
      <button type="button" onClick={() => file.current?.click()}>
        Start from an image
      </button>
      <input
        ref={file}
        aria-label="Start from an image"
        className="hidden"
        type="file"
        accept=".blossom,.psd,.zip,image/*"
        onChange={(event) => {
          const chosen = event.target.files?.[0];
          event.target.value = "";
          if (chosen !== undefined) void studio.openFile(chosen);
        }}
      />
    </div>
  );
}
