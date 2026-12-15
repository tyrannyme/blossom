import { packBase, decodeChunk, type LoggedEdit } from "../engine/edit-log";
import { unionRect, intersectRect, type Rect } from "../engine/geometry";
import { Painting } from "../engine/painting";
import {
  frameFit,
  frameSize,
  planTimelapse,
  historyWeight,
  TIMELAPSE_FPS,
  TIMELAPSE_HOLD_SECONDS,
} from "../engine/timelapse";
import { replayHistory, type HistoryInfo } from "./history";
import { Presenter } from "./presenter";
import { Library } from "./storage";

/** Runs apart from the painting, so a long export never gets in the way of the brush. */

interface ExportJob {
  readonly job: "export";
  readonly paintingId: string;
  readonly seconds: number | null;
}

interface FilmstripJob {
  readonly job: "filmstrip";
  readonly paintingId: string;
  readonly frames: number;
}

interface CollapseJob {
  readonly job: "collapse";
  readonly paintingId: string;
}

class TimelapseError extends Error {}

function post(message: object, transfer: Transferable[] = []): void {
  (self as unknown as Worker).postMessage(message, transfer);
}

/** One context for a whole job. A painting's size can change during it, and contexts are scarce. */
function createContext(): WebGL2RenderingContext {
  const gl = new OffscreenCanvas(1, 1).getContext("webgl2", {
    alpha: false,
    antialias: false,
    depth: false,
    stencil: false,
  });
  if (gl === null) throw new TimelapseError("This browser cannot make videos.");
  return gl;
}

function flatten(pixels: Uint8ClampedArray): void {
  // Video has no transparency, and a transparent painting is what it looks like on white.
  for (let at = 0; at < pixels.length; at += 4) {
    const under = 255 - (pixels[at + 3] as number);
    if (under === 0) continue;
    pixels[at] = (pixels[at] as number) + under;
    pixels[at + 1] = (pixels[at + 1] as number) + under;
    pixels[at + 2] = (pixels[at + 2] as number) + under;
    pixels[at + 3] = 255;
  }
}

/**
 * A video is one size, so it takes the shape of the painting as it ended, which is what the artist
 * has been making all along. If the painting was a different shape earlier, those parts are shown
 * whole, centered in the frame on the workspace's neutral field, so the crop or the added space can
 * be seen happening.
 */
async function exportVideo({ seconds: wanted, paintingId }: ExportJob): Promise<void> {
  const library = await Library.open();
  const store = library.store(paintingId);
  const info = (await store.historyGet("meta")) as HistoryInfo | undefined;
  if (info === undefined || info.edits === 0) {
    throw new TimelapseError("Nothing has been recorded yet.");
  }
  const media = await import("mediabunny");
  const entry = (await library.list()).find((candidate) => candidate.id === paintingId);

  const weight = historyWeight(info.samples, info.edits, info.strokes);
  const plan = planTimelapse(weight, info.strokes, wanted);
  const unitsPerFrame = weight / plan.frames;

  const gl = createContext();
  let presenter: Presenter | null = null;
  let surface: OffscreenCanvasRenderingContext2D | null = null;
  let size = { width: 2, height: 2 };
  let source: InstanceType<typeof media.CanvasSource> | null = null;
  let output: InstanceType<typeof media.Output> | null = null;
  let target: InstanceType<typeof media.BufferTarget> | null = null;
  let codec: "avc" | "vp9" = "avc";
  let dirty: Rect | null = null;
  let progress = 0;
  let nextFrame = 0;
  let timestamp = 0;
  let frames = 0;
  const frameSeconds = 1 / TIMELAPSE_FPS;

  const emit = async (painting: Painting, duration: number) => {
    if (presenter === null || surface === null || source === null) return;
    const area = dirty === null ? null : intersectRect(dirty, painting.bounds);
    dirty = null;
    if (area !== null) presenter.compose(area, painting.compositeStack(false), painting.paper);
    const fit = frameFit(painting.width, painting.height, size.width, size.height);
    const pixels = presenter.readFrame(size.width, size.height, fit);
    flatten(pixels);
    surface.putImageData(new ImageData(pixels, size.width, size.height), 0, 0);
    await source.add(timestamp, duration);
    timestamp += duration;
    frames += 1;
    post({ type: "progress", value: Math.min(0.99, frames / (plan.frames + 1)) });
  };

  const present = (painting: Painting) => {
    presenter?.dispose();
    const active = new Presenter(gl, painting.width, painting.height);
    presenter = active;
    dirty = painting.bounds;
    painting.onTileWrite = (tile, area) => active.noteTileWrite(tile, area);
  };

  const setup = async (painting: Painting) => {
    size = frameSize(entry?.width ?? painting.width, entry?.height ?? painting.height);
    if (await media.canEncodeVideo("avc", size)) codec = "avc";
    else if (await media.canEncodeVideo("vp9", size)) codec = "vp9";
    else throw new TimelapseError("This browser cannot make videos.");
    const canvas = new OffscreenCanvas(size.width, size.height);
    surface = canvas.getContext("2d");
    if (surface === null) throw new TimelapseError("This browser cannot make videos.");
    target = new media.BufferTarget();
    output = new media.Output({
      format: codec === "avc" ? new media.Mp4OutputFormat() : new media.WebMOutputFormat(),
      target,
    });
    source = new media.CanvasSource(canvas, { codec, bitrate: media.QUALITY_HIGH });
    output.addVideoTrack(source, { frameRate: TIMELAPSE_FPS });
    await output.start();
    present(painting);
  };

  let ready: Promise<void> = Promise.resolve();
  await replayHistory(store, {
    onReady: (painting) => {
      ready = setup(painting);
    },
    onRebase: (painting) => {
      ready = ready.then(() => present(painting));
    },
    onStep: async (painting, changed, stepWeight) => {
      await ready;
      dirty = unionRect(dirty, changed);
      progress += stepWeight;
      if (progress >= nextFrame) {
        // A frame can stand for several steps, and a big one is never shown twice.
        nextFrame = Math.max(nextFrame + unitsPerFrame, progress);
        await emit(painting, frameSeconds);
      }
    },
  });
  await ready;

  // The last thing shown is always the real painting, whatever a replay made of it.
  const finalSnapshot = await store.load();
  if (finalSnapshot !== null && presenter !== null) {
    const finished = Painting.fromSnapshot(finalSnapshot);
    present(finished);
    await emit(finished, TIMELAPSE_HOLD_SECONDS);
  }

  if (source === null || output === null || target === null) {
    throw new TimelapseError("The video could not be finished.");
  }
  (source as InstanceType<typeof media.CanvasSource>).close();
  await (output as InstanceType<typeof media.Output>).finalize();
  const bytes = (target as InstanceType<typeof media.BufferTarget>).buffer;
  if (bytes === null) throw new TimelapseError("The video could not be finished.");
  post(
    {
      type: "done",
      bytes,
      mime: codec === "avc" ? "video/mp4" : "video/webm",
      extension: codec === "avc" ? "mp4" : "webm",
    },
    [bytes],
  );
}

const FILM_BOX = 480;

/** Pictures of the painting at even steps through its making, sent as each one is ready. */
async function filmstrip({ paintingId, frames }: FilmstripJob): Promise<void> {
  const store = (await Library.open()).store(paintingId);
  const info = (await store.historyGet("meta")) as HistoryInfo | undefined;
  if (info === undefined || info.edits === 0) {
    post({ type: "film.done" });
    return;
  }
  const step = historyWeight(info.samples, info.edits, info.strokes) / frames;
  const gl = createContext();
  let presenter: Presenter | null = null;
  let dirty: Rect | null = null;
  let progress = 0;
  let next = step;
  let index = 0;
  const bind = (painting: Painting) => {
    presenter?.dispose();
    const active = new Presenter(gl, painting.width, painting.height);
    presenter = active;
    dirty = painting.bounds;
    painting.onTileWrite = (tile, area) => active.noteTileWrite(tile, area);
  };
  const shoot = async (painting: Painting) => {
    const active = presenter as Presenter | null;
    if (active === null) return;
    const area = dirty === null ? null : intersectRect(dirty, painting.bounds);
    dirty = null;
    if (area !== null) active.compose(area, painting.compositeStack(false), painting.paper);
    const { width, height, pixels } = active.readThumbnail(FILM_BOX);
    flatten(pixels);
    const canvas = new OffscreenCanvas(width, height);
    canvas.getContext("2d")?.putImageData(new ImageData(pixels, width, height), 0, 0);
    const png = await (await canvas.convertToBlob({ type: "image/png" })).arrayBuffer();
    post({ type: "film.frame", index, png }, [png]);
    index += 1;
  };
  const last = await replayHistory(store, {
    onReady: bind,
    onRebase: bind,
    onStep: async (painting, changed, weight) => {
      dirty = unionRect(dirty, changed);
      progress += weight;
      if (progress >= next && index < frames - 1) {
        next = Math.max(next + step, progress);
        await shoot(painting);
      }
    },
  });
  if (last !== null) await shoot(last);
  post({ type: "film.done" });
}

/** Repaints the older half of a log into one starting image, so the rest can be let go. */
async function collapse({ paintingId }: CollapseJob): Promise<void> {
  const store = (await Library.open()).store(paintingId);
  const meta = (await store.historyGet("meta")) as
    | { log?: string; first: number; next: number; nextBlob: number }
    | undefined;
  if (meta === undefined || meta.next - meta.first < 2) {
    post({ type: "collapsed", result: null });
    return;
  }
  const cut = meta.first + Math.floor((meta.next - meta.first) / 2);
  const kept = await replayHistory(store, { stopBefore: cut });
  if (kept === null) {
    post({ type: "collapsed", result: null });
    return;
  }
  let firstBlob = meta.nextBlob;
  let strokes = 0;
  let samples = 0;
  let edits = 0;
  let logBytes = 0;
  const count = (edit: LoggedEdit) => {
    edits += 1;
    if (edit.type === "stroke") {
      strokes += 1;
      samples += edit.sampleCount ?? 0;
    }
  };
  for (let index = meta.first; index < cut; index += 1) {
    const packed = (await store.historyGet(`chunk:${index}`)) as ArrayBuffer | undefined;
    if (packed === undefined) continue;
    logBytes += packed.byteLength;
    decodeChunk(new Uint8Array(packed)).forEach(count);
  }
  for (let index = cut; index < meta.next; index += 1) {
    const packed = (await store.historyGet(`chunk:${index}`)) as ArrayBuffer | undefined;
    if (packed === undefined) continue;
    for (const edit of decodeChunk(new Uint8Array(packed))) {
      if (edit.type === "raster" || edit.type === "accept" || edit.type === "rebase") {
        firstBlob = Math.min(firstBlob, edit.blob);
      }
    }
  }
  const base = packBase(kept).slice().buffer as ArrayBuffer;
  post(
    {
      type: "collapsed",
      result: { log: meta.log, cut, base, firstBlob, strokes, samples, edits, logBytes },
    },
    [base],
  );
}

self.onmessage = (event: MessageEvent<ExportJob | CollapseJob | FilmstripJob>) => {
  const job = event.data;
  const run =
    job.job === "export"
      ? exportVideo(job)
      : job.job === "collapse"
        ? collapse(job)
        : filmstrip(job);
  run.catch((error: unknown) => {
    console.error(error);
    post({
      type: "failed",
      message: error instanceof TimelapseError ? error.message : "Could not make that video.",
    });
  });
};
