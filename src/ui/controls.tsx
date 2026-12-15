import { useEffect, useRef, useSyncExternalStore, type JSX, type ReactNode } from "react";

import type { Studio } from "../app/studio";
import { Stroke, coverageAt, type BrushProfile, type Tool } from "../engine/brush";
import { TILE_SIZE, tileKey } from "../engine/tiles";

const HOLD_DELAY_MS = 380;
const HOLD_INTERVAL_MS = 70;
/** Dragging this far sideways off a slider switches to fine control, as on Procreate's sidebar. */
const FINE_OFFSET_PX = 28;

export function BrandMark({ onClick }: { readonly onClick: () => void }): JSX.Element {
  return (
    <button
      type="button"
      className="brand"
      aria-label="Sketchbook"
      data-tip="Sketchbook"
      onClick={onClick}
    >
      <svg viewBox="0 0 32 32" aria-hidden="true">
        <g fill="#9b7edc">
          <ellipse cx="16" cy="8.2" rx="4.2" ry="6.2" />
          <ellipse cx="16" cy="8.2" rx="4.2" ry="6.2" transform="rotate(72 16 16)" />
          <ellipse cx="16" cy="8.2" rx="4.2" ry="6.2" transform="rotate(144 16 16)" />
          <ellipse cx="16" cy="8.2" rx="4.2" ry="6.2" transform="rotate(216 16 16)" />
          <ellipse cx="16" cy="8.2" rx="4.2" ry="6.2" transform="rotate(288 16 16)" />
        </g>
        <circle cx="16" cy="16" r="3.1" fill="#f4e4a4" />
        <circle cx="16" cy="16" r="1.5" fill="#e8c45c" />
      </svg>
      <span>Blossom</span>
    </button>
  );
}

/** Panning changes no readout. Zooming only needs to render the percentage that changed. */
export function ZoomReadout({ studio }: { readonly studio: Studio }): JSX.Element {
  const percent = useSyncExternalStore(
    (listener) => studio.subscribeView(listener),
    () => Math.round(studio.view.zoom * 100),
  );
  return (
    <button
      type="button"
      className="readout zoom"
      aria-label="Actual size"
      data-tip="Actual size"
      onClick={() => studio.actualSize()}
    >
      {percent}%
    </button>
  );
}

export function IconButton({
  label,
  tip,
  active,
  disabled,
  tile,
  repeat,
  className,
  children,
  onClick,
  onMenu,
}: {
  readonly label: string;
  /** Longer help shown on hover, for when the name alone does not say enough. */
  readonly tip?: string;
  /** What a right-click does, if this button has anything more to offer. */
  readonly onMenu?: () => void;
  readonly active?: boolean;
  readonly disabled?: boolean;
  /** A rounded square for tools, rather than the round default. */
  readonly tile?: boolean;
  /** Holding the button repeats its action. */
  readonly repeat?: boolean;
  readonly className?: string;
  readonly children: ReactNode;
  readonly onClick: () => void;
}): JSX.Element {
  const delay = useRef<ReturnType<typeof setTimeout> | null>(null);
  const interval = useRef<ReturnType<typeof setInterval> | null>(null);
  const repeated = useRef(false);

  const stop = () => {
    if (delay.current !== null) clearTimeout(delay.current);
    if (interval.current !== null) clearInterval(interval.current);
    delay.current = null;
    interval.current = null;
  };
  const start = () => {
    repeated.current = false;
    if (repeat !== true || disabled === true) return;
    delay.current = setTimeout(() => {
      delay.current = null;
      repeated.current = true;
      onClick();
      interval.current = setInterval(onClick, HOLD_INTERVAL_MS);
    }, HOLD_DELAY_MS);
  };

  return (
    <button
      type="button"
      aria-label={label}
      data-tip={tip ?? label}
      aria-pressed={active}
      disabled={disabled}
      className={`icon-button ${tile === true ? "tile" : ""} ${className ?? ""}`}
      onClick={() => {
        if (repeated.current) repeated.current = false;
        else onClick();
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        onMenu?.();
      }}
      onPointerDown={start}
      onPointerUp={stop}
      onPointerLeave={stop}
      onPointerCancel={stop}
    >
      {children}
    </button>
  );
}

export function StepperRange({
  label,
  value,
  display,
  min,
  max,
  step,
  onPress,
  onStep,
  onChange,
}: {
  readonly label: string;
  readonly value: number;
  readonly display: string;
  readonly min: number;
  readonly max: number;
  readonly step: number;
  readonly onPress?: () => void;
  /** For a scale where one `step` might not change the value at all. */
  readonly onStep?: (direction: 1 | -1) => void;
  readonly onChange: (value: number) => void;
}): JSX.Element {
  const fill = ((value - min) / (max - min)) * 100;
  const nudge = (direction: 1 | -1) => {
    onPress?.();
    if (onStep === undefined) {
      onChange(Math.min(max, Math.max(min, Number((value + direction * step).toFixed(3)))));
    } else onStep(direction);
  };
  return (
    <div className="stepper">
      <div className="stepper-label">
        <span>{label}</span>
        <span className="readout">{display}</span>
      </div>
      <div className="stepper-row">
        <button type="button" aria-label={`Decrease ${label}`} onClick={() => nudge(-1)}>
          −
        </button>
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
          onPointerDown={onPress}
          onKeyDown={onPress}
          onChange={(event) => onChange(event.target.valueAsNumber)}
        />
        <button type="button" aria-label={`Increase ${label}`} onClick={() => nudge(1)}>
          +
        </button>
      </div>
    </div>
  );
}

/** Always within reach of the free hand. Tap to jump, or drag off to the side for finer steps. */
export function EdgeSlider({
  label,
  value,
  min,
  max,
  display,
  onStep,
  onChange,
}: {
  readonly label: string;
  readonly value: number;
  readonly min: number;
  readonly max: number;
  readonly display: string;
  /** For a scale where one arrow key's worth of travel might not change the value at all. */
  readonly onStep?: (direction: 1 | -1) => void;
  readonly onChange: (value: number) => void;
}): JSX.Element {
  const lastY = useRef(0);
  const current = useRef(value);
  current.current = value;
  const ratio = (value - min) / (max - min);
  const clamp = (next: number) => Math.min(max, Math.max(min, next));

  const fromPointer = (element: HTMLElement, clientY: number) => {
    const bounds = element.getBoundingClientRect();
    const position = 1 - (clientY - bounds.top - 10) / Math.max(1, bounds.height - 20);
    return clamp(min + position * (max - min));
  };

  return (
    <div className="edge-slider">
      <p>{label}</p>
      <div
        className="edge-track"
        onPointerDown={(event) => {
          event.currentTarget.setPointerCapture(event.pointerId);
          lastY.current = event.clientY;
          onChange(fromPointer(event.currentTarget, event.clientY));
        }}
        onPointerMove={(event) => {
          const element = event.currentTarget;
          if (!element.hasPointerCapture(event.pointerId)) return;
          const bounds = element.getBoundingClientRect();
          const offset = Math.abs(event.clientX - (bounds.left + bounds.width / 2));
          if (offset < FINE_OFFSET_PX) {
            onChange(fromPointer(element, event.clientY));
          } else {
            const fine = 1 / (1 + offset / 80);
            const travel = ((lastY.current - event.clientY) / bounds.height) * (max - min);
            onChange(clamp(current.current + travel * fine));
          }
          lastY.current = event.clientY;
        }}
      >
        <span className="edge-rail" />
        <span className="edge-fill" style={{ height: `calc(${ratio} * (100% - 8px))` }} />
        <span className="edge-thumb" style={{ bottom: `calc(${ratio} * (100% - 28px) + 4px)` }} />
        <input
          className="edge-range"
          type="range"
          aria-label={label}
          aria-valuetext={display}
          min={min}
          max={max}
          step="any"
          value={value}
          onKeyDown={(event) => {
            if (onStep === undefined) return;
            const direction = { ArrowUp: 1, ArrowRight: 1, ArrowDown: -1, ArrowLeft: -1 }[
              event.key
            ] as 1 | -1 | undefined;
            if (direction === undefined) return;
            event.preventDefault();
            onStep(direction);
          }}
          onChange={(event) => onChange(event.target.valueAsNumber)}
        />
      </div>
      <p className="readout">{display}</p>
    </div>
  );
}

const SWATCH_WIDTH = 150;
const SWATCH_HEIGHT = 48;

/** A real stroke from the real brush engine, so a swatch can never misdescribe its brush. */
export function BrushSwatch({ profile }: { readonly profile: BrushProfile }): JSX.Element {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const context = canvas.current?.getContext("2d");
    if (context === null || context === undefined) return;
    const stroke = new Stroke(
      { tool: "paint", brush: "swatch", color: [0, 0, 0], size: 22, opacity: 1, profile },
      SWATCH_WIDTH,
      SWATCH_HEIGHT,
    );
    const samples = [];
    for (let step = 0; step <= 24; step += 1) {
      const t = step / 24;
      samples.push({
        x: 12 + t * (SWATCH_WIDTH - 24),
        y: SWATCH_HEIGHT / 2 + Math.sin(t * Math.PI * 2) * 9,
        pressure: 0.25 + Math.sin(t * Math.PI) * 0.75,
      });
    }
    stroke.add(samples);
    stroke.finish();
    const mask = stroke.mask.get(tileKey(0, 0));
    const image = context.createImageData(SWATCH_WIDTH, SWATCH_HEIGHT);
    if (mask !== undefined) {
      for (let y = 0; y < SWATCH_HEIGHT; y += 1) {
        for (let x = 0; x < SWATCH_WIDTH; x += 1) {
          const at = (y * SWATCH_WIDTH + x) * 4;
          image.data[at] = 51;
          image.data[at + 1] = 65;
          image.data[at + 2] = 85;
          image.data[at + 3] =
            (coverageAt(stroke, mask[y * TILE_SIZE + x] as number) / 65535) * 255;
        }
      }
    }
    context.putImageData(image, 0, 0);
  }, [profile]);
  return <canvas ref={canvas} width={SWATCH_WIDTH} height={SWATCH_HEIGHT} aria-hidden="true" />;
}

export function StrokePreview({
  color,
  size,
  opacity,
  tool,
}: {
  readonly color: string;
  readonly size: number;
  readonly opacity: number;
  readonly tool: Tool;
}): JSX.Element {
  return (
    <svg className="stroke-preview" viewBox="0 0 120 36" aria-hidden="true">
      <path
        d="M6 22 C 22 8, 38 30, 54 16 S 86 6, 114 20"
        fill="none"
        stroke={tool === "erase" ? "#94a3b8" : color}
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth={Math.max(1.4, Math.min(14, size * 0.55))}
        opacity={tool === "erase" ? 0.55 : opacity}
      />
    </svg>
  );
}
