/** Videos are this size at most, which plays well anywhere. */
export const TIMELAPSE_SIDE = 1080;
export const TIMELAPSE_FPS = 30;
/** The finished painting stays up at the end, so it can be looked at. */
export const TIMELAPSE_HOLD_SECONDS = 2;
/** "All" plays the whole session, up to this long. */
const LONGEST_VIDEO_SECONDS = 300;
/** Never slower than the pen moved, at a typical 180 samples a second. */
const SAMPLES_PER_FRAME = 6;
/** Measured on a 5700X-class desktop, rounded up, so that an estimate is rarely too hopeful. */
const SECONDS_PER_STROKE = 0.006;
const SECONDS_PER_FRAME = 0.02;

/** Video encoders only accept even sizes. */
export function frameSize(
  documentWidth: number,
  documentHeight: number,
): { readonly width: number; readonly height: number } {
  const scale = Math.min(1, TIMELAPSE_SIDE / Math.max(documentWidth, documentHeight));
  const even = (side: number) => Math.max(2, Math.round((side * scale) / 2) * 2);
  return { width: even(documentWidth), height: even(documentHeight) };
}

/** Where a painting of this size goes in a frame made for another. Centered, and never stretched. */
export function frameFit(
  documentWidth: number,
  documentHeight: number,
  frameWidth: number,
  frameHeight: number,
): { readonly x: number; readonly y: number; readonly width: number; readonly height: number } {
  const own = frameSize(documentWidth, documentHeight);
  if (own.width === frameWidth && own.height === frameHeight) {
    return { x: 0, y: 0, width: frameWidth, height: frameHeight };
  }
  const scale = Math.min(frameWidth / documentWidth, frameHeight / documentHeight);
  const width = Math.round(documentWidth * scale);
  const height = Math.round(documentHeight * scale);
  return {
    x: Math.round((frameWidth - width) / 2),
    y: Math.round((frameHeight - height) / 2),
    width,
    height,
  };
}

export interface TimelapsePlan {
  readonly frames: number;
  /** The length of the video, including the hold on the finished painting. */
  readonly seconds: number;
  /** A rough idea of how long making it will take. */
  readonly exportSeconds: number;
}

/** `weight` is the amount of painting to show, and null `wantedSeconds` means all of it. */
export function planTimelapse(
  weight: number,
  strokes: number,
  wantedSeconds: number | null,
): TimelapsePlan {
  const wanted = (wantedSeconds ?? LONGEST_VIDEO_SECONDS) * TIMELAPSE_FPS;
  const frames = Math.max(1, Math.floor(Math.min(wanted, weight / SAMPLES_PER_FRAME)));
  return {
    frames,
    seconds: frames / TIMELAPSE_FPS + TIMELAPSE_HOLD_SECONDS,
    exportSeconds: strokes * SECONDS_PER_STROKE + frames * SECONDS_PER_FRAME,
  };
}

/** How much painting a log holds, for spreading frames over it. */
export function historyWeight(samples: number, edits: number, strokes: number): number {
  return samples + (edits - strokes) * EDIT_WEIGHT;
}

/** A non-stroke edit counts as this many pen samples when spreading frames over a session. */
export const EDIT_WEIGHT = 40;
