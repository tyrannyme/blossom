/** How the document sits on screen. Painting is always in document coordinates. */
export interface View {
  readonly x: number;
  readonly y: number;
  readonly zoom: number;
  readonly rotation: number;
  /** Shown flipped left to right. Only the view changes, never the painting. */
  readonly mirrored?: boolean;
}

export interface Point {
  readonly x: number;
  readonly y: number;
}

export const MINIMUM_ZOOM = 0.05;
export const MAXIMUM_ZOOM = 32;

export function documentToScreen(view: View, point: Point): Point {
  const cos = Math.cos(view.rotation) * view.zoom;
  const sin = Math.sin(view.rotation) * view.zoom;
  const across = view.mirrored === true ? -point.x : point.x;
  return { x: view.x + across * cos - point.y * sin, y: view.y + across * sin + point.y * cos };
}

export function screenToDocument(view: View, point: Point): Point {
  const cos = Math.cos(view.rotation) / view.zoom;
  const sin = Math.sin(view.rotation) / view.zoom;
  const dx = point.x - view.x;
  const dy = point.y - view.y;
  const across = dx * cos + dy * sin;
  return { x: view.mirrored === true ? -across : across, y: -dx * sin + dy * cos };
}

/** Scales and rotates about a fixed screen point, then moves that point by `pan`. */
export function transformAbout(
  view: View,
  anchor: Point,
  scale: number,
  rotation: number,
  pan: Point = { x: 0, y: 0 },
): View {
  const held = screenToDocument(view, anchor);
  const next: View = {
    x: 0,
    y: 0,
    zoom: Math.min(MAXIMUM_ZOOM, Math.max(MINIMUM_ZOOM, view.zoom * scale)),
    rotation: view.rotation + rotation,
    ...(view.mirrored === true ? { mirrored: true } : {}),
  };
  const landed = documentToScreen(next, held);
  return { ...next, x: anchor.x + pan.x - landed.x, y: anchor.y + pan.y - landed.y };
}

export function fitView(
  documentWidth: number,
  documentHeight: number,
  screenWidth: number,
  screenHeight: number,
): View {
  const zoom = Math.min(
    MAXIMUM_ZOOM,
    Math.min(screenWidth / documentWidth, screenHeight / documentHeight) * 0.86,
  );
  return {
    x: (screenWidth - documentWidth * zoom) / 2,
    y: (screenHeight - documentHeight * zoom) / 2,
    zoom,
    rotation: 0,
  };
}

/** Matrix from document pixels to WebGL clip space, column-major. */
export function clipMatrix(view: View, screenWidth: number, screenHeight: number): Float32Array {
  const cos = Math.cos(view.rotation) * view.zoom;
  const sin = Math.sin(view.rotation) * view.zoom;
  const scaleX = 2 / screenWidth;
  const scaleY = -2 / screenHeight;
  const across = view.mirrored === true ? -1 : 1;
  return Float32Array.of(
    across * cos * scaleX,
    across * sin * scaleY,
    0,
    -sin * scaleX,
    cos * scaleY,
    0,
    view.x * scaleX - 1,
    view.y * scaleY + 1,
    1,
  );
}
