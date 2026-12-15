import type { Sample } from "../engine/brush";
import { Stabilizer } from "./stabilizer";
import { screenToDocument, transformAbout, type Point, type View } from "./view";

/** How far a pen leans, from 0 upright to 1 flat, and the way it leans, from whichever the device gives. */
export function penLean(event: {
  readonly altitudeAngle?: number;
  readonly azimuthAngle?: number;
  readonly tiltX?: number;
  readonly tiltY?: number;
}): { readonly tilt: number; readonly azimuth: number } {
  if (event.altitudeAngle !== undefined && event.azimuthAngle !== undefined) {
    return { tilt: 1 - event.altitudeAngle / (Math.PI / 2), azimuth: event.azimuthAngle };
  }
  const x = Math.tan(((event.tiltX ?? 0) * Math.PI) / 180);
  const y = Math.tan(((event.tiltY ?? 0) * Math.PI) / 180);
  const altitude = Math.atan2(1, Math.hypot(x, y));
  return { tilt: 1 - altitude / (Math.PI / 2), azimuth: Math.atan2(y, x) };
}

export interface InputHandlers {
  readonly view: () => View;
  readonly setView: (view: View) => void;
  /** Returns false if the stroke cannot start. `erase` is true for a pen's eraser end. */
  readonly strokeBegin: (erase: boolean) => boolean;
  readonly strokeSamples: (samples: readonly Sample[]) => void;
  readonly strokeEnd: () => void;
  readonly strokeCancel: () => void;
  readonly undo: () => void;
  readonly redo: () => void;
  /** A mouse or pen moving over the canvas without pressing. */
  readonly hover: (point: Point) => void;
  /** A right-click, a pen's barrel button, or a finger held still. Screen pixels within the canvas. */
  readonly menu: (point: Point, clientX: number, clientY: number) => void;
  /** Whether a plain press moves the view instead of doing anything to the painting. */
  readonly panning: () => boolean;
  /** Whether a brush is in hand, so a drag with the right button can change its size. */
  readonly canResizeBrush: () => boolean;
  /** Screen pixels within the canvas. The drag has started, and `point` is where it was pressed. */
  readonly sizeBegin: (point: Point) => void;
  readonly sizeMove: (point: Point) => void;
  readonly sizeEnd: () => void;
}

/**
 * A second finger this soon after the first means a gesture, not a stroke with a resting palm. These
 * timings use when the event happened, so a busy page cannot turn a quick tap into a slow one.
 */
const GESTURE_WINDOW_MS = 300;
const MINIMUM_PEN_PRESSURE = 0.02;
/** Fingers down and up this quickly, without moving, are a tap. */
const TAP_MS = 350;
const TAP_SLOP_PX = 12;
const LONG_PRESS_MS = 550;
/** How far, in screen pixels, the pen moves before full stabilization moves the brush. */
const MAXIMUM_STABILIZER_RADIUS = 48;
/** A right-button press stays a click, which opens the menu, until the pointer travels this far. */
const SIZE_DRAG_SLOP_PX = 6;
/** Windows reports the context menu as the button comes up, just after the press was handled. */
const CONTEXT_MENU_ECHO_MS = 500;

interface FingerTap {
  readonly started: number;
  readonly starts: Map<number, Point>;
  moved: boolean;
}

interface Gesture {
  readonly first: number;
  readonly second: number;
  center: Point;
  distance: number;
  angle: number;
}

/**
 * Turns Pointer Events into strokes and navigation. A pen always draws and, once seen, fingers only
 * navigate. Without a pen one finger draws, and two navigate.
 */
export class PointerInput {
  readonly #element: HTMLElement;
  readonly #handlers: InputHandlers;
  readonly #touches = new Map<number, Point>();
  #strokePointer: number | null = null;
  #strokeStarted = 0;
  #strokeIsTouch = false;
  #panPointer: number | null = null;
  #panLast: Point = { x: 0, y: 0 };
  #gesture: Gesture | null = null;
  #tap: FingerTap | null = null;
  #penSeen = false;
  #longPress: ReturnType<typeof setTimeout> | null = null;
  #stabilizer: Stabilizer | null = null;
  #penPoint: Point = { x: 0, y: 0 };
  #penPressure = 1;
  #sizePointer: number | null = null;
  #sizeStart: Point = { x: 0, y: 0 };
  #sizeDragging = false;
  #sizeMenuAt = -Infinity;
  /** The next press on the canvas sets the brush size instead of painting. */
  sizeArmed = false;
  spaceHeld = false;
  /** Read by whoever handles a press. Screen pixels, from the most recent pointer event. */
  position: Point = { x: 0, y: 0 };
  pointerType = "mouse";
  shift = false;
  alt = false;
  /** From 0 to 1. Read at the start of each stroke. */
  stabilization = 0;

  constructor(element: HTMLElement, handlers: InputHandlers) {
    this.#element = element;
    this.#handlers = handlers;
    element.addEventListener("pointerdown", this.#onDown);
    element.addEventListener("pointermove", this.#onMove);
    element.addEventListener("pointerup", this.#onUp);
    element.addEventListener("pointercancel", this.#onCancel);
    element.addEventListener("lostpointercapture", this.#onLostCapture);
    element.addEventListener("wheel", this.#onWheel, { passive: false });
    element.addEventListener("contextmenu", this.#onContextMenu);
  }

  #point(event: MouseEvent): Point {
    const bounds = this.#element.getBoundingClientRect();
    return { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
  }

  #sample(event: PointerEvent, bounds: DOMRect): Sample {
    this.#penPoint = { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
    // Only a pen reports real pressure, and some pens report zero on first contact.
    this.#penPressure =
      event.pointerType === "pen" ? Math.max(MINIMUM_PEN_PRESSURE, event.pressure) : 1;
    const brush = this.#stabilizer?.follow(this.#penPoint) ?? this.#penPoint;
    const view = this.#handlers.view();
    const point = screenToDocument(view, brush);
    if (event.pointerType !== "pen") return { x: point.x, y: point.y, pressure: this.#penPressure };
    const { tilt, azimuth } = penLean(event);
    // A leaning pen leans the same way on the paper however the view has been turned.
    return {
      x: point.x,
      y: point.y,
      pressure: this.#penPressure,
      tilt,
      azimuth:
        view.mirrored === true ? Math.PI - (azimuth - view.rotation) : azimuth - view.rotation,
    };
  }

  #samples(event: PointerEvent): Sample[] {
    const bounds = this.#element.getBoundingClientRect();
    const coalesced = event.getCoalescedEvents?.() ?? [];
    const events = coalesced.length > 0 ? coalesced : [event];
    return events.map((item) => this.#sample(item, bounds));
  }

  #note(event: PointerEvent): void {
    this.position = this.#point(event);
    this.pointerType = event.pointerType;
    this.shift = event.shiftKey;
    this.alt = event.altKey;
  }

  #onDown = (event: PointerEvent): void => {
    this.#note(event);
    this.#element.focus({ preventScroll: true });
    if (
      this.#strokePointer === null &&
      this.#sizePointer === null &&
      this.sizeArmed &&
      this.#touches.size === 0 &&
      (event.pointerType === "touch" || event.button === 0)
    ) {
      this.#beginSize(event, true);
      return;
    }
    if (event.pointerType === "touch") {
      if (this.#sizePointer === null) this.#touchDown(event);
      return;
    }
    if (this.#strokePointer !== null || this.#sizePointer !== null) return;
    if (event.pointerType === "pen") {
      this.#penSeen = true;
      this.#tap = null;
    }
    const panning =
      event.button === 1 || (event.button === 0 && (this.spaceHeld || this.#handlers.panning()));
    if (panning) {
      this.#panPointer = event.pointerId;
      this.#panLast = this.#point(event);
      this.#element.setPointerCapture(event.pointerId);
      return;
    }
    const eraser = event.button === 5 || (event.buttons & 32) !== 0;
    if (event.button === 0 || eraser) this.#beginStroke(event, eraser, false);
    else if (event.button === 2 && this.#handlers.canResizeBrush()) this.#beginSize(event, false);
  };

  /** Armed, the press itself starts the drag. A right press has to travel first to be one. */
  #beginSize(event: PointerEvent, immediately: boolean): void {
    this.#sizePointer = event.pointerId;
    this.#sizeStart = this.#point(event);
    this.#sizeDragging = immediately;
    this.#element.setPointerCapture(event.pointerId);
    if (immediately) this.#handlers.sizeBegin(this.#sizeStart);
  }

  #touchDown(event: PointerEvent): void {
    const point = this.#point(event);
    this.#touches.set(event.pointerId, point);
    if (this.#touches.size === 1) {
      this.#tap = { started: event.timeStamp, starts: new Map(), moved: false };
      this.#armLongPress(event);
    } else this.#cancelLongPress();
    this.#tap?.starts.set(event.pointerId, point);
    // A palm resting on the screen while the pen draws must never undo anything.
    if (this.#strokePointer !== null && !this.#strokeIsTouch) {
      if (this.#tap !== null) this.#tap.moved = true;
      return;
    }

    if (this.#touches.size === 1) {
      if (this.#penSeen || this.#handlers.panning()) {
        this.#panPointer = event.pointerId;
        this.#panLast = point;
        this.#element.setPointerCapture(event.pointerId);
      } else {
        this.#beginStroke(event, false, true);
      }
      return;
    }
    if (this.#strokePointer !== null) {
      if (event.timeStamp - this.#strokeStarted > GESTURE_WINDOW_MS) {
        if (this.#tap !== null) this.#tap.moved = true;
        return;
      }
      this.#strokePointer = null;
      this.#handlers.strokeCancel();
    }
    this.#panPointer = null;
    if (this.#gesture === null) this.#startGesture(event.pointerId);
  }

  #startGesture(second: number): void {
    const first = [...this.#touches.keys()].find((id) => id !== second);
    if (first === undefined) return;
    const a = this.#touches.get(first) as Point;
    const b = this.#touches.get(second) as Point;
    this.#element.setPointerCapture(second);
    this.#gesture = {
      first,
      second,
      center: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
      distance: Math.max(1, Math.hypot(b.x - a.x, b.y - a.y)),
      angle: Math.atan2(b.y - a.y, b.x - a.x),
    };
  }

  #beginStroke(event: PointerEvent, erase: boolean, touch: boolean): void {
    if (!this.#handlers.strokeBegin(erase)) return;
    this.#strokePointer = event.pointerId;
    this.#strokeStarted = event.timeStamp;
    this.#strokeIsTouch = touch;
    this.#stabilizer =
      this.stabilization > 0
        ? new Stabilizer(this.stabilization * MAXIMUM_STABILIZER_RADIUS)
        : null;
    this.#element.setPointerCapture(event.pointerId);
    this.#handlers.strokeSamples(this.#samples(event));
  }

  #onMove = (event: PointerEvent): void => {
    this.#note(event);
    if (event.pointerId === this.#sizePointer) {
      const point = this.#point(event);
      if (!this.#sizeDragging) {
        const travel = Math.hypot(point.x - this.#sizeStart.x, point.y - this.#sizeStart.y);
        if (travel < SIZE_DRAG_SLOP_PX) return;
        this.#sizeDragging = true;
        this.#handlers.sizeBegin(this.#sizeStart);
      }
      this.#handlers.sizeMove(point);
      return;
    }
    if (event.pointerType === "touch" && this.#touches.has(event.pointerId)) {
      const point = this.#point(event);
      this.#touches.set(event.pointerId, point);
      const start = this.#tap?.starts.get(event.pointerId);
      if (
        this.#tap !== null &&
        start !== undefined &&
        Math.hypot(point.x - start.x, point.y - start.y) > TAP_SLOP_PX
      ) {
        this.#tap.moved = true;
        this.#cancelLongPress();
      }
    }
    if (event.pointerId === this.#strokePointer) {
      this.#handlers.strokeSamples(this.#samples(event));
    } else if (event.pointerId === this.#panPointer) {
      const point = this.#point(event);
      const { x, y } = this.#handlers.view();
      this.#handlers.setView({
        ...this.#handlers.view(),
        x: x + point.x - this.#panLast.x,
        y: y + point.y - this.#panLast.y,
      });
      this.#panLast = point;
    } else if (this.#gesture !== null) {
      this.#updateGesture(this.#gesture, event.pointerId);
    } else if (event.pointerType !== "touch") {
      this.#handlers.hover(this.position);
    }
  };

  #updateGesture(gesture: Gesture, moved: number): void {
    if (moved !== gesture.first && moved !== gesture.second) return;
    const a = this.#touches.get(gesture.first);
    const b = this.#touches.get(gesture.second);
    if (a === undefined || b === undefined) return;
    const center = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    const distance = Math.max(1, Math.hypot(b.x - a.x, b.y - a.y));
    const angle = Math.atan2(b.y - a.y, b.x - a.x);
    this.#handlers.setView(
      transformAbout(
        this.#handlers.view(),
        gesture.center,
        distance / gesture.distance,
        angle - gesture.angle,
        { x: center.x - gesture.center.x, y: center.y - gesture.center.y },
      ),
    );
    gesture.center = center;
    gesture.distance = distance;
    gesture.angle = angle;
  }

  #onUp = (event: PointerEvent): void => {
    this.#release(event, false);
  };

  #onCancel = (event: PointerEvent): void => {
    this.#release(event, event.pointerType === "touch");
  };

  #onLostCapture = (event: PointerEvent): void => {
    this.#release(event, false);
  };

  /** Two fingers tapped undo, and three redo, so the drawing hand never has to leave the paper. */
  #finishTap(endedAt: number): void {
    const tap = this.#tap;
    this.#tap = null;
    if (tap === null || tap.moved || endedAt - tap.started > TAP_MS) return;
    if (tap.starts.size === 2) this.#handlers.undo();
    else if (tap.starts.size === 3) this.#handlers.redo();
  }

  /** A finger held still opens the menu, and the dot it started is not a mark anyone meant. */
  #armLongPress(event: PointerEvent): void {
    this.#cancelLongPress();
    const point = this.#point(event);
    const { clientX, clientY, pointerId } = event;
    this.#longPress = setTimeout(() => {
      this.#longPress = null;
      if (this.#tap?.moved !== false || this.#touches.size !== 1) return;
      this.#tap = null;
      if (this.#strokePointer === pointerId) {
        this.#strokePointer = null;
        this.#handlers.strokeCancel();
      }
      this.#panPointer = null;
      this.#handlers.menu(point, clientX, clientY);
    }, LONG_PRESS_MS);
  }

  #cancelLongPress(): void {
    if (this.#longPress !== null) clearTimeout(this.#longPress);
    this.#longPress = null;
  }

  /**
   * Touch has its own long press above, since a browser's would fire on any resting finger. Windows
   * also reports a pen held still as a right-click, which must not interrupt the stroke it is part of.
   */
  #onContextMenu = (event: MouseEvent): void => {
    event.preventDefault();
    if ("pointerType" in event && event.pointerType === "touch") return;
    if (this.#strokePointer !== null || this.#panPointer !== null) return;
    // A press that could still become a size drag decides when it comes back up.
    if (this.#sizePointer !== null) return;
    if (event.timeStamp - this.#sizeMenuAt < CONTEXT_MENU_ECHO_MS) return;
    this.#handlers.menu(this.#point(event), event.clientX, event.clientY);
  };

  #release(event: PointerEvent, cancel: boolean): void {
    if (event.pointerId === this.#sizePointer) {
      const dragged = this.#sizeDragging;
      this.#sizePointer = null;
      this.#sizeDragging = false;
      this.#sizeMenuAt = event.timeStamp;
      if (dragged) this.#handlers.sizeEnd();
      else if (!cancel) this.#handlers.menu(this.#point(event), event.clientX, event.clientY);
      return;
    }
    this.#cancelLongPress();
    const hadTouch = this.#touches.delete(event.pointerId);
    if (hadTouch && this.#touches.size === 0) this.#finishTap(event.timeStamp);
    if (event.pointerId === this.#strokePointer) {
      this.#strokePointer = null;
      if (cancel) this.#handlers.strokeCancel();
      else {
        // A stabilized brush trails the pen, and the line should still end where the pen lifted.
        if (this.#stabilizer !== null) {
          const end = screenToDocument(this.#handlers.view(), this.#penPoint);
          this.#handlers.strokeSamples([{ ...end, pressure: this.#penPressure }]);
        }
        this.#handlers.strokeEnd();
      }
    }
    if (event.pointerId === this.#panPointer) this.#panPointer = null;
    const gesture = this.#gesture;
    if (
      gesture !== null &&
      (event.pointerId === gesture.first || event.pointerId === gesture.second)
    ) {
      this.#gesture = null;
    }
  }

  #onWheel = (event: WheelEvent): void => {
    event.preventDefault();
    const point = this.#point(event);
    const view = this.#handlers.view();
    if (event.shiftKey) {
      const amount = event.deltaY === 0 ? event.deltaX : event.deltaY;
      this.#handlers.setView(transformAbout(view, point, 1, amount * 0.002));
      return;
    }
    const speed = event.ctrlKey ? 0.01 : 0.0015;
    this.#handlers.setView(transformAbout(view, point, Math.exp(-event.deltaY * speed), 0));
  };
}
