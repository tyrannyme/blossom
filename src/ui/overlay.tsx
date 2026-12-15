import { useEffect, useRef, type JSX } from "react";

import type { Studio } from "../app/studio";
import { CROP_HANDLES, screenCrop } from "../input/crop";
import { RESIZE_HANDLES, screenHandles } from "../input/transform-handles";
import { documentToScreen } from "../input/view";

type Props = { readonly studio: Studio };

/** Marching ants, drawn in document space, so they move with the view and need no new path to. */
export function SelectionOverlay({ studio }: Props): JSX.Element | null {
  const path = studio.store.use((state) => state.selectionPath);
  const lifted = studio.store.use((state) => state.mode === "transform");
  const group = useRef<SVGGElement>(null);
  const outline = useRef<SVGGElement>(null);
  const draft = useRef<SVGPathElement>(null);
  const draftUnder = useRef<SVGPathElement>(null);

  useEffect(() => {
    const place = () => {
      const origin = documentToScreen(studio.view, { x: 0, y: 0 });
      const across = documentToScreen(studio.view, { x: 1, y: 0 });
      const down = documentToScreen(studio.view, { x: 0, y: 1 });
      group.current?.setAttribute(
        "transform",
        `matrix(${across.x - origin.x} ${across.y - origin.y} ${down.x - origin.x} ${down.y - origin.y} ${origin.x} ${origin.y})`,
      );
    };
    place();
    return studio.subscribeView(place);
  }, [studio]);

  useEffect(() => {
    const drawDraft = () => {
      const shape = studio.selectionDraft;
      draft.current?.setAttribute("d", shape);
      draftUnder.current?.setAttribute("d", shape);
      const offset = studio.selectionOffset;
      outline.current?.setAttribute(
        "transform",
        offset === null ? "" : `translate(${offset.x} ${offset.y})`,
      );
    };
    drawDraft();
    return studio.subscribeOverlay(drawDraft);
  }, [studio]);

  return (
    <svg className="selection-overlay" aria-hidden="true">
      <g ref={group}>
        <g ref={outline}>
          {!lifted && path !== "" && (
            <>
              <path className="ants-under" d={path} />
              <path className="ants" data-testid="selection-outline" d={path} />
            </>
          )}
        </g>
        <path className="ants-under" ref={draftUnder} />
        <path className="ants" ref={draft} />
      </g>
    </svg>
  );
}

function pointsPath(points: readonly number[]): string {
  if (points.length < 2) return "";
  // A single point still needs a segment for a round cap to draw a dot.
  if (points.length === 2) return `M${points[0]} ${points[1]} L${points[0]} ${points[1]}`;
  let path = `M${points[0]} ${points[1]}`;
  for (let index = 2; index + 1 < points.length; index += 2) {
    path += ` L${points[index]} ${points[index + 1]}`;
  }
  return path;
}

/** The artist's directions for the next suggestion. They live here and are never paint. */
export function MarkOverlay({ studio }: Props): JSX.Element {
  const hidden = studio.store.use(({ assist }) => assist.phase === "ready" && !assist.hidden);
  const group = useRef<SVGGElement>(null);

  useEffect(() => {
    const place = () => {
      const origin = documentToScreen(studio.view, { x: 0, y: 0 });
      const across = documentToScreen(studio.view, { x: 1, y: 0 });
      const down = documentToScreen(studio.view, { x: 0, y: 1 });
      group.current?.setAttribute(
        "transform",
        `matrix(${across.x - origin.x} ${across.y - origin.y} ${down.x - origin.x} ${down.y - origin.y} ${origin.x} ${origin.y})`,
      );
    };
    const draw = () => {
      const target = group.current;
      if (target === null) return;
      const drawn = studio.marks.map(({ points, width }) => ({ points, width }));
      const draft = studio.markDraft;
      if (draft !== null) drawn.push({ points: draft, width: studio.markWidth });
      while (target.children.length > drawn.length) target.lastElementChild?.remove();
      while (target.children.length < drawn.length) {
        target.append(document.createElementNS("http://www.w3.org/2000/svg", "path"));
      }
      drawn.forEach(({ points, width }, index) => {
        const path = target.children[index];
        path?.setAttribute("d", pointsPath(points));
        path?.setAttribute("stroke-width", String(width));
      });
    };
    place();
    draw();
    const unsubscribeView = studio.subscribeView(place);
    const unsubscribeOverlay = studio.subscribeOverlay(draw);
    return () => {
      unsubscribeView();
      unsubscribeOverlay();
    };
  }, [studio]);

  return (
    <svg className="mark-overlay" aria-hidden="true" data-hidden={hidden}>
      <g ref={group} data-testid="marks" />
    </svg>
  );
}

/** The frame and its handles. It only draws, since the canvas beneath takes every press. */
export function TransformOverlay({ studio }: Props): JSX.Element {
  const frame = useRef<SVGPolygonElement>(null);
  const stem = useRef<SVGLineElement>(null);
  const rotate = useRef<SVGCircleElement>(null);
  const handles = useRef<Partial<Record<string, SVGCircleElement | null>>>({});

  useEffect(() => {
    const place = () => {
      const box = studio.transformBox;
      if (box === null) return;
      const placed = screenHandles(box, studio.view);
      frame.current?.setAttribute(
        "points",
        placed.corners.map(({ x, y }) => `${x},${y}`).join(" "),
      );
      stem.current?.setAttribute("x1", String(placed.topCenter.x));
      stem.current?.setAttribute("y1", String(placed.topCenter.y));
      stem.current?.setAttribute("x2", String(placed.rotate.x));
      stem.current?.setAttribute("y2", String(placed.rotate.y));
      rotate.current?.setAttribute("cx", String(placed.rotate.x));
      rotate.current?.setAttribute("cy", String(placed.rotate.y));
      for (const name of RESIZE_HANDLES) {
        handles.current[name]?.setAttribute("cx", String(placed.resize[name].x));
        handles.current[name]?.setAttribute("cy", String(placed.resize[name].y));
      }
    };
    place();
    const unsubscribeView = studio.subscribeView(place);
    const unsubscribeOverlay = studio.subscribeOverlay(place);
    return () => {
      unsubscribeView();
      unsubscribeOverlay();
    };
  }, [studio]);

  return (
    <svg className="transform-overlay" aria-hidden="true">
      <polygon className="frame-halo" ref={frame} data-testid="transform-frame" />
      <line ref={stem} />
      {RESIZE_HANDLES.map((name) => (
        <circle
          key={name}
          r={5.5}
          ref={(element) => {
            handles.current[name] = element;
          }}
        />
      ))}
      <circle className="rotate-handle" r={7} ref={rotate} />
    </svg>
  );
}

const thirds = [1 / 3, 2 / 3];

/**
 * A frame over the painting that shades what would go. It only draws, since the canvas beneath
 * takes every press. Used by the crop tool and to show where a resized canvas would land.
 */
export function CropOverlay({ studio }: Props): JSX.Element {
  const shade = useRef<SVGPathElement>(null);
  const frame = useRef<SVGPolygonElement>(null);
  const guides = useRef<SVGPathElement>(null);
  const handles = useRef<Partial<Record<string, SVGCircleElement | null>>>({});

  useEffect(() => {
    const place = () => {
      const rect = studio.cropBox ?? studio.canvasFrame;
      if (rect === null) {
        shade.current?.setAttribute("d", "");
        frame.current?.setAttribute("points", "");
        guides.current?.setAttribute("d", "");
        return;
      }
      const { corners, handles: placed } = screenCrop(rect, studio.view);
      const [nw, ne, se, sw] = corners;
      const screen = "M-99999 -99999H199999V199999H-99999Z";
      shade.current?.setAttribute(
        "d",
        `${screen}M${nw.x} ${nw.y}L${ne.x} ${ne.y}L${se.x} ${se.y}L${sw.x} ${sw.y}Z`,
      );
      frame.current?.setAttribute("points", corners.map(({ x, y }) => `${x},${y}`).join(" "));
      const lerp = (a: typeof nw, b: typeof nw, t: number) =>
        `${a.x + (b.x - a.x) * t} ${a.y + (b.y - a.y) * t}`;
      guides.current?.setAttribute(
        "d",
        thirds
          .flatMap((t) => [
            `M${lerp(nw, ne, t)}L${lerp(sw, se, t)}`,
            `M${lerp(nw, sw, t)}L${lerp(ne, se, t)}`,
          ])
          .join(""),
      );
      const showHandles = studio.cropBox !== null;
      for (const name of CROP_HANDLES) {
        const circle = handles.current[name];
        circle?.setAttribute("cx", String(placed[name].x));
        circle?.setAttribute("cy", String(placed[name].y));
        circle?.setAttribute("visibility", showHandles ? "visible" : "hidden");
      }
    };
    place();
    const unsubscribeView = studio.subscribeView(place);
    const unsubscribeOverlay = studio.subscribeOverlay(place);
    return () => {
      unsubscribeView();
      unsubscribeOverlay();
    };
  }, [studio]);

  return (
    <svg className="crop-overlay" aria-hidden="true">
      <path className="crop-shade" fillRule="evenodd" ref={shade} />
      <polygon className="crop-frame" ref={frame} data-testid="crop-frame" />
      <path className="crop-guides" ref={guides} />
      {CROP_HANDLES.map((name) => (
        <circle
          key={name}
          r={5.5}
          ref={(element) => {
            handles.current[name] = element;
          }}
        />
      ))}
    </svg>
  );
}
