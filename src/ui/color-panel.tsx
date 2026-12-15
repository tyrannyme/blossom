import {
  useEffect,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent,
  type PointerEvent,
} from "react";

interface Hsv {
  readonly h: number;
  readonly s: number;
  readonly v: number;
}

function hexToHsv(hex: string): Hsv {
  const r = Number.parseInt(hex.slice(1, 3), 16) / 255;
  const g = Number.parseInt(hex.slice(3, 5), 16) / 255;
  const b = Number.parseInt(hex.slice(5, 7), 16) / 255;
  const v = Math.max(r, g, b);
  const delta = v - Math.min(r, g, b);
  let h = 0;
  if (delta > 0) {
    if (v === r) h = ((g - b) / delta) % 6;
    else if (v === g) h = (b - r) / delta + 2;
    else h = (r - g) / delta + 4;
  }
  return { h: (h * 60 + 360) % 360, s: v === 0 ? 0 : delta / v, v };
}

function hsvToHex({ h, s, v }: Hsv): string {
  const part = (n: number) => {
    const k = (n + h / 60) % 6;
    const value = v - v * s * Math.max(0, Math.min(k, 4 - k, 1));
    return Math.round(value * 255)
      .toString(16)
      .padStart(2, "0");
  };
  return `#${part(5)}${part(3)}${part(1)}`;
}

/** Reads a typed color. Three digits only count once typing is finished, since six start the same way. */
function readHex(typed: string, finished: boolean): string | null {
  const digits = typed.trim().replace(/^#/, "").toLowerCase();
  if (/^[0-9a-f]{6}$/.test(digits)) return `#${digits}`;
  if (finished && /^[0-9a-f]{3}$/.test(digits)) {
    return `#${[...digits].map((digit) => digit + digit).join("")}`;
  }
  return null;
}

/** A square for shade and a strip for hue. It edits whichever color it is handed. */
export function ColorPanel({
  value,
  onPick,
  recent = [],
}: {
  readonly value: string;
  readonly onPick: (hex: string) => void;
  readonly recent?: readonly string[];
}): JSX.Element {
  // Black and white have no hue of their own, so the last hue chosen has to be remembered here.
  const [hsv, setHsv] = useState(() => hexToHsv(value));
  const [draft, setDraft] = useState<string | null>(null);
  const own = useRef(value);

  useEffect(() => {
    if (value !== own.current) {
      own.current = value;
      setHsv(hexToHsv(value));
    }
  }, [value]);

  const apply = (next: Hsv) => {
    setHsv(next);
    const hex = hsvToHex(next);
    own.current = hex;
    onPick(hex);
  };

  const dragSquare = (event: PointerEvent<HTMLDivElement>) => {
    if (event.type === "pointermove" && !event.currentTarget.hasPointerCapture(event.pointerId)) {
      return;
    }
    if (event.type === "pointerdown") event.currentTarget.setPointerCapture(event.pointerId);
    const box = event.currentTarget.getBoundingClientRect();
    apply({
      h: hsv.h,
      s: Math.max(0, Math.min(1, (event.clientX - box.left) / box.width)),
      v: 1 - Math.max(0, Math.min(1, (event.clientY - box.top) / box.height)),
    });
  };

  const useTyped = (typed: string, finished: boolean) => {
    const hex = readHex(typed, finished);
    if (hex === null) return;
    own.current = hex;
    setHsv(hexToHsv(hex));
    onPick(hex);
  };

  const stepSquare = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? 0.1 : 0.01;
    const change = {
      ArrowLeft: [-step, 0],
      ArrowRight: [step, 0],
      ArrowUp: [0, step],
      ArrowDown: [0, -step],
    }[event.key];
    if (change === undefined) return;
    event.preventDefault();
    event.stopPropagation();
    const clamp = (value: number) => Math.max(0, Math.min(1, value));
    apply({
      h: hsv.h,
      s: clamp(hsv.s + (change[0] as number)),
      v: clamp(hsv.v + (change[1] as number)),
    });
  };

  return (
    <div className="color-panel">
      <div
        className="color-square"
        role="slider"
        aria-label="Shade"
        aria-valuetext={value}
        aria-valuenow={Math.round(hsv.s * 100)}
        tabIndex={0}
        style={{ backgroundColor: `hsl(${hsv.h} 100% 50%)` }}
        onPointerDown={dragSquare}
        onPointerMove={dragSquare}
        onKeyDown={stepSquare}
      >
        <span
          style={{
            left: `${hsv.s * 100}%`,
            top: `${(1 - hsv.v) * 100}%`,
            backgroundColor: value,
          }}
        />
      </div>
      <input
        className="color-hue"
        type="range"
        aria-label="Hue"
        min={0}
        max={359}
        step={1}
        value={hsv.h}
        onChange={(event) => apply({ ...hsv, h: event.target.valueAsNumber })}
      />
      <div className="color-row">
        <span className="color-current" style={{ backgroundColor: value }} />
        <input
          className="color-hex"
          aria-label="Color code"
          spellCheck={false}
          maxLength={7}
          value={draft ?? value}
          onChange={(event) => {
            setDraft(event.target.value);
            useTyped(event.target.value, false);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") useTyped(event.currentTarget.value, true);
          }}
          onBlur={(event) => {
            useTyped(event.target.value, true);
            setDraft(null);
          }}
        />
        {recent.length > 0 && (
          <div className="color-recent" role="group" aria-label="Recent colors">
            {recent.slice(0, 7).map((swatch) => (
              <button
                key={swatch}
                type="button"
                aria-label={`Use ${swatch}`}
                style={{ backgroundColor: swatch }}
                onClick={() => onPick(swatch)}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
