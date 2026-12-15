import { EyeOff, Lock } from "lucide-react";
import { useEffect, useRef, type JSX } from "react";

import type { Studio } from "../app/studio";
import { fullPressWidth, type BrushProfile } from "../engine/brush-profile";
import { penLean } from "../input/pointer";

const RING_MINIMUM_PX = 8;
/** The same lean the engine ignores, so the ring only turns when the tip will. */
const RESTING_TILT = 0.3;

const DEGREES = 180 / Math.PI;

/** An outline of the real tip, in a box 100 across. */
function tipPath(profile: BrushProfile | null): string {
  const roundness = profile?.roundness ?? 1;
  const height = 50 * roundness;
  if (profile?.tip === "square") {
    return `M -50 ${-height} H 50 V ${height} H -50 Z`;
  }
  return `M -50 0 A 50 ${height} 0 1 0 50 0 A 50 ${height} 0 1 0 -50 0`;
}

/** A tip that follows the stroke has no direction until there is a stroke. */
function tipRotation(profile: BrushProfile | null, viewRotation: number): number {
  if (profile === null || profile.follow === "stroke") return 0;
  return (profile.angle + viewRotation) * DEGREES;
}

function tipFor(studio: Studio): BrushProfile | null {
  const state = studio.store.get();
  if (state.tool === "smudge") return null;
  const profile = studio.brushById(
    state.tool === "erase" ? state.eraserBrush : state.brush,
  ).profile;
  return profile.follow === "stroke" ? { ...profile, roundness: 1, tip: "round" } : profile;
}

/**
 * A ring the size and shape of the brush. It moves by writing a transform straight to the element, so
 * pointer motion never renders React. Touch has no cursor, since the finger hides that spot anyway.
 */
export function BrushCursor({ studio }: { readonly studio: Studio }): JSX.Element {
  const mark = useRef<HTMLDivElement>(null);
  const ring = useRef<SVGSVGElement>(null);
  const cross = useRef<SVGSVGElement>(null);
  const shape = useRef<SVGGElement>(null);
  const halo = useRef<SVGPathElement>(null);
  const line = useRef<SVGPathElement>(null);

  useEffect(() => {
    const element = mark.current;
    if (element === null) return undefined;
    const { canvas } = studio;
    let profile: BrushProfile | null = null;
    let rotation = 0;

    const turn = (degrees: number) => {
      if (degrees === rotation) return;
      rotation = degrees;
      shape.current?.setAttribute("transform", `rotate(${degrees})`);
    };
    const size = () => {
      const state = studio.store.get();
      const { size: brush, tool, mode, altHeld, sizeRing } = state;
      // Only a brush has a size worth showing. The other modes use ordinary cursors, and holding
      // Alt turns the brush into an eyedropper until it is let go.
      element.style.display =
        mode === "paint" && !altHeld && sizeRing?.dragging !== true ? "" : "none";
      profile = tipFor(studio);
      const path = tipPath(profile);
      if (halo.current?.getAttribute("d") !== path) {
        halo.current?.setAttribute("d", path);
        line.current?.setAttribute("d", path);
      }
      turn(tipRotation(profile, studio.view.rotation));
      const width = profile === null ? 1 : fullPressWidth(profile);
      const diameter = brush * width * studio.view.zoom;
      const showRing = diameter >= RING_MINIMUM_PX;
      if (ring.current !== null) {
        ring.current.style.display = showRing ? "block" : "none";
        ring.current.style.width = `${diameter}px`;
        ring.current.style.height = `${diameter}px`;
        ring.current.dataset.tool = tool;
      }
      if (cross.current !== null) cross.current.style.display = showRing ? "none" : "block";
      const layer = state.layers.find(({ id }) => id === state.activeLayerId);
      let refused = "";
      if (layer !== undefined && !layer.shown) refused = "hidden";
      else if (layer?.locked === true) refused = "locked";
      element.dataset.refused = refused;
    };
    const hide = () => {
      element.style.opacity = "0";
    };
    const move = (event: PointerEvent) => {
      if (event.pointerType === "touch" || canvas.dataset.pan !== undefined) {
        hide();
        return;
      }
      const bounds = canvas.getBoundingClientRect();
      const x = event.clientX - bounds.left;
      const y = event.clientY - bounds.top;
      element.style.transform = `translate3d(${x}px, ${y}px, 0)`;
      element.style.opacity = "1";
      if (profile?.follow === "pen" && event.pointerType === "pen") {
        const { tilt, azimuth } = penLean(event);
        turn((tilt > RESTING_TILT ? azimuth : profile.angle + studio.view.rotation) * DEGREES);
      }
    };

    size();
    const unsubscribeStore = studio.store.subscribe(size);
    const unsubscribeView = studio.subscribeView(size);
    canvas.addEventListener("pointermove", move, { passive: true });
    canvas.addEventListener("pointerleave", hide);
    window.addEventListener("blur", hide);
    return () => {
      unsubscribeStore();
      unsubscribeView();
      canvas.removeEventListener("pointermove", move);
      canvas.removeEventListener("pointerleave", hide);
      window.removeEventListener("blur", hide);
    };
  }, [studio]);

  return (
    <div className="cursor" aria-hidden="true">
      <SizeRing studio={studio} />
      <div className="cursor-mark" ref={mark} data-refused="">
        <svg className="cursor-ring" ref={ring} viewBox="-50 -50 100 100">
          <g ref={shape}>
            <path className="halo" ref={halo} />
            <path className="line" ref={line} />
          </g>
        </svg>
        <svg className="cursor-cross" ref={cross} viewBox="-10 -10 20 20">
          <path className="halo" d="M -8 0 H -3 M 3 0 H 8 M 0 -8 V -3 M 0 3 V 8" />
          <path className="line" d="M -8 0 H -3 M 3 0 H 8 M 0 -8 V -3 M 0 3 V 8" />
        </svg>
        <span className="cursor-refused" data-kind="locked" title="This layer is locked">
          <Lock size={12} strokeWidth={2.2} />
        </span>
        <span className="cursor-refused" data-kind="hidden" title="This layer is hidden">
          <EyeOff size={12} strokeWidth={2.2} />
        </span>
      </div>
    </div>
  );
}

/** The true size of the brush on screen, for as long as it is changing. */
function SizeRing({ studio }: { readonly studio: Studio }): JSX.Element | null {
  const ring = studio.store.use((state) => state.sizeRing);
  const size = studio.store.use((state) => state.size);
  if (ring === null) return null;
  const profile = tipFor(studio);
  const width = profile === null ? 1 : fullPressWidth(profile);
  const diameter = size * width * studio.view.zoom;
  return (
    <div
      className="size-ring"
      data-dragging={ring.dragging}
      style={{ transform: `translate3d(${ring.x}px, ${ring.y}px, 0)` }}
    >
      <svg
        viewBox="-50 -50 100 100"
        style={{ width: Math.max(8, diameter), height: Math.max(8, diameter) }}
      >
        <g transform={`rotate(${tipRotation(profile, studio.view.rotation)})`}>
          <path className="halo" d={tipPath(profile)} />
          <path className="line" d={tipPath(profile)} />
        </g>
      </svg>
      <span className="size-ring-value">{size} px</span>
    </div>
  );
}
