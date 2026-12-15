import { useEffect, useState, type JSX } from "react";

import type { Studio } from "../app/studio";
import { isNeutral, NEUTRAL_HSL, NEUTRAL_LEVELS, type Adjustment } from "../engine/adjust";
import { Dialog, Select, Switch } from "./popups";

type Props = { readonly studio: Studio };

const track = (value: number, min: number, max: number) => ({
  background: `linear-gradient(to right, var(--accent) ${((value - min) / (max - min)) * 100}%, var(--track) 0)`,
});

function SliderRow({
  label,
  min,
  max,
  step = 1,
  value,
  shown,
  onChange,
}: {
  readonly label: string;
  readonly min: number;
  readonly max: number;
  readonly step?: number;
  readonly value: number;
  readonly shown: string;
  readonly onChange: (value: number) => void;
}): JSX.Element {
  return (
    <label className="adjust-row">
      <span>{label}</span>
      <input
        className="instrument-range"
        type="range"
        aria-label={label}
        min={min}
        max={max}
        step={step}
        value={value}
        style={track(value, min, max)}
        onChange={(event) => onChange(event.target.valueAsNumber)}
      />
      <output>{shown}</output>
    </label>
  );
}

const TITLES = { hsl: "Hue and saturation", levels: "Levels", blur: "Blur" } as const;
const signed = (value: number) => (value > 0 ? `+${value}` : `${value}`);

/** A gamma slider feels even in both directions when it moves in powers of two. */
const gammaFromSlider = (position: number) => Math.round(2 ** (position / 50) * 100) / 100;
const sliderFromGamma = (gamma: number) => Math.round(50 * Math.log2(gamma));

/** Shows its change on the painting as it is dragged, and only Apply makes it real. */
export function AdjustDialog({
  studio,
  kind,
}: Props & { readonly kind: "hsl" | "levels" | "blur" }): JSX.Element {
  const selected = studio.store.use((state) => state.hasSelection);
  const layerName = studio.store.use(
    (state) => state.layers.find(({ id }) => id === state.activeLayerId)?.name ?? "",
  );
  const [hsl, setHsl] = useState<{ hue: number; saturation: number; lightness: number }>(
    NEUTRAL_HSL,
  );
  const [levels, setLevels] = useState<{
    black: number;
    gamma: number;
    white: number;
    outputBlack: number;
    outputWhite: number;
  }>(NEUTRAL_LEVELS);
  const [radius, setRadius] = useState(0);
  const [histogram, setHistogram] = useState<readonly number[] | null>(null);
  const adjustment: Adjustment =
    kind === "hsl"
      ? { kind, ...hsl }
      : kind === "levels"
        ? { kind, ...levels }
        : { kind: "blur", radius };
  const reset = () => {
    setHsl(NEUTRAL_HSL);
    setLevels(NEUTRAL_LEVELS);
    setRadius(0);
  };

  useEffect(() => () => studio.clearAdjustmentPreview(), [studio]);
  // Sent as one message, since the painting works out only the newest one.
  useEffect(() => {
    studio.previewAdjustment(adjustment);
  });
  useEffect(() => {
    if (kind !== "levels") return;
    void studio.adjustHistogram().then(setHistogram);
  }, [studio, kind]);

  const neutral = isNeutral(adjustment);
  const close = () => studio.closeDialog();
  const heading = selected
    ? `Changes ${layerName}, inside the selection.`
    : `Changes ${layerName}.`;

  let body: JSX.Element;
  if (kind === "hsl") {
    body = (
      <>
        <SliderRow
          label="Hue"
          min={-180}
          max={180}
          value={hsl.hue}
          shown={`${signed(hsl.hue)}°`}
          onChange={(hue) => setHsl({ ...hsl, hue })}
        />
        <SliderRow
          label="Saturation"
          min={-100}
          max={100}
          value={Math.round(hsl.saturation * 100)}
          shown={signed(Math.round(hsl.saturation * 100))}
          onChange={(value) => setHsl({ ...hsl, saturation: value / 100 })}
        />
        <SliderRow
          label="Lightness"
          min={-100}
          max={100}
          value={Math.round(hsl.lightness * 100)}
          shown={signed(Math.round(hsl.lightness * 100))}
          onChange={(value) => setHsl({ ...hsl, lightness: value / 100 })}
        />
      </>
    );
  } else if (kind === "levels") {
    body = (
      <>
        {histogram !== null && <HistogramChart bins={histogram} />}
        <SliderRow
          label="Shadows"
          min={0}
          max={253}
          value={levels.black}
          shown={String(levels.black)}
          onChange={(black) =>
            setLevels({ ...levels, black, white: Math.max(levels.white, black + 2) })
          }
        />
        <SliderRow
          label="Midtones"
          min={-150}
          max={150}
          value={sliderFromGamma(levels.gamma)}
          shown={levels.gamma.toFixed(2)}
          onChange={(value) => setLevels({ ...levels, gamma: gammaFromSlider(value) })}
        />
        <SliderRow
          label="Highlights"
          min={2}
          max={255}
          value={levels.white}
          shown={String(levels.white)}
          onChange={(white) =>
            setLevels({ ...levels, white, black: Math.min(levels.black, white - 2) })
          }
        />
        <SliderRow
          label="Darkest"
          min={0}
          max={255}
          value={levels.outputBlack}
          shown={String(levels.outputBlack)}
          onChange={(outputBlack) => setLevels({ ...levels, outputBlack })}
        />
        <SliderRow
          label="Lightest"
          min={0}
          max={255}
          value={levels.outputWhite}
          shown={String(levels.outputWhite)}
          onChange={(outputWhite) => setLevels({ ...levels, outputWhite })}
        />
      </>
    );
  } else {
    body = (
      <SliderRow
        label="Radius"
        min={0}
        max={100}
        step={0.5}
        value={radius}
        shown={`${radius} px`}
        onChange={setRadius}
      />
    );
  }

  return (
    <Dialog title={TITLES[kind]} clear onClose={close}>
      <p className="hint">{heading}</p>
      {body}
      <div className="dialog-actions">
        <button type="button" disabled={neutral} onClick={reset}>
          Reset
        </button>
        <button type="button" onClick={close}>
          Cancel
        </button>
        <button
          type="button"
          className="primary"
          data-autofocus
          disabled={neutral}
          onClick={() => studio.applyAdjustment(adjustment)}
        >
          Apply
        </button>
      </div>
    </Dialog>
  );
}

/** A plain picture of where the values fall, so the sliders are not guesswork. */
function HistogramChart({ bins }: { readonly bins: readonly number[] }): JSX.Element {
  const tallest = Math.max(1, ...bins.slice(1, 255));
  const path = `M0 64${bins
    .map((count, index) => `L${(index / 255) * 256} ${64 - Math.min(1, count / tallest) * 62}`)
    .join("")}L256 64Z`;
  return (
    <svg
      className="adjust-chart"
      viewBox="0 0 256 64"
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      <path d={path} />
    </svg>
  );
}

const ANCHORS = [
  [0, 0],
  [0.5, 0],
  [1, 0],
  [0, 0.5],
  [0.5, 0.5],
  [1, 0.5],
  [0, 1],
  [0.5, 1],
  [1, 1],
] as const;

function SizeInput({
  label,
  value,
  onChange,
}: {
  readonly label: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
}): JSX.Element {
  return (
    <label className="field">
      {label}
      <input
        inputMode="numeric"
        value={value}
        onChange={(event) => onChange(event.target.value.replace(/[^\d]/g, "").slice(0, 5))}
      />
    </label>
  );
}

/** Changes the size of the sheet, saying plainly what paint would be cut off. */
export function CanvasSizeDialog({ studio }: Props): JSX.Element {
  const currentWidth = studio.store.use((state) => state.width);
  const currentHeight = studio.store.use((state) => state.height);
  const [width, setWidth] = useState(String(currentWidth));
  const [height, setHeight] = useState(String(currentHeight));
  const [anchor, setAnchor] = useState<readonly [number, number]>([0.5, 0.5]);
  const [cut, setCut] = useState(0);
  const [problem, setProblem] = useState<string | null>(null);

  const newWidth = Number(width);
  const newHeight = Number(height);
  const usable =
    Number.isInteger(newWidth) && newWidth > 0 && Number.isInteger(newHeight) && newHeight > 0;
  const offsetX = usable ? Math.round((newWidth - currentWidth) * anchor[0]) : 0;
  const offsetY = usable ? Math.round((newHeight - currentHeight) * anchor[1]) : 0;
  const unchanged = newWidth === currentWidth && newHeight === currentHeight;

  useEffect(() => () => studio.setCanvasFrame(null), [studio]);
  useEffect(() => {
    if (!usable) {
      studio.setCanvasFrame(null);
      return;
    }
    const frame = { x: -offsetX, y: -offsetY, width: newWidth, height: newHeight };
    studio.setCanvasFrame(frame);
    let live = true;
    void studio.canvasCutOff(frame).then((count) => {
      if (live) setCut(count);
    });
    return () => {
      live = false;
    };
  }, [studio, usable, newWidth, newHeight, offsetX, offsetY]);

  const note =
    unchanged || !usable
      ? "Choose a new width and height. The anchor is where the painting stays put."
      : cut > 0
        ? `Paint on ${cut} ${cut === 1 ? "layer" : "layers"} falls outside and will be cut off. Undo brings it back.`
        : "No paint is cut off. New space is empty.";

  const apply = () => {
    const reason = studio.applyCanvasSize(newWidth, newHeight, offsetX, offsetY);
    if (reason !== null) setProblem(reason);
  };

  return (
    <Dialog title="Canvas size" clear onClose={() => studio.closeDialog()}>
      <div className="canvas-size-fields">
        <SizeInput label="Width" value={width} onChange={setWidth} />
        <SizeInput label="Height" value={height} onChange={setHeight} />
        <div className="field">
          Anchor
          <div className="anchor-grid" role="group" aria-label="Anchor">
            {ANCHORS.map(([x, y]) => (
              <button
                key={`${x}:${y}`}
                type="button"
                aria-label={`Keep the painting at ${x === 0 ? "left" : x === 1 ? "right" : "center"} ${y === 0 ? "top" : y === 1 ? "bottom" : "middle"}`}
                aria-pressed={anchor[0] === x && anchor[1] === y}
                onClick={() => setAnchor([x, y])}
              />
            ))}
          </div>
        </div>
      </div>
      <p className="hint" data-testid="canvas-note">
        {problem ?? note}
      </p>
      <div className="dialog-actions">
        <span />
        <button type="button" onClick={() => studio.closeDialog()}>
          Cancel
        </button>
        <button
          type="button"
          className="primary"
          data-autofocus
          disabled={!usable || unchanged}
          onClick={apply}
        >
          Resize canvas
        </button>
      </div>
    </Dialog>
  );
}

/** Resizes the image itself. Pixel art needs its edges kept, so that is a choice. */
export function CanvasScaleDialog({ studio }: Props): JSX.Element {
  const currentWidth = studio.store.use((state) => state.width);
  const currentHeight = studio.store.use((state) => state.height);
  const [width, setWidth] = useState(String(currentWidth));
  const [height, setHeight] = useState(String(currentHeight));
  const [locked, setLocked] = useState(true);
  const [smooth, setSmooth] = useState(true);
  const [problem, setProblem] = useState<string | null>(null);

  const newWidth = Number(width);
  const newHeight = Number(height);
  const usable =
    Number.isInteger(newWidth) && newWidth > 0 && Number.isInteger(newHeight) && newHeight > 0;
  const unchanged = newWidth === currentWidth && newHeight === currentHeight;

  const change = (next: string, setOwn: (value: string) => void, axis: "width" | "height") => {
    setOwn(next);
    if (!locked) return;
    const value = Number(next);
    if (!Number.isInteger(value) || value <= 0) return;
    if (axis === "width")
      setHeight(String(Math.max(1, Math.round((value * currentHeight) / currentWidth))));
    else setWidth(String(Math.max(1, Math.round((value * currentWidth) / currentHeight))));
  };

  const apply = () => {
    const reason = studio.applyScale(newWidth, newHeight, smooth);
    if (reason !== null) setProblem(reason);
  };

  return (
    <Dialog title="Scale painting" clear onClose={() => studio.closeDialog()}>
      <div className="canvas-size-fields">
        <SizeInput
          label="Width"
          value={width}
          onChange={(next) => change(next, setWidth, "width")}
        />
        <SizeInput
          label="Height"
          value={height}
          onChange={(next) => change(next, setHeight, "height")}
        />
      </div>
      <Switch label="Keep proportions" checked={locked} onChange={setLocked} />
      <div className="field">
        Edges
        <Select
          label="Edges"
          value={smooth ? "smooth" : "hard"}
          options={[
            { value: "smooth", label: "Smooth, for painting" },
            { value: "hard", label: "Hard, for pixel art" },
          ]}
          onChange={(value) => setSmooth(value === "smooth")}
        />
      </div>
      <p className="hint">
        {problem ??
          `Every layer is resampled to ${usable ? `${newWidth} × ${newHeight}` : "the new size"}. Undo brings the old size back.`}
      </p>
      <div className="dialog-actions">
        <span />
        <button type="button" onClick={() => studio.closeDialog()}>
          Cancel
        </button>
        <button
          type="button"
          className="primary"
          data-autofocus
          disabled={!usable || unchanged}
          onClick={apply}
        >
          Scale
        </button>
      </div>
    </Dialog>
  );
}
