import { useEffect, useMemo, useRef, useState, type JSX } from "react";

import { authorship, sessionsOf, type HistoryLine } from "../app/journal";
import type { Studio } from "../app/studio";
import type { JournalEntry } from "../engine/journal";
import { Dialog } from "./popups";

const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const day = new Intl.DateTimeFormat(undefined, {
  weekday: "short",
  month: "short",
  day: "numeric",
});
const FILM_FRAMES = 24;

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

/** A painting's making as something to drag through, built in the background as it replays. */
function Filmstrip({ studio }: { readonly studio: Studio }): JSX.Element | null {
  const [frames, setFrames] = useState<readonly string[]>([]);
  const [at, setAt] = useState<number | null>(null);
  const urls = useRef<string[]>([]);

  useEffect(() => {
    const made = urls.current;
    const stop = studio.startFilmstrip(FILM_FRAMES, (index, png) => {
      made[index] = URL.createObjectURL(new Blob([png], { type: "image/png" }));
      setFrames([...made]);
    });
    return () => {
      stop();
      made.forEach((url) => URL.revokeObjectURL(url));
    };
  }, [studio]);

  const shown = at ?? frames.length - 1;
  return (
    <div className="film">
      <div className="film-frame">
        {frames.length > 0 ? (
          <img src={frames[Math.min(shown, frames.length - 1)]} alt="" draggable={false} />
        ) : (
          <p className="hint">Replaying your strokes…</p>
        )}
      </div>
      <input
        className="instrument-range"
        type="range"
        aria-label="Move through the making of this painting"
        min={0}
        max={Math.max(0, frames.length - 1)}
        step={1}
        disabled={frames.length < 2}
        value={Math.max(0, shown)}
        style={{
          background: `linear-gradient(to right, var(--accent) ${
            frames.length < 2 ? 0 : (Math.max(0, shown) / (frames.length - 1)) * 100
          }%, var(--track) 0)`,
        }}
        onChange={(event) => setAt(event.target.valueAsNumber)}
      />
    </div>
  );
}

function Line({ line }: { readonly line: HistoryLine }): JSX.Element {
  return (
    <li data-suggestion={line.isSuggestion}>
      <div>
        <strong>
          {line.title}
          {line.count > 1 && <span> × {line.count}</span>}
        </strong>
        {line.prompt !== undefined && <q>{line.prompt}</q>}
        {line.note !== undefined && line.note !== "" && <small>{line.note}</small>}
      </div>
      <time dateTime={new Date(line.at).toISOString()}>{clock.format(line.at)}</time>
    </li>
  );
}

/** What was recorded about how this painting was made. */
export function HistoryDialog({ studio }: { readonly studio: Studio }): JSX.Element {
  const [entries, setEntries] = useState<readonly JournalEntry[] | null>(null);
  const [onlyAi, setOnlyAi] = useState(false);
  const recording = studio.store.use((state) => state.historyEnabled);

  useEffect(() => {
    void studio.readJournal().then(setEntries);
  }, [studio]);

  const sessions = useMemo(() => sessionsOf(entries ?? []), [entries]);
  const made = useMemo(() => authorship(entries ?? []), [entries]);
  const shown = sessions
    .map((session) => ({
      ...session,
      lines: session.lines.filter((line) => !onlyAi || line.isSuggestion),
    }))
    .filter(({ lines }) => lines.length > 0);

  return (
    <Dialog title="How this was made" onClose={() => studio.closeDialog()}>
      {entries !== null && (
        <p className="authorship">
          {recording ? (
            <>
              <strong>Recorded:</strong> {plural(made.strokes, "stroke")} over{" "}
              {plural(made.sessions, "sitting")}
              {made.imagesImported > 0 && `, ${plural(made.imagesImported, "image")} imported`}
              {made.piecesPasted > 0 &&
                `, ${plural(made.piecesPasted, "piece")} pasted from another painting`}
              ,{" "}
              {made.suggestionsAccepted > 0
                ? `${plural(made.suggestionsAccepted, "AI suggestion")} accepted`
                : "no AI suggestions accepted"}
              .{made.incomplete && " Part of this painting was not recorded."}
            </>
          ) : (
            "Recording is off for this painting, so nothing was kept."
          )}
        </p>
      )}
      {recording && made.strokes > 0 && <Filmstrip studio={studio} />}
      <div className="history-tools">
        <div className="bar-segments" role="group" aria-label="Show">
          <button type="button" aria-pressed={!onlyAi} onClick={() => setOnlyAi(false)}>
            Everything
          </button>
          <button type="button" aria-pressed={onlyAi} onClick={() => setOnlyAi(true)}>
            Prompts
          </button>
        </div>
        <button type="button" className="history-export" onClick={() => void studio.exportTrace()}>
          Export trace
        </button>
        <button
          type="button"
          className="history-export"
          data-autofocus
          onClick={() => studio.closeDialog()}
        >
          Close
        </button>
      </div>
      <ol className="history-list" aria-label="History of this painting">
        {shown.map((session) => (
          <li key={session.start} className="history-session">
            <h3>
              {day.format(session.start)}
              {session.strokes > 0 && <span> · {plural(session.strokes, "stroke")}</span>}
            </h3>
            <ol>
              {session.lines.map((line, index) => (
                <Line key={`${line.at}:${index}`} line={line} />
              ))}
            </ol>
          </li>
        ))}
        {entries !== null && shown.length === 0 && <li className="history-empty">Nothing yet.</li>}
      </ol>
      <p className="hint">
        A trace holds this list with your prompts, the images sent to the model this session, and
        your browser&rsquo;s version. It never contains your OpenRouter key.
      </p>
    </Dialog>
  );
}
