import { useEffect, useRef, useState, type JSX } from "react";

import { hexToRgb, rgbToHex } from "../app/color";
import type { Studio } from "../app/studio";
import type { Paper } from "../engine/painting";
import { historyWeight, planTimelapse } from "../engine/timelapse";
import type { HistoryInfo } from "../worker/history";
import { keys } from "./keys";
import { ColorPanel } from "./color-panel";
import { Dialog, Popover, Switch } from "./popups";

const PAPERS = [
  { id: "white", label: "White", hex: "#ffffff" },
  { id: "cream", label: "Cream", hex: "#f6efe0" },
  { id: "black", label: "Black", hex: "#000000" },
] as const;

type Choice = (typeof PAPERS)[number]["id"] | "custom" | "transparent";

function choiceFor(paper: Paper): Choice {
  if (paper === null) return "transparent";
  const hex = rgbToHex(...paper);
  return PAPERS.find((option) => option.hex === hex)?.id ?? "custom";
}

/** The same choice whenever a painting's paper is decided: creating, changing, exporting. */
export function BackgroundPicker({
  value,
  onChange,
}: {
  readonly value: Paper;
  readonly onChange: (paper: Paper) => void;
}): JSX.Element {
  const [choice, setChoice] = useState(() => choiceFor(value));
  const [custom, setCustom] = useState(() => (value === null ? "#d9c7a8" : rgbToHex(...value)));
  const [editing, setEditing] = useState(false);
  const customButton = useRef<HTMLButtonElement>(null);

  const pick = (next: Choice) => {
    setChoice(next);
    setEditing(next === "custom");
    const named = PAPERS.find((option) => option.id === next);
    if (named !== undefined) onChange(hexToRgb(named.hex));
    else if (next === "custom") onChange(hexToRgb(custom));
    else onChange(null);
  };

  const options: readonly { id: Choice; label: string; swatch: string | null }[] = [
    ...PAPERS.map(({ id, label, hex }) => ({ id, label, swatch: hex })),
    { id: "transparent", label: "None", swatch: null },
    { id: "custom", label: "Color", swatch: custom },
  ];

  return (
    <div className="background-picker">
      <div
        className="background-options"
        role="radiogroup"
        aria-label="Paper"
        onKeyDown={(event) => {
          const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
          if (step === undefined) return;
          event.preventDefault();
          const all = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button")];
          const at = all.indexOf(document.activeElement as HTMLButtonElement);
          const next = (at + step + all.length) % all.length;
          all[next]?.focus();
          // The last one opens a color picker, which takes a press of its own.
          if (next < all.length - 1) all[next]?.click();
        }}
      >
        {options.map(({ id, label, swatch }) => (
          <button
            key={id}
            ref={id === "custom" ? customButton : undefined}
            type="button"
            role="radio"
            aria-checked={choice === id}
            aria-label={id === "transparent" ? "Transparent" : label}
            onClick={() => pick(id)}
          >
            <span
              className={swatch === null ? "background-swatch checker" : "background-swatch"}
              style={swatch === null ? undefined : { backgroundColor: swatch }}
            />
            {label}
          </button>
        ))}
      </div>
      {editing && (
        <Popover
          anchor={customButton}
          side="above"
          label="Paper color"
          onClose={() => setEditing(false)}
        >
          <ColorPanel
            value={custom}
            onPick={(hex) => {
              setCustom(hex);
              onChange(hexToRgb(hex));
            }}
          />
        </Popover>
      )}
    </div>
  );
}

/** Tried on the painting itself, in plain view, and only applied as one undoable edit at the end. */
export function PaperDialog({ studio }: { readonly studio: Studio }): JSX.Element {
  const current = studio.store.use((state) => state.paper);
  const [paper, setPaper] = useState<Paper>(current);
  useEffect(() => () => studio.previewPaper(undefined), [studio]);
  return (
    <Dialog title="Paper" clear onClose={() => studio.closeDialog()}>
      <BackgroundPicker
        value={paper}
        onChange={(next) => {
          setPaper(next);
          studio.previewPaper(next);
        }}
      />
      <div className="dialog-actions">
        <span />
        <button type="button" onClick={() => studio.closeDialog()}>
          Cancel
        </button>
        <button
          type="button"
          className="primary"
          data-autofocus
          onClick={() => studio.setPaper(paper)}
        >
          Use this paper
        </button>
      </div>
    </Dialog>
  );
}

const TIMELAPSE_LENGTHS = [
  { seconds: 15, label: "15 s" },
  { seconds: 30, label: "30 s" },
  { seconds: 60, label: "60 s" },
  { seconds: null, label: "All" },
] as const;

function roughTime(seconds: number): string {
  if (seconds < 20) return "a few seconds";
  if (seconds < 75) return "about a minute";
  return `about ${Math.round(seconds / 60)} minutes`;
}

type ExportFormat = "png" | "psd" | "blossom" | "timelapse";

const EXPORT_FORMATS: readonly { readonly id: ExportFormat; readonly label: string }[] = [
  { id: "png", label: "Image" },
  { id: "psd", label: "Photoshop" },
  { id: "blossom", label: "Blossom file" },
  { id: "timelapse", label: "Timelapse" },
];

const EXPORT_SCALES = [
  { value: 0.5, label: "50%" },
  { value: 1, label: "100%" },
  { value: 2, label: "200%" },
] as const;

/** Every way out of the app in one place, showing what will actually be made. */
export function ExportDialog({
  studio,
  startFormat = "png",
}: {
  readonly studio: Studio;
  readonly startFormat?: ExportFormat;
}): JSX.Element {
  const painting = studio.store.use((state) => state.paintingName);
  const current = studio.store.use((state) => state.paper);
  const width = studio.store.use((state) => state.width);
  const height = studio.store.use((state) => state.height);
  const recording = studio.store.use((state) => state.historyEnabled);
  const running = studio.store.use((state) => state.timelapseProgress !== null);
  const [format, setFormat] = useState<ExportFormat>(startFormat);
  const [name, setName] = useState(painting);
  const [paper, setPaper] = useState<Paper>(current);
  const [scale, setScale] = useState(1);
  const [withHistory, setWithHistory] = useState(true);
  const [seconds, setSeconds] = useState<number | null>(30);
  const [info, setInfo] = useState<HistoryInfo | null>(null);
  const [preview, setPreview] = useState<string | null>(null);

  useEffect(() => {
    void studio.historyInfo().then(setInfo);
  }, [studio]);

  const previewPaper = format === "png" ? paper : current;
  useEffect(() => {
    let live = true;
    let shown: string | null = null;
    void studio
      .exportPreview(previewPaper)
      .then((bytes) => {
        if (!live) return;
        shown = URL.createObjectURL(new Blob([bytes], { type: "image/png" }));
        setPreview(shown);
      })
      .catch((error: unknown) => console.error(error));
    return () => {
      live = false;
      if (shown !== null) URL.revokeObjectURL(shown);
    };
  }, [studio, previewPaper]);

  const weight = info === null ? 0 : historyWeight(info.samples, info.edits, info.strokes);
  const plan = planTimelapse(weight, info?.strokes ?? 0, seconds);
  const empty = info === null || info.edits === 0;
  const blocked = format === "timelapse" && (!recording || empty || running);

  let timelapseNote: string;
  if (!recording) timelapseNote = "Recording is off for this painting.";
  else if (empty) timelapseNote = "Paint a little first. Your strokes are recorded as you work.";
  else {
    timelapseNote = `Plays for about ${Math.round(plan.seconds)} seconds. Takes ${roughTime(plan.exportSeconds)}, and you can keep painting.`;
  }

  const run = () => {
    if (format === "png") void studio.exportPngAs(name, paper, scale);
    else if (format === "psd") void studio.exportPsdAs(name);
    else if (format === "blossom") void studio.exportProjectAs(name, withHistory);
    else void studio.exportTimelapse(seconds);
  };

  return (
    <Dialog title="Export" onClose={() => studio.closeDialog()}>
      <div className="export-sheet">
        <div
          className={
            format === "png" && paper === null ? "export-preview checker" : "export-preview"
          }
        >
          {preview !== null && <img src={preview} alt="" draggable={false} />}
        </div>
        <div className="sheet-choices">
          <label className="field">
            Name
            <input value={name} maxLength={80} onChange={(event) => setName(event.target.value)} />
          </label>
          <div className="field">
            Kind
            <div className="bar-segments sheet-segments" role="group" aria-label="Kind">
              {EXPORT_FORMATS.map(({ id, label }) => (
                <button
                  key={id}
                  type="button"
                  aria-pressed={format === id}
                  onClick={() => setFormat(id)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          {format === "png" && (
            <>
              <div className="field">
                Paper
                <BackgroundPicker value={paper} onChange={setPaper} />
              </div>
              <div className="field">
                Size
                <div className="bar-segments sheet-segments" role="group" aria-label="Scale">
                  {EXPORT_SCALES.map(({ value, label }) => (
                    <button
                      key={value}
                      type="button"
                      aria-pressed={scale === value}
                      disabled={Math.max(width, height) * value > 16384}
                      onClick={() => setScale(value)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <small className="hint sheet-size">
                  {Math.round(width * scale)} × {Math.round(height * scale)} pixels
                </small>
              </div>
            </>
          )}
          {format === "psd" && (
            <p className="hint">Keeps your layers, for opening in Photoshop or similar apps.</p>
          )}
          {format === "blossom" && (
            <>
              <p className="hint">
                The whole painting, to back up or to share with another artist.
              </p>
              <Switch
                label="Include how it was made"
                checked={withHistory}
                onChange={setWithHistory}
              />
              <p className="hint">
                That is every stroke, prompt, file name, and time. Layer names are kept either way.
              </p>
            </>
          )}
          {format === "timelapse" && (
            <>
              <div className="field">
                Length
                <div className="bar-segments timelapse-lengths" role="group" aria-label="Length">
                  {TIMELAPSE_LENGTHS.map(({ seconds: length, label }) => (
                    <button
                      key={label}
                      type="button"
                      aria-pressed={seconds === length}
                      onClick={() => setSeconds(length)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
              <p className="hint timelapse-status">{timelapseNote}</p>
            </>
          )}
        </div>
      </div>
      <div className="dialog-actions">
        <span />
        <button type="button" onClick={() => studio.closeDialog()}>
          Cancel
        </button>
        <button type="button" className="primary" data-autofocus disabled={blocked} onClick={run}>
          Export
        </button>
      </div>
    </Dialog>
  );
}

/** The video plays first, so nothing has to be downloaded just to find out how it came out. */
export function TimelapseReadyDialog({ studio }: { readonly studio: Studio }): JSX.Element | null {
  const result = studio.store.use((state) => state.timelapseResult);
  if (result === null) return null;
  return (
    <Dialog title="Your timelapse" onClose={() => studio.closeDialog()}>
      <video
        className="timelapse-video"
        src={result.url}
        controls
        autoPlay
        loop
        muted
        playsInline
      />
      <div className="dialog-actions">
        <span />
        <button type="button" onClick={() => studio.closeDialog()}>
          Close
        </button>
        <a className="primary-link" href={result.url} download={result.name} data-autofocus>
          Download
        </a>
      </div>
    </Dialog>
  );
}

const SHORTCUTS: readonly (readonly [string, string])[] = [
  ["Brush, eraser, smudge", "B, E, S"],
  ["Paint bucket", "F"],
  ["Select, wand, transform, crop", "L, W, T, C"],
  ["Eyedropper", "I, or hold Alt"],
  ["Hand", "H, or hold Space"],
  ["Brush size", "[ and ]"],
  ["Swap colors, reset colors", "X, D"],
  ["Undo, redo", "Ctrl Z, Ctrl Y"],
  ["Straight line from the last stroke", "Hold Shift and press"],
  ["Select all, deselect, invert", "Ctrl A, Ctrl D, Ctrl I"],
  ["Copy, cut, paste", "Ctrl C, Ctrl X, Ctrl V"],
  ["Zoom", "Ctrl + and Ctrl −, or the wheel"],
  ["Fit to screen, reset rotation", "0, R"],
  ["Mirror view, check values", "Shift M, Shift V"],
  ["Export", "Ctrl Shift S"],
  ["Mark up, ask for a suggestion", "M, Ctrl G"],
];

export function ShortcutsDialog({ studio }: { readonly studio: Studio }): JSX.Element {
  return (
    <Dialog title="Keyboard shortcuts" onClose={() => studio.closeDialog()}>
      <dl className="shortcut-list">
        {SHORTCUTS.map(([action, shortcut]) => (
          <div key={action}>
            <dt>{action}</dt>
            <dd>{keys(shortcut)}</dd>
          </div>
        ))}
      </dl>
      <div className="dialog-actions">
        <span />
        <button type="button" data-autofocus onClick={() => studio.closeDialog()}>
          Close
        </button>
      </div>
    </Dialog>
  );
}

export function AboutDialog({ studio }: { readonly studio: Studio }): JSX.Element {
  return (
    <Dialog title="About Blossom" onClose={() => studio.closeDialog()}>
      <p>
        A painting app for your browser. It&rsquo;s free, needs no account, and your paintings are
        kept in this browser. AI help is optional. It uses your own OpenRouter key, and only then is
        an image of your painting sent to a model.
      </p>
      <p className="hint">
        Made by Tyranny. Free and open source under the MIT license.{" "}
        <a href="https://github.com/tyrannyme/blossom" target="_blank" rel="noreferrer">
          Source code
        </a>{" "}
        and{" "}
        <a href="/licenses.txt" target="_blank" rel="noreferrer">
          the licenses of what it&rsquo;s built with
        </a>
        .
      </p>
      <div className="dialog-actions">
        <span />
        <button type="button" data-autofocus onClick={() => studio.closeDialog()}>
          Close
        </button>
      </div>
    </Dialog>
  );
}

/** Deleting cannot be undone, so it asks first and says what will be gone. */
export function StopRecordingDialog({ studio }: { readonly studio: Studio }): JSX.Element {
  return (
    <Dialog title="Delete this recording?" onClose={() => studio.closeDialog()}>
      <p className="hint">
        The painting stays. Every recorded stroke and prompt goes, so you won&rsquo;t be able to
        make a timelapse of what you&rsquo;ve painted so far. To hold off for a while, pause
        recording instead.
      </p>
      <div className="dialog-actions">
        <span />
        <button type="button" data-autofocus onClick={() => studio.closeDialog()}>
          Keep recording
        </button>
        <button
          type="button"
          className="danger-action"
          onClick={() => {
            studio.closeDialog();
            void studio.setHistoryEnabled(false);
          }}
        >
          Delete recording
        </button>
      </div>
    </Dialog>
  );
}

/** Only shown when the browser could not store the painting, so this is the only copy. */
export function UnsavedDialog({
  studio,
  rescued,
}: {
  readonly studio: Studio;
  /** A file of it has just been downloaded. */
  readonly rescued: boolean;
}): JSX.Element {
  return (
    <Dialog
      title={rescued ? "Leave this painting?" : "This painting isn\u2019t saved"}
      onClose={() => studio.closeDialog()}
    >
      <p className="hint">
        {rescued
          ? "Check that the file finished downloading. The browser has no copy of its own."
          : "Your browser could not store it, so leaving now would lose it. Save it as a file first."}
      </p>
      <div className="dialog-actions">
        <button
          type="button"
          className={rescued ? undefined : "danger-action"}
          onClick={() => void studio.leaveUnsaved()}
        >
          {rescued ? "Leave" : "Leave anyway"}
        </button>
        <span />
        <button
          type="button"
          data-autofocus={rescued || undefined}
          onClick={() => studio.closeDialog()}
        >
          Stay
        </button>
        {!rescued && (
          <button
            type="button"
            className="primary"
            data-autofocus
            onClick={() => void studio.rescueUnsaved()}
          >
            Save a file
          </button>
        )}
      </div>
    </Dialog>
  );
}

/** Floats over the canvas, so a video being made neither blocks nor moves anything. */
export function TimelapseProgress({ studio }: { readonly studio: Studio }): JSX.Element | null {
  const progress = studio.store.use((state) => state.timelapseProgress);
  if (progress === null) return null;
  return (
    <div className="export-chip" role="status">
      <span>Making timelapse {Math.round(progress * 100)}%</span>
      <button type="button" onClick={() => studio.cancelTimelapse()}>
        Cancel
      </button>
    </div>
  );
}
