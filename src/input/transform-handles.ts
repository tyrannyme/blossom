import type { Rect } from "../engine/geometry";
import type { Affine } from "../engine/transform";
import { documentToScreen, screenToDocument, type Point, type View } from "./view";

/** Where a transform has put its frame. Skew is left out, because it is rarely what anyone wants. */
export interface TransformBox {
  readonly frame: Rect;
  /** Where the frame's center is now, in document pixels. */
  readonly x: number;
  readonly y: number;
  /** Negative when flipped. */
  readonly scaleX: number;
  readonly scaleY: number;
  readonly rotation: number;
}

export type ResizeHandle = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w";
export type Handle = ResizeHandle | "rotate" | "body";

const DIRECTIONS: Readonly<Record<ResizeHandle, readonly [number, number]>> = {
  nw: [-1, -1],
  n: [0, -1],
  ne: [1, -1],
  e: [1, 0],
  se: [1, 1],
  s: [0, 1],
  sw: [-1, 1],
  w: [-1, 0],
};

export const RESIZE_HANDLES = Object.keys(DIRECTIONS) as readonly ResizeHandle[];

/** How far past the top edge the rotate handle sits, in screen pixels. */
const ROTATE_DISTANCE_PX = 32;
const ROTATE_SNAP = Math.PI / 12;
/** A frame this small on screen would be all handles, so the inside of it moves it instead. */
const HANDLES_CROWD_FACTOR = 3;

export function boxFromFrame(frame: Rect): TransformBox {
  return {
    frame,
    x: frame.x + frame.width / 2,
    y: frame.y + frame.height / 2,
    scaleX: 1,
    scaleY: 1,
    rotation: 0,
  };
}

/** The frame's center goes to the box's center, after scaling and then rotating about it. */
export function boxMatrix(box: TransformBox): Affine {
  const cos = Math.cos(box.rotation);
  const sin = Math.sin(box.rotation);
  const a = cos * box.scaleX;
  const b = sin * box.scaleX;
  const c = -sin * box.scaleY;
  const d = cos * box.scaleY;
  const centerX = box.frame.x + box.frame.width / 2;
  const centerY = box.frame.y + box.frame.height / 2;
  return {
    a,
    b,
    c,
    d,
    e: box.x - (a * centerX + c * centerY),
    f: box.y - (b * centerX + d * centerY),
  };
}

/** Where a point on the frame is now, with -1 to 1 running across each side. */
function pointOnBox(box: TransformBox, across: number, down: number): Point {
  const localX = across * (box.frame.width / 2) * box.scaleX;
  const localY = down * (box.frame.height / 2) * box.scaleY;
  const cos = Math.cos(box.rotation);
  const sin = Math.sin(box.rotation);
  return { x: box.x + cos * localX - sin * localY, y: box.y + sin * localX + cos * localY };
}

export interface ScreenHandles {
  readonly corners: readonly [Point, Point, Point, Point];
  readonly resize: Readonly<Record<ResizeHandle, Point>>;
  readonly topCenter: Point;
  readonly rotate: Point;
}

export function screenHandles(box: TransformBox, view: View): ScreenHandles {
  const place = (across: number, down: number) =>
    documentToScreen(view, pointOnBox(box, across, down));
  const resize = Object.fromEntries(
    RESIZE_HANDLES.map((handle) => {
      const [across, down] = DIRECTIONS[handle];
      return [handle, place(across, down)];
    }),
  ) as Record<ResizeHandle, Point>;
  const center = place(0, 0);
  const top = place(0, -1);
  const outward = Math.hypot(top.x - center.x, top.y - center.y);
  // A frame squashed to nothing still needs its handle somewhere that can be reached.
  const ux = outward < 1e-3 ? 0 : (top.x - center.x) / outward;
  const uy = outward < 1e-3 ? -1 : (top.y - center.y) / outward;
  return {
    corners: [resize.nw, resize.ne, resize.se, resize.sw],
    resize,
    topCenter: top,
    rotate: { x: top.x + ux * ROTATE_DISTANCE_PX, y: top.y + uy * ROTATE_DISTANCE_PX },
  };
}

function distanceToSegment(point: Point, from: Point, to: Point): number {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const lengthSquared = dx * dx + dy * dy;
  const along =
    lengthSquared === 0
      ? 0
      : Math.max(
          0,
          Math.min(1, ((point.x - from.x) * dx + (point.y - from.y) * dy) / lengthSquared),
        );
  return Math.hypot(point.x - from.x - along * dx, point.y - from.y - along * dy);
}

function isInside(box: TransformBox, view: View, point: Point): boolean {
  const onDocument = screenToDocument(view, point);
  const cos = Math.cos(box.rotation);
  const sin = Math.sin(box.rotation);
  const dx = onDocument.x - box.x;
  const dy = onDocument.y - box.y;
  return (
    Math.abs(cos * dx + sin * dy) <= (box.frame.width / 2) * Math.abs(box.scaleX) &&
    Math.abs(-sin * dx + cos * dy) <= (box.frame.height / 2) * Math.abs(box.scaleY)
  );
}

/** What a press at this screen point takes hold of. Outside the frame, nothing does. */
export function handleAt(
  box: TransformBox,
  view: View,
  point: Point,
  radius: number,
): Handle | null {
  const handles = screenHandles(box, view);
  const near = (target: Point) => Math.hypot(point.x - target.x, point.y - target.y) <= radius;
  const inside = isInside(box, view, point);
  const [nw, ne, se, sw] = handles.corners;
  const crowded =
    Math.min(Math.hypot(ne.x - nw.x, ne.y - nw.y), Math.hypot(sw.x - nw.x, sw.y - nw.y)) <
    radius * HANDLES_CROWD_FACTOR;
  if (crowded && inside) return "body";
  if (near(handles.rotate)) return "rotate";
  for (const handle of ["nw", "ne", "se", "sw"] as const) {
    if (near(handles.resize[handle])) return handle;
  }
  // A whole edge is easier to catch than the dot in the middle of it.
  if (distanceToSegment(point, nw, ne) <= radius) return "n";
  if (distanceToSegment(point, ne, se) <= radius) return "e";
  if (distanceToSegment(point, se, sw) <= radius) return "s";
  if (distanceToSegment(point, sw, nw) <= radius) return "w";
  return inside ? "body" : null;
}

/** The CSS cursor for a handle, accounting for how far the view and the frame are turned. */
export function handleCursor(box: TransformBox, view: View, handle: Handle | null): string {
  if (handle === null) return "default";
  if (handle === "body") return "move";
  if (handle === "rotate") return "grab";
  const handles = screenHandles(box, view);
  const center = documentToScreen(view, { x: box.x, y: box.y });
  const target = handles.resize[handle];
  const angle = Math.atan2(target.y - center.y, target.x - center.x);
  const octant = ((Math.round(angle / (Math.PI / 4)) % 4) + 4) % 4;
  return (["ew-resize", "nwse-resize", "ns-resize", "nesw-resize"] as const)[octant] as string;
}

export interface DragOptions {
  /** Corners keep the proportions unless this is held, and rotation snaps only when it is. */
  readonly shift: boolean;
}

/** The box after dragging `handle` between two document points, starting from the press's box. */
export function dragBox(
  start: TransformBox,
  handle: Handle,
  from: Point,
  to: Point,
  { shift }: DragOptions,
): TransformBox {
  if (handle === "body") {
    return { ...start, x: start.x + to.x - from.x, y: start.y + to.y - from.y };
  }
  if (handle === "rotate") {
    const turned =
      start.rotation +
      Math.atan2(to.y - start.y, to.x - start.x) -
      Math.atan2(from.y - start.y, from.x - start.x);
    return { ...start, rotation: shift ? Math.round(turned / ROTATE_SNAP) * ROTATE_SNAP : turned };
  }
  return resize(start, handle, from, to, shift);
}

function resize(
  start: TransformBox,
  handle: ResizeHandle,
  from: Point,
  to: Point,
  free: boolean,
): TransformBox {
  const [across, down] = DIRECTIONS[handle];
  const anchor = pointOnBox(start, -across, -down);
  const grabbed = pointOnBox(start, across, down);
  // The press rarely lands exactly on the handle, and the handle should not jump to it.
  const target = { x: grabbed.x + to.x - from.x, y: grabbed.y + to.y - from.y };
  const cos = Math.cos(start.rotation);
  const sin = Math.sin(start.rotation);
  const dx = target.x - anchor.x;
  const dy = target.y - anchor.y;
  const localX = cos * dx + sin * dy;
  const localY = -sin * dx + cos * dy;
  const { frame } = start;

  // Each axis stays on its own side of the anchor, which is what the flip buttons are for.
  const limit = (scale: number, previous: number, side: number) => {
    const minimum = 1 / side;
    return previous < 0 ? Math.min(-minimum, scale) : Math.max(minimum, scale);
  };
  let scaleX = start.scaleX;
  let scaleY = start.scaleY;
  if (across !== 0 && down !== 0 && !free) {
    const wantedX = across * frame.width * start.scaleX;
    const wantedY = down * frame.height * start.scaleY;
    const factor = (localX * wantedX + localY * wantedY) / (wantedX * wantedX + wantedY * wantedY);
    const minimum = Math.max(
      1 / (frame.width * Math.abs(start.scaleX)),
      1 / (frame.height * Math.abs(start.scaleY)),
    );
    const kept = Math.max(minimum, factor);
    scaleX = start.scaleX * kept;
    scaleY = start.scaleY * kept;
  } else {
    if (across !== 0) {
      scaleX = limit(localX / (across * frame.width), start.scaleX, frame.width);
    }
    if (down !== 0) {
      scaleY = limit(localY / (down * frame.height), start.scaleY, frame.height);
    }
  }
  const halfX = across * (frame.width / 2) * scaleX;
  const halfY = down * (frame.height / 2) * scaleY;
  return {
    ...start,
    scaleX,
    scaleY,
    x: anchor.x + cos * halfX - sin * halfY,
    y: anchor.y + sin * halfX + cos * halfY,
  };
}
