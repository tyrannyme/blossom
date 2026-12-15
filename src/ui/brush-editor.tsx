import {
  useEffect,
  useRef,
  useState,
  type JSX,
  type PointerEvent as ReactPointerEvent,
} from "react";

import {
  drawStroke,
  fitStroke,
  pressureHistogram,
  PREVIEW_HEIGHT,
  PREVIEW_WIDTH,
  sampleStroke,
} from "../app/brush-preview";
import { hexToRgb } from "../app/color";
import type { Studio } from "../app/studio";
import {
  curveTable,
  curveValue,
  dabLimit,
  normalizeCurve,
  normalizeProfile,
  BRUSH_NAME_LENGTH,
  type BrushProfile,
  type PressureCurve,
  type TextureId,
  type TipFollow,
  type TipShape,
} from "../engine/brush-profile";
import type { Sample } from "../engine/brush";
import { penLean } from "../input/pointer";
import { Dialog, Select, Switch, type SelectOption } from "./popups";

const TIP_OPTIONS: readonly SelectOption<TipShape>[] = [
  { value: "round", label: "Round" },
  { value: "square", label: "Square" },
];
const FOLLOW_OPTIONS: readonly SelectOption<TipFollow>[] = [
  { value: "none", label: "Stays as set" },
  { value: "pen", label: "Follows a leaning pen" },
  { value: "stroke", label: "Follows the stroke" },
];
const TEXTURE_OPTIONS: readonly SelectOption<TextureId>[] = [
  { value: "none", label: "None" },
  { value: "fine", label: "Fine paper" },
  { value: "paper", label: "Paper" },
  { value: "rough", label: "Rough paper" },
  { value: "canvas", label: "Canvas" },
];
const CURVE_PRESETS: readonly { readonly label: string; readonly curve: PressureCurve | null }[] = [
  { label: "Even", curve: null },
  {
    label: "Gentle",
    curve: [
      [0, 0],
      [0.45, 0.68],
      [1, 1],
    ],
  },
  {
    label: "Firm",
    curve: [
      [0, 0],
      [0.55, 0.32],
      [1, 1],
    ],
  },
];

const percent = (value: number) => `${Math.round(value * 100)}%`;
const toDegrees = (radians: number) => (radians * 180) / Math.PI;
const toRadians = (degrees: number) => (degrees * Math.PI) / 180;

function Slider({
  label,
  value,
  min,
  max,
  step,
  display,
  onChange,
}: {
  readonly label: string;
  readonly value: number;
  readonly min: number;
  readonly max: number;
  readonly step: number;
  readonly display: string;
  readonly onChange: (value: number) => void;
}): JSX.Element {
  const fill = ((value - min) / (max - min)) * 100;
  return (
    <label className="brush-field">
      <span>{label}</span>
      <input
        className="instrument-range"
        style={{
          background: `linear-gradient(to right, var(--accent) ${fill}%, #e8eaf0 ${fill}%)`,
        }}
        type="range"
        aria-label={label}
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(event) => onChange(event.target.valueAsNumber)}
      />
      <span className="readout">{display}</span>
    </label>
  );
}

function usePreviewStroke(studio: Studio): {
  readonly samples: readonly Sample[] | null;
  readonly size: number | null;
} {
  const [loaded, setLoaded] = useState<{
    readonly samples: readonly Sample[] | null;
    readonly size: number | null;
  }>({ samples: null, size: null });
  useEffect(() => {
    let live = true;
    void studio.lastBrushStroke().then((stroke) => {
      if (live && stroke !== null) setLoaded(stroke);
    });
    return () => {
      live = false;
    };
  }, [studio]);
  return loaded;
}

/**
 * The artist's last real stroke, redrawn with the settings as they change. Drawing in it tries the
 * brush by hand. Runs on the main thread because a preview is small, and is never part of a painting.
 */
function StrokeTest({
  studio,
  profile,
  samples,
  size,
}: {
  readonly studio: Studio;
  readonly profile: BrushProfile;
  readonly samples: readonly Sample[] | null;
  readonly size: number | null;
}): JSX.Element {
  const color = studio.store.use((state) => state.color);
  const opacity = studio.store.use((state) => state.opacity[state.tool]);
  const canvas = useRef<HTMLCanvasElement>(null);
  const trial = useRef<Sample[] | null>(null);
  const [tried, setTried] = useState(false);
  const pending = useRef<number | null>(null);
  const painter = useRef<() => void>(() => {});

  painter.current = () => {
    const context = canvas.current?.getContext("2d");
    if (context === null || context === undefined) return;
    const stroke = trial.current ?? samples ?? sampleStroke();
    const fitted =
      trial.current === null
        ? fitStroke(stroke, size ?? 32)
        : {
            samples: stroke,
            size: Math.min(72, Math.max(5, studio.store.get().size)),
          };
    const pixels = drawStroke(fitted, profile, hexToRgb(color), opacity);
    context.putImageData(new ImageData(pixels, PREVIEW_WIDTH, PREVIEW_HEIGHT), 0, 0);
  };
  const redraw = useRef(() => {
    if (pending.current !== null) return;
    pending.current = requestAnimationFrame(() => {
      pending.current = null;
      painter.current();
    });
  }).current;

  useEffect(redraw, [redraw, profile, color, opacity, samples, size]);
  useEffect(
    () => () => {
      if (pending.current !== null) cancelAnimationFrame(pending.current);
    },
    [],
  );

  const sampleFrom = (event: ReactPointerEvent<HTMLCanvasElement>): Sample[] => {
    const bounds = event.currentTarget.getBoundingClientRect();
    const scaleX = PREVIEW_WIDTH / bounds.width;
    const scaleY = PREVIEW_HEIGHT / bounds.height;
    const coalesced = event.nativeEvent.getCoalescedEvents?.() ?? [];
    const events = coalesced.length > 0 ? coalesced : [event.nativeEvent];
    return events.map((item) => {
      const point = {
        x: (item.clientX - bounds.left) * scaleX,
        y: (item.clientY - bounds.top) * scaleY,
        pressure: item.pointerType === "pen" ? Math.max(0.02, item.pressure) : 1,
      };
      if (item.pointerType !== "pen") return point;
      return { ...point, ...penLean(item) };
    });
  };

  return (
    <div className="brush-test">
      <canvas
        ref={canvas}
        width={PREVIEW_WIDTH}
        height={PREVIEW_HEIGHT}
        aria-label="Brush preview"
        role="img"
        onPointerDown={(event) => {
          event.currentTarget.setPointerCapture(event.pointerId);
          trial.current = sampleFrom(event);
          setTried(true);
          redraw();
        }}
        onPointerMove={(event) => {
          if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
          trial.current?.push(...sampleFrom(event));
          redraw();
        }}
      />
      <p className="brush-test-note">
        {tried
          ? "Your stroke here. Draw again to try another."
          : samples === null
            ? "A sample stroke. Draw here to try this brush."
            : "Your last stroke, painted with these settings. Draw here to try another."}
      </p>
    </div>
  );
}

function CurveEditor({
  curve,
  histogram,
  onChange,
}: {
  readonly curve: PressureCurve | null;
  readonly histogram: readonly number[] | null;
  readonly onChange: (curve: PressureCurve | null) => void;
}): JSX.Element {
  const points: PressureCurve =
    curve ??
    ([
      [0, 0],
      [1, 1],
    ] as const);
  const [dragging, setDragging] = useState<number | null>(null);
  const [chosen, setChosen] = useState<number | null>(null);
  const svg = useRef<SVGSVGElement>(null);
  const table = curveTable(points);
  const steps = Array.from({ length: 41 }, (_, index) => index / 40);
  const path = steps
    .map((x, index) => `${index === 0 ? "M" : "L"} ${x * 100} ${100 - curveValue(table, x) * 100}`)
    .join(" ");

  const place = (next: PressureCurve) => {
    onChange(normalizeCurve(next));
  };
  const fromPointer = (clientX: number, clientY: number): [number, number] => {
    const bounds = (svg.current as SVGSVGElement).getBoundingClientRect();
    return [
      Math.max(0, Math.min(1, (clientX - bounds.left) / bounds.width)),
      Math.max(0, Math.min(1, 1 - (clientY - bounds.top) / bounds.height)),
    ];
  };
  const movePoint = (index: number, x: number, y: number) => {
    const before = points[index - 1];
    const after = points[index + 1];
    const clampedX =
      before === undefined
        ? 0
        : after === undefined
          ? 1
          : Math.max(before[0] + 0.03, Math.min(after[0] - 0.03, x));
    place(points.map((point, at) => (at === index ? ([clampedX, y] as const) : point)));
  };
  const removePoint = (index: number) => {
    if (index === 0 || index === points.length - 1) return;
    place(points.filter((_, at) => at !== index));
    setChosen(null);
  };

  return (
    <div className="curve-editor">
      <svg
        ref={svg}
        viewBox="0 0 100 100"
        role="group"
        aria-label="Pressure curve"
        onPointerDown={(event) => {
          event.currentTarget.setPointerCapture(event.pointerId);
          const [x, y] = fromPointer(event.clientX, event.clientY);
          let nearest = -1;
          let closest = 0.09;
          points.forEach(([px, py], index) => {
            const distance = Math.hypot(px - x, py - y);
            if (distance < closest) {
              closest = distance;
              nearest = index;
            }
          });
          if (nearest >= 0) {
            setChosen(nearest);
            setDragging(nearest);
            return;
          }
          if (points.length >= 8) return;
          const after = points.findIndex(([px]) => px > x);
          if (after <= 0) return;
          const next = [...points.slice(0, after), [x, y] as const, ...points.slice(after)];
          place(next);
          setChosen(after);
          setDragging(after);
        }}
        onPointerMove={(event) => {
          if (dragging === null) return;
          const [x, y] = fromPointer(event.clientX, event.clientY);
          movePoint(dragging, x, y);
        }}
        onPointerUp={() => setDragging(null)}
        onPointerCancel={() => setDragging(null)}
      >
        {histogram?.map((height, index) => (
          <rect
            // Bins never move.
            // oxlint-disable-next-line react/no-array-index-key
            key={index}
            className="curve-hand"
            x={(index / histogram.length) * 100}
            y={100 - height * 100}
            width={100 / histogram.length}
            height={height * 100}
          />
        ))}
        <path
          className="curve-grid"
          d="M 25 0 V 100 M 50 0 V 100 M 75 0 V 100 M 0 25 H 100 M 0 50 H 100 M 0 75 H 100"
        />
        <path className="curve-line" d={path} />
        {points.map(([x, y], index) => (
          <circle
            // A point's place in the curve is what it is.
            // oxlint-disable-next-line react/no-array-index-key
            key={index}
            className="curve-point"
            data-chosen={chosen === index}
            cx={x * 100}
            cy={100 - y * 100}
            r={3.6}
            tabIndex={0}
            role="slider"
            aria-label={`Pressure point ${index + 1}`}
            aria-valuemin={0}
            aria-valuemax={1}
            aria-valuenow={y}
            onFocus={() => setChosen(index)}
            onKeyDown={(event) => {
              const nudge = { ArrowUp: 0.02, ArrowDown: -0.02 }[event.key];
              if (nudge !== undefined) {
                event.preventDefault();
                movePoint(index, x, Math.min(1, Math.max(0, y + nudge)));
              } else if (event.key === "Delete" || event.key === "Backspace") {
                removePoint(index);
              }
            }}
          />
        ))}
      </svg>
      <div className="curve-actions">
        <button
          type="button"
          disabled={chosen === null || chosen === 0 || chosen === points.length - 1}
          onClick={() => {
            if (chosen !== null) removePoint(chosen);
          }}
        >
          Remove point
        </button>
        {CURVE_PRESETS.map(({ label, curve: preset }) => (
          <button
            key={label}
            type="button"
            onClick={() => {
              setChosen(null);
              onChange(preset);
            }}
          >
            {label}
          </button>
        ))}
      </div>
      <p className="brush-test-note">
        Left is a light touch, right is a full press. The higher the line, the more paint comes out.
        {histogram !== null && " The shaded bars are where your last stroke actually went."}
      </p>
    </div>
  );
}

/** Saved when done with, since a name cannot be tidied while a space is still being typed. */
function BrushName({
  name,
  onCommit,
}: {
  readonly name: string;
  readonly onCommit: (name: string) => void;
}): JSX.Element {
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    if (draft !== null && draft !== name) onCommit(draft);
    setDraft(null);
  };
  return (
    <input
      type="text"
      aria-label="Brush name"
      value={draft ?? name}
      maxLength={BRUSH_NAME_LENGTH}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === "Enter") event.currentTarget.blur();
      }}
    />
  );
}

function DeleteBrush({ onDelete }: { readonly onDelete: () => void }): JSX.Element {
  const [asking, setAsking] = useState(false);
  useEffect(() => {
    if (!asking) return undefined;
    const timer = setTimeout(() => setAsking(false), 3000);
    return () => clearTimeout(timer);
  }, [asking]);
  return (
    <button
      type="button"
      className="brush-editor-danger"
      onClick={() => (asking ? onDelete() : setAsking(true))}
    >
      {asking ? "Delete for good?" : "Delete"}
    </button>
  );
}

export function BrushEditor({ studio }: { readonly studio: Studio }): JSX.Element | null {
  const id = studio.store.use((state) => state.brushEditor);
  // Subscribing to the collection is what shows changes made from here.
  studio.store.use((state) => state.customBrushes);
  const { samples, size } = usePreviewStroke(studio);
  if (id === null) return null;
  const brush = studio.brushById(id);
  const { profile } = brush;
  const close = () => studio.closeBrushEditor();
  const change = (patch: Partial<BrushProfile>) =>
    studio.changeEditedBrush(normalizeProfile({ ...profile, ...patch }));
  const flowRatio = profile.flow[1] > 0 ? profile.flow[0] / profile.flow[1] : 1;
  const histogram = samples === null ? null : pressureHistogram(samples);

  return (
    <Dialog title="Brush" onClose={close}>
      <div className="brush-editor">
        <div className="brush-editor-preview">
          <StrokeTest studio={studio} profile={profile} samples={samples} size={size} />
          <div className="brush-name">
            {brush.builtIn ? (
              <>
                <strong>{brush.name}</strong>
                <span>Changing anything saves your own copy. {brush.name} stays as it is.</span>
              </>
            ) : (
              <label>
                <span>Name</span>
                <BrushName
                  key={brush.id}
                  name={brush.name}
                  onCommit={(name) => studio.renameBrush(brush.id, name)}
                />
              </label>
            )}
          </div>
          <section aria-label="Pressure">
            <h3>Pressure</h3>
            <CurveEditor
              curve={profile.curve}
              histogram={histogram}
              onChange={(curve) => change({ curve })}
            />
            <Slider
              label="Size at a light touch"
              value={profile.minimumSize}
              min={0}
              max={1}
              step={0.01}
              display={percent(profile.minimumSize)}
              onChange={(minimumSize) => change({ minimumSize })}
            />
            <Slider
              label="Opacity at a light touch"
              value={flowRatio}
              min={0}
              max={1}
              step={0.01}
              display={percent(flowRatio)}
              onChange={(ratio) => change({ flow: [ratio * profile.flow[1], profile.flow[1]] })}
            />
          </section>
        </div>
        <div className="brush-editor-settings">
          <section aria-label="Tip">
            <h3>Tip</h3>
            <div className="brush-field">
              <span>Shape</span>
              <Select
                label="Tip shape"
                value={profile.tip}
                options={TIP_OPTIONS}
                onChange={(tip) => change({ tip })}
              />
            </div>
            <Slider
              label="Roundness"
              value={profile.roundness}
              min={0.05}
              max={1}
              step={0.01}
              display={percent(profile.roundness)}
              onChange={(roundness) => change({ roundness })}
            />
            <Slider
              label="Angle"
              value={toDegrees(profile.angle)}
              min={-90}
              max={90}
              step={1}
              display={`${Math.round(toDegrees(profile.angle))}°`}
              onChange={(degrees) => change({ angle: toRadians(degrees) })}
            />
            <Slider
              label="Hardness"
              value={profile.hardness}
              min={0}
              max={1}
              step={0.01}
              display={percent(profile.hardness)}
              onChange={(hardness) => change({ hardness })}
            />
            <div className="brush-field">
              <span>Tip direction</span>
              <Select
                label="Tip direction"
                value={profile.follow}
                options={FOLLOW_OPTIONS}
                onChange={(follow) => change({ follow })}
              />
            </div>
          </section>
          <section aria-label="Paint">
            <h3>Paint</h3>
            <Slider
              label="Spacing"
              value={profile.spacing}
              min={0.02}
              max={1.5}
              step={0.01}
              display={percent(profile.spacing)}
              onChange={(spacing) => change({ spacing })}
            />
            <Slider
              label="Flow"
              value={profile.flow[1]}
              min={0.02}
              max={1}
              step={0.01}
              display={percent(profile.flow[1])}
              onChange={(flow) => change({ flow: [flowRatio * flow, flow] })}
            />
            <div className="brush-field">
              <span>Build-up</span>
              <Switch
                label="Paint builds up where a stroke crosses itself"
                checked={profile.accumulate}
                onChange={(accumulate) => change({ accumulate })}
              />
            </div>
            <Slider
              label="Wet edge"
              value={profile.wetEdge}
              min={0}
              max={1}
              step={0.01}
              display={percent(profile.wetEdge)}
              onChange={(wetEdge) => change({ wetEdge })}
            />
          </section>
          <section aria-label="Tilt">
            <h3>Pen tilt</h3>
            <Slider
              label="Widens by"
              value={profile.tiltWidth}
              min={0}
              max={4}
              step={0.05}
              display={`${Math.round(profile.tiltWidth * 100)}%`}
              onChange={(tiltWidth) => change({ tiltWidth })}
            />
            <Slider
              label="Lightens by"
              value={profile.tiltFlow}
              min={0}
              max={1}
              step={0.01}
              display={percent(profile.tiltFlow)}
              onChange={(tiltFlow) => change({ tiltFlow })}
            />
            <Slider
              label="Flattens by"
              value={profile.tiltFlatten}
              min={0}
              max={1}
              step={0.01}
              display={percent(profile.tiltFlatten)}
              onChange={(tiltFlatten) => change({ tiltFlatten })}
            />
          </section>
          <section aria-label="Scatter">
            <h3>Scatter</h3>
            <Slider
              label="Scatter"
              value={profile.scatter}
              min={0}
              max={4}
              step={0.02}
              display={percent(profile.scatter)}
              onChange={(scatter) => change({ scatter })}
            />
            <Slider
              label="Marks per step"
              value={profile.dabs}
              min={1}
              max={dabLimit(profile.dabScale)}
              step={1}
              display={String(profile.dabs)}
              onChange={(dabs) => change({ dabs })}
            />
            <Slider
              label="Mark size"
              value={profile.dabScale}
              min={0.02}
              max={1}
              step={0.01}
              display={percent(profile.dabScale)}
              onChange={(dabScale) => change({ dabScale })}
            />
            <Slider
              label="Size jitter"
              value={profile.sizeJitter}
              min={0}
              max={1}
              step={0.01}
              display={percent(profile.sizeJitter)}
              onChange={(sizeJitter) => change({ sizeJitter })}
            />
            <Slider
              label="Strength jitter"
              value={profile.flowJitter}
              min={0}
              max={1}
              step={0.01}
              display={percent(profile.flowJitter)}
              onChange={(flowJitter) => change({ flowJitter })}
            />
          </section>
          <section aria-label="Texture">
            <h3>Texture</h3>
            <div className="brush-field">
              <span>Texture</span>
              <Select
                label="Texture"
                value={profile.texture}
                options={TEXTURE_OPTIONS}
                onChange={(texture) => change({ texture })}
              />
            </div>
            <Slider
              label="Strength"
              value={profile.textureStrength}
              min={0}
              max={1}
              step={0.01}
              display={percent(profile.textureStrength)}
              onChange={(textureStrength) => change({ textureStrength })}
            />
            <Slider
              label="Streaks"
              value={profile.bristle}
              min={0}
              max={1}
              step={0.01}
              display={percent(profile.bristle)}
              onChange={(bristle) => change({ bristle })}
            />
            <Slider
              label="A firm press fills in"
              value={profile.pressFill}
              min={0}
              max={1}
              step={0.01}
              display={percent(profile.pressFill)}
              onChange={(pressFill) => change({ pressFill })}
            />
          </section>
        </div>
      </div>
      <footer className="brush-editor-footer">
        {brush.builtIn ? (
          <span className="brush-editor-danger-slot" aria-hidden="true" />
        ) : (
          <DeleteBrush onDelete={() => studio.deleteBrush(brush.id)} />
        )}
        <span className="brush-editor-spacer" />
        <button
          type="button"
          disabled={!studio.brushEdited}
          onClick={() => studio.revertEditedBrush()}
        >
          Put back
        </button>
        <button type="button" className="primary" onClick={close}>
          Done
        </button>
      </footer>
    </Dialog>
  );
}
