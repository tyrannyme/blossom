import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

import type { Page } from "@playwright/test";

import { ask, settle } from "../e2e/helpers";

const LABEL = process.env.BENCH_LABEL ?? "working";
export const REPEAT = Number(process.env.BENCH_REPEAT ?? 5);

interface Timing {
  readonly name: string;
  /** What an artist is doing when this runs. */
  readonly what: string;
  readonly medianMs: number;
  readonly worstMs: number;
  readonly samples: number;
  readonly fingerprint?: string;
}

const timings: Timing[] = [];

export function record(
  name: string,
  what: string,
  samples: readonly number[],
  fingerprint?: string,
): void {
  const sorted = [...samples].sort((a, b) => a - b);
  const medianMs = sorted[Math.floor(sorted.length / 2)] ?? 0;
  // The slowest one in twenty, which is what a dropped frame feels like.
  const worstMs = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] ?? 0;
  timings.push({ name, what, medianMs, worstMs, samples: sorted.length, fingerprint });
  console.log(
    `${name.padEnd(30)} ${medianMs.toFixed(2).padStart(9)} ms   worst ${worstMs.toFixed(2).padStart(9)} ms   (${sorted.length})`,
  );
}

/** Eight layers, each crossed by broad translucent bands, as in the engine benchmark. */
export async function paintFixture(page: Page, layers = 8, side = 2048): Promise<void> {
  await page.evaluate(
    ([count, size]) => {
      const { studio } = window;
      for (let layer = 0; layer < (count as number); layer += 1) {
        if (layer > 0) studio.addLayer();
        studio.client.send({
          type: "stroke.begin",
          settings: {
            tool: "paint",
            brush: "ink",
            color: [layer * 30, 80, 200 - layer * 20],
            size: 400,
            opacity: 0.7,
          },
        });
        for (let row = 0; row * 180 < (size as number) + 200; row += 1) {
          studio.client.send({
            type: "stroke.samples",
            samples: [
              { x: 0, y: row * 180, pressure: 1 },
              { x: size as number, y: row * 180 + 90, pressure: 1 },
            ],
          });
        }
        studio.client.send({ type: "stroke.end" });
      }
    },
    [layers, side],
  );
  await settle(page);
  await ask(page, "debug.screen", { x: 5, y: 5 });
}

/** One pointer event at a time, each timed from being sent to its pixels being on the GPU. */
export async function strokeEvents(
  page: Page,
  brush: string,
  size: number,
  tool: "paint" | "erase" = "paint",
): Promise<number[]> {
  return page.evaluate(
    async ([id, width, kind]) => {
      const { studio } = window;
      const { width: side } = studio.store.get();
      const scale = side / 2048;
      const profile = studio.brushById(id as string).profile;
      studio.client.send({
        type: "stroke.begin",
        settings: {
          tool: kind as "paint" | "erase",
          brush: id as string,
          color: [200, 60, 90],
          size: width as number,
          opacity: 0.8,
          profile,
        },
      });
      const times: number[] = [];
      const count = 240;
      for (let at = 0; at < count; at += 4) {
        const samples = [];
        for (let index = at; index < at + 4; index += 1) {
          const t = index / (count - 1);
          samples.push({
            x: (300 + 1300 * t + Math.sin(t * 9) * 160) * scale,
            y: (700 + 500 * t + Math.cos(t * 7) * 260) * scale,
            pressure: 0.15 + 0.85 * Math.abs(Math.sin(t * 5)),
          });
        }
        const started = performance.now();
        studio.client.send({ type: "stroke.samples", samples });
        await studio.client.request("debug.screen", { x: 5, y: 5 });
        times.push(performance.now() - started);
      }
      studio.client.send({ type: "stroke.end" });
      await studio.client.request("debug.screen", { x: 5, y: 5 });
      studio.client.send({ type: "undo" });
      await studio.client.request("debug.screen", { x: 5, y: 5 });
      return times;
    },
    [brush, size, tool] as const,
  );
}

export function writeResults(renderer: string, bytes?: number): void {
  const target = resolve(process.env.BENCH_OUT ?? "bench/results", `browser-${LABEL}.json`);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(
    target,
    `${JSON.stringify({ label: LABEL, renderer, firstVisitBytes: bytes, results: timings }, null, 2)}\n`,
  );
}
