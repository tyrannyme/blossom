import type { Rect } from "../engine/geometry";
import { documentToScreen, type Point, type View } from "./view";

export type CropHandle = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w" | "body" | "new";
export type CropRatio = "free" | "square" | "original";

export const CROP_HANDLES = ["nw", "n", "ne", "e", "se", "s", "sw", "w"] as const;
export const MINIMUM_CROP = 16;
const FACTORS: Readonly<Record<(typeof CROP_HANDLES)[number], readonly [number, number]>> = {
  nw: [0, 0],
  n: [0.5, 0],
  ne: [1, 0],
  e: [1, 0.5],
  se: [1, 1],
  s: [0.5, 1],
  sw: [0, 1],
  w: [0, 0.5],
};

export interface ScreenCrop {
  readonly corners: readonly [Point, Point, Point, Point];
  readonly handles: Readonly<Record<(typeof CROP_HANDLES)[number], Point>>;
}

export function screenCrop(rect: Rect, view: View): ScreenCrop {
  const at = (fx: number, fy: number) =>
    documentToScreen(view, { x: rect.x + rect.width * fx, y: rect.y + rect.height * fy });
  const handles = Object.fromEntries(
    CROP_HANDLES.map((name) => [name, at(...FACTORS[name])]),
  ) as Record<(typeof CROP_HANDLES)[number], Point>;
  return { corners: [at(0, 0), at(1, 0), at(1, 1), at(0, 1)], handles };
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

/** Is `point` inside the polygon. Winding is enough for a convex shape however it is turned. */
function inside(point: Point, corners: readonly [Point, Point, Point, Point]): boolean {
  let sign = 0;
  for (let index = 0; index < 4; index += 1) {
    const a = corners[index] as Point;
    const b = corners[(index + 1) % 4] as Point;
    const cross = (b.x - a.x) * (point.y - a.y) - (b.y - a.y) * (point.x - a.x);
    if (cross === 0) continue;
    if (sign === 0) sign = Math.sign(cross);
    else if (sign !== Math.sign(cross)) return false;
  }
  return true;
}

/** What a press here takes hold of. Pressing outside starts a new shape. */
export function cropHandleAt(rect: Rect, view: View, point: Point, radius: number): CropHandle {
  const { corners, handles } = screenCrop(rect, view);
  const near = (target: Point) => Math.hypot(point.x - target.x, point.y - target.y) <= radius;
  for (const name of ["nw", "ne", "se", "sw"] as const) {
    if (near(handles[name])) return name;
  }
  const [nw, ne, se, sw] = corners;
  if (distanceToSegment(point, nw, ne) <= radius) return "n";
  if (distanceToSegment(point, ne, se) <= radius) return "e";
  if (distanceToSegment(point, se, sw) <= radius) return "s";
  if (distanceToSegment(point, sw, nw) <= radius) return "w";
  return inside(point, corners) ? "body" : "new";
}

export function cropCursor(handle: CropHandle): string {
  if (handle === "body") return "move";
  if (handle === "new") return "crosshair";
  if (handle === "n" || handle === "s") return "ns-resize";
  if (handle === "e" || handle === "w") return "ew-resize";
  return handle === "nw" || handle === "se" ? "nwse-resize" : "nesw-resize";
}

export function ratioValue(
  ratio: CropRatio,
  documentWidth: number,
  documentHeight: number,
): number | null {
  if (ratio === "square") return 1;
  if (ratio === "original") return documentWidth / documentHeight;
  return null;
}

/** Keeps a rectangle whole, on the document, at least the smallest allowed size. */
function normalized(rect: Rect, documentWidth: number, documentHeight: number): Rect {
  const width = Math.round(Math.max(MINIMUM_CROP, Math.min(documentWidth, rect.width)));
  const height = Math.round(Math.max(MINIMUM_CROP, Math.min(documentHeight, rect.height)));
  const x = Math.round(Math.max(0, Math.min(documentWidth - width, rect.x)));
  const y = Math.round(Math.max(0, Math.min(documentHeight - height, rect.y)));
  return { x, y, width, height };
}

/** Grows from an anchor to the size asked for, staying on the document and keeping a ratio. */
function fromAnchor(
  anchorX: number,
  anchorY: number,
  factorX: number,
  factorY: number,
  width: number,
  height: number,
  ratio: number,
  documentWidth: number,
  documentHeight: number,
): Rect {
  let w = width;
  let h = height;
  const limitX =
    factorX === 0
      ? documentWidth - anchorX
      : factorX === 1
        ? anchorX
        : 2 * Math.min(anchorX, documentWidth - anchorX);
  const limitY =
    factorY === 0
      ? documentHeight - anchorY
      : factorY === 1
        ? anchorY
        : 2 * Math.min(anchorY, documentHeight - anchorY);
  const scale = Math.min(1, limitX / w, limitY / h);
  w = Math.max(MINIMUM_CROP, w * scale);
  h = Math.max(MINIMUM_CROP, h * scale);
  if (ratio > 0) h = w / ratio;
  return normalized(
    { x: anchorX - w * factorX, y: anchorY - h * factorY, width: w, height: h },
    documentWidth,
    documentHeight,
  );
}

/** Where the crop is after dragging `handle` from `from` to `to`, starting from `start`. */
export function dragCrop(
  start: Rect,
  handle: CropHandle,
  from: Point,
  to: Point,
  documentWidth: number,
  documentHeight: number,
  ratio: number | null,
): Rect {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  if (handle === "body")
    return normalized(
      { ...start, x: start.x + dx, y: start.y + dy },
      documentWidth,
      documentHeight,
    );
  if (handle === "new") {
    const sideX = to.x >= from.x ? 1 : -1;
    const sideY = to.y >= from.y ? 1 : -1;
    const w = Math.max(MINIMUM_CROP, Math.abs(dx));
    const h = ratio === null ? Math.max(MINIMUM_CROP, Math.abs(dy)) : w / ratio;
    return fromAnchor(
      Math.max(0, Math.min(documentWidth, from.x)),
      Math.max(0, Math.min(documentHeight, from.y)),
      sideX > 0 ? 0 : 1,
      sideY > 0 ? 0 : 1,
      w,
      h,
      ratio ?? 0,
      documentWidth,
      documentHeight,
    );
  }
  const [fx, fy] = FACTORS[handle];
  // A free edge moves on its own. A ratio pulls the other side along from the middle.
  if (ratio === null) {
    let { x: left, y: top } = start;
    let right = start.x + start.width;
    let bottom = start.y + start.height;
    if (fx === 0) left = Math.min(right - MINIMUM_CROP, Math.max(0, start.x + dx));
    if (fx === 1) right = Math.max(left + MINIMUM_CROP, Math.min(documentWidth, right + dx));
    if (fy === 0) top = Math.min(bottom - MINIMUM_CROP, Math.max(0, start.y + dy));
    if (fy === 1) bottom = Math.max(top + MINIMUM_CROP, Math.min(documentHeight, bottom + dy));
    return normalized(
      { x: left, y: top, width: right - left, height: bottom - top },
      documentWidth,
      documentHeight,
    );
  }
  const anchorFx = 1 - fx;
  const anchorFy = 1 - fy;
  const anchorX = start.x + start.width * anchorFx;
  const anchorY = start.y + start.height * anchorFy;
  const movedW = start.width + (fx === 1 ? dx : fx === 0 ? -dx : 0);
  const movedH = start.height + (fy === 1 ? dy : fy === 0 ? -dy : 0);
  let width = fx === 0.5 ? movedH * ratio : movedW;
  let height = width / ratio;
  if (fx === 0.5) height = movedH;
  if (fy === 0.5) height = width / ratio;
  width = Math.max(MINIMUM_CROP, width);
  height = Math.max(MINIMUM_CROP, width / ratio);
  return fromAnchor(
    anchorX,
    anchorY,
    anchorFx,
    anchorFy,
    width,
    height,
    ratio,
    documentWidth,
    documentHeight,
  );
}

/** A crop reshaped to a ratio, keeping its middle and as much of its area as still fits. */
export function fitCropToRatio(
  rect: Rect,
  ratio: number | null,
  documentWidth: number,
  documentHeight: number,
): Rect {
  if (ratio === null) return rect;
  const centerX = rect.x + rect.width / 2;
  const centerY = rect.y + rect.height / 2;
  let width = Math.min(rect.width, rect.height * ratio);
  let height = width / ratio;
  const limitX = 2 * Math.min(centerX, documentWidth - centerX);
  const limitY = 2 * Math.min(centerY, documentHeight - centerY);
  const scale = Math.min(1, limitX / width, limitY / height);
  width *= scale;
  height *= scale;
  return normalized(
    { x: centerX - width / 2, y: centerY - height / 2, width, height },
    documentWidth,
    documentHeight,
  );
}
