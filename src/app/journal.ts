import { BRUSH_LIBRARY } from "../engine/brush";
import { MAXIMUM_JOURNAL_ENTRIES, type JournalEntry } from "../engine/journal";

const brushName = (id: string) => BRUSH_LIBRARY.find((brush) => brush.id === id)?.label ?? id;

export interface HistoryLine {
  readonly at: number;
  readonly title: string;
  /** The words the artist typed, when there were any. */
  readonly prompt?: string;
  readonly note?: string;
  readonly isSuggestion: boolean;
  /** How many strokes in a row this line stands for. */
  readonly count: number;
  readonly isStrokes?: boolean;
}

const text = (value: unknown) => (typeof value === "string" ? value : "");
const money = (value: unknown) => (typeof value === "number" ? `$${value.toFixed(3)}` : null);

const SELECTION_LINES: Readonly<Record<string, string>> = {
  wand: "Selected an area with the wand",
  color: "Selected a color everywhere",
  layer: "Selected a layer's paint",
  move: "Moved the selection",
  feather: "Softened the selection's edge",
  grow: "Grew the selection",
  shrink: "Shrank the selection",
};

function titleFor({ kind, detail }: JournalEntry): Omit<HistoryLine, "at" | "count"> {
  const plain = (title: string, note?: string) => ({
    title,
    isSuggestion: false,
    ...(note === undefined ? {} : { note }),
  });
  const layer = text(detail.layer);
  switch (kind) {
    case "stroke": {
      const tool = text(detail.tool);
      const name = tool === "erase" ? "Erased" : tool === "smudge" ? "Smudged" : "Painted";
      return plain(name, layer);
    }
    case "fill":
      return plain("Filled with paint", layer);
    case "suggestion.request": {
      const wish = text(detail.instruction);
      const base = {
        title: "Asked for a suggestion",
        isSuggestion: true,
        note: `${text(detail.mode)} · ${text(detail.model)}${detail.marks ? ` · ${String(detail.marks)} marks` : ""}`,
      };
      return wish === "" ? base : { ...base, prompt: wish };
    }
    case "suggestion.result": {
      const cost = money(detail.cost);
      const seconds = typeof detail.seconds === "number" ? `${detail.seconds.toFixed(1)} s` : "";
      return {
        title: "Suggestion arrived",
        isSuggestion: true,
        note: cost === null ? seconds : `${seconds} · ${cost}`,
      };
    }
    case "suggestion.failed":
      return { title: "Suggestion failed", isSuggestion: true, note: text(detail.message) };
    case "suggestion.accept":
      return { title: "Accepted the suggestion", isSuggestion: true };
    case "suggestion.undo":
      return { title: "Undid the suggestion", isSuggestion: true };
    case "suggestion.redo":
      return { title: "Brought the suggestion back", isSuggestion: true };
    case "suggestion.dismiss":
      return { title: "Dismissed the suggestion", isSuggestion: true };
    case "suggestion.cancel":
      return { title: "Cancelled the suggestion", isSuggestion: true };
    case "undo":
      return plain("Undid an edit");
    case "redo":
      return plain("Redid an edit");
    case "transform":
      return plain("Transformed", layer);
    case "selection": {
      const action = text(detail.action);
      return plain(SELECTION_LINES[action] ?? `Selection: ${action}`);
    }
    case "layer":
      return plain(`Layers: ${text(detail.action)}`, layer);
    case "document.new":
      return plain("Started a new painting", `${String(detail.width)} × ${String(detail.height)}`);
    case "adjust": {
      const kind = text(detail.kind);
      const name =
        kind === "blur"
          ? "Blurred"
          : kind === "levels"
            ? "Adjusted levels"
            : "Adjusted hue and saturation";
      return plain(name, layer);
    }
    case "canvas":
      return plain(
        detail.action === "scale" ? "Scaled the painting" : "Changed the canvas size",
        `${String(detail.width)} × ${String(detail.height)}`,
      );
    case "background":
      return plain("Changed the paper", text(detail.background));
    case "paste":
      return plain("Pasted");
    case "paste.foreign":
      return plain("Pasted from another painting");
    case "recording.started":
      return plain("Recording started", "There was already paint here");
    case "recording.paused":
      return plain("Paused recording");
    case "recording.resumed":
      return plain("Resumed recording");
    case "file.open":
      return plain("Opened a file", text(detail.name));
    case "file.import":
      return plain("Imported an image", text(detail.name));
    case "file.export":
      return plain(`Exported ${text(detail.format)}`);
    default:
      return plain(kind);
  }
}

/** Newest first, with runs of strokes folded together so the list stays short. */
export function historyLines(entries: readonly JournalEntry[]): readonly HistoryLine[] {
  const lines: HistoryLine[] = [];
  let brushes = new Set<string>();
  for (const entry of entries) {
    const line = { ...titleFor(entry), at: entry.at, count: 1 };
    const previous = lines.at(-1);
    if (entry.kind === "stroke") {
      const brush = brushName(text(entry.detail.brush));
      if (previous?.title === line.title && previous.isStrokes === true) {
        brushes.add(brush);
        lines[lines.length - 1] = {
          ...previous,
          at: line.at,
          count: previous.count + 1,
          note: [...brushes].join(", "),
        };
        continue;
      }
      brushes = new Set([brush]);
      lines.push({ ...line, note: brush, isStrokes: true });
      continue;
    }
    lines.push(line);
  }
  return lines.reverse();
}

/** Time away longer than this starts a new sitting. */
const SESSION_GAP_MS = 30 * 60_000;

export interface Session {
  readonly start: number;
  readonly end: number;
  readonly strokes: number;
  readonly lines: readonly HistoryLine[];
}

/** Newest first, broken up by the times the artist came back to it. */
export function sessionsOf(entries: readonly JournalEntry[]): readonly Session[] {
  const groups: JournalEntry[][] = [];
  for (const entry of entries) {
    const group = groups.at(-1);
    const last = group?.at(-1);
    if (group === undefined || last === undefined || entry.at - last.at > SESSION_GAP_MS) {
      groups.push([entry]);
    } else group.push(entry);
  }
  return groups
    .map((group) => ({
      start: (group[0] as JournalEntry).at,
      end: (group.at(-1) as JournalEntry).at,
      strokes: group.filter(({ kind }) => kind === "stroke").length,
      lines: historyLines(group),
    }))
    .reverse();
}

export interface Authorship {
  readonly strokes: number;
  readonly sessions: number;
  readonly imagesImported: number;
  /** Pieces of other paintings, whose making is recorded there and not here. */
  readonly piecesPasted: number;
  /** Less the ones undone afterwards. */
  readonly suggestionsAccepted: number;
  /** Something may have happened that these numbers do not count. */
  readonly incomplete: boolean;
}

/** What the record holds, and whether it holds everything. It never claims more than was noted. */
export function authorship(entries: readonly JournalEntry[]): Authorship {
  const count = (wanted: string) => entries.filter(({ kind }) => kind === wanted).length;
  return {
    strokes: count("stroke"),
    sessions: sessionsOf(entries).length,
    imagesImported: count("file.import"),
    piecesPasted: count("paste.foreign"),
    suggestionsAccepted: Math.max(
      0,
      count("suggestion.accept") - count("suggestion.undo") + count("suggestion.redo"),
    ),
    incomplete:
      entries.length >= MAXIMUM_JOURNAL_ENTRIES ||
      entries.some(({ kind }) => kind === "recording.started" || kind === "recording.paused"),
  };
}
