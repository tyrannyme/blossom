import { test, type Page } from "@playwright/test";

import { ask, openStudio } from "../e2e/helpers";
import { paintFixture, record, REPEAT, strokeEvents, writeResults } from "./browser";

/**
 * Times the whole app in a real browser on a real GPU: a pointer event until its pixels are on the
 * screen, the bucket, a layer being dragged, saving, and opening. Each wait ends when the GPU has
 * actually finished, which `debug.screen` forces by reading a pixel back.
 *
 * It drives the worker with the same commands the interface sends, so it runs against any build:
 *
 *   BENCH_LABEL=main BENCH_DIST=/path/to/dist-e2e pnpm bench:browser
 */

/** Sends one command and waits until the screen shows it. */
function timed(page: Page, command: unknown, after: unknown = null): Promise<number> {
  return page.evaluate(
    async ([toSend, toUndo]) => {
      const { client } = window.studio;
      const started = performance.now();
      client.send(toSend as never);
      await client.request("debug.screen", { x: 5, y: 5 });
      const elapsed = performance.now() - started;
      if (toUndo !== null) {
        client.send(toUndo as never);
        await client.request("debug.screen", { x: 5, y: 5 });
      }
      return elapsed;
    },
    [command, after],
  );
}

async function repeat(times: number, action: () => Promise<number>): Promise<number[]> {
  const out: number[] = [];
  for (let pass = 0; pass < times; pass += 1) out.push(await action());
  return out;
}

const BUCKET = { color: [20, 140, 90], opacity: 1, tolerance: 24, expand: 1 } as const;
const topLayer = (page: Page) =>
  page.evaluate(() => window.studio.store.get().activeLayerId as number);

test("times the app on a real GPU", async ({ page, browser }) => {
  test.setTimeout(1_800_000);
  if (process.env.BENCH_PROBE !== undefined) {
    page.on("console", (message) => {
      if (message.text().startsWith("[prof]")) console.log(`      ${message.text()}`);
    });
  }
  await openStudio(page, { key: false });
  const renderer = (await ask(page, "debug.bench", {})).renderer;
  console.log(`renderer: ${renderer}`);
  await paintFixture(page);
  const top = await topLayer(page);

  for (const [brush, size, what] of [
    ["ink", 30, "A pen sample to pixels on screen, inking at 30 px"],
    ["soft", 400, "A pen sample to pixels on screen, airbrushing at 400 px"],
    ["wash", 250, "A pen sample to pixels on screen, a 250 px watercolor wash"],
    ["bristle", 160, "A pen sample to pixels on screen, a 160 px dry brush"],
  ] as const) {
    const samples: number[] = [];
    for (let pass = 0; pass < REPEAT; pass += 1) {
      samples.push(...(await strokeEvents(page, brush, size)));
    }
    record(`paint/${brush}-${size}`, what, samples);
  }
  {
    const samples: number[] = [];
    for (let pass = 0; pass < REPEAT; pass += 1) {
      samples.push(...(await strokeEvents(page, "soft", 200, "erase")));
    }
    record("paint/eraser-200", "A pen sample to pixels on screen, erasing at 200 px", samples);
  }

  // The first fill after anything else has read the painting, and then the ones that follow it.
  const fill = { type: "fill", x: 1000, y: 1000, ...BUCKET, allLayers: true };
  const fills = await repeat(REPEAT + 1, () => timed(page, fill, { type: "undo" }));
  record("bucket/all-layers-first", "The first bucket fill reading every layer", fills.slice(0, 1));
  record("bucket/all-layers", "A bucket fill reading every layer", fills.slice(1));
  record(
    "bucket/one-layer",
    "A bucket fill reading one layer",
    await repeat(REPEAT, () => timed(page, { ...fill, allLayers: false }, { type: "undo" })),
  );
  record(
    "select/magic-wand",
    "A magic wand pick across every layer",
    await repeat(REPEAT, () =>
      timed(
        page,
        {
          type: "selection.wand",
          x: 1000,
          y: 1000,
          tolerance: 32,
          contiguous: true,
          allLayers: true,
          mode: "new",
        },
        { type: "selection.deselect" },
      ),
    ),
  );

  record(
    "layers/opacity-drag",
    "One step of dragging a layer's opacity",
    await page.evaluate(async (id) => {
      const { client } = window.studio;
      const times: number[] = [];
      for (let step = 0; step < 40; step += 1) {
        const started = performance.now();
        client.send({
          type: "layer.field",
          id,
          change: { field: "opacity", value: 1 - step / 80 },
          gesture: 7,
        });
        await client.request("debug.screen", { x: 5, y: 5 });
        times.push(performance.now() - started);
      }
      client.send({ type: "undo" });
      await client.request("debug.screen", { x: 5, y: 5 });
      return times;
    }, top),
  );

  for (const [name, what, turn] of [
    ["transform/move", "One frame of dragging a layer to a new place", false],
    ["transform/rotate", "One frame of dragging a layer turned and scaled", true],
  ] as const) {
    record(
      name,
      what,
      await page.evaluate(async (rotate) => {
        const { client } = window.studio;
        await client.request("transform.begin", {});
        const times: number[] = [];
        for (let step = 1; step <= 30; step += 1) {
          const angle = rotate ? step * 0.02 : 0;
          const scale = rotate ? 1 - step * 0.005 : 1;
          const cos = Math.cos(angle) * scale;
          const sin = Math.sin(angle) * scale;
          const matrix = rotate
            ? {
                a: cos,
                b: sin,
                c: -sin,
                d: cos,
                e: 1024 - 1024 * cos + 1024 * sin,
                f: 1024 - 1024 * sin - 1024 * cos,
              }
            : { a: 1, b: 0, c: 0, d: 1, e: step * 7, f: step * 3 };
          const started = performance.now();
          client.send({ type: "transform.update", matrix });
          await client.request("debug.screen", { x: 5, y: 5 });
          times.push(performance.now() - started);
        }
        client.send({ type: "transform.cancel" });
        await client.request("debug.screen", { x: 5, y: 5 });
        return times;
      }, turn),
    );
  }

  record(
    "adjust/blur-preview",
    "One step of dragging the blur slider",
    await page.evaluate(async (id) => {
      const { client, store } = window.studio;
      const { width, height } = store.get();
      const times: number[] = [];
      for (let step = 1; step <= 20; step += 1) {
        const { frames } = await client.request("debug.timing", {});
        const started = performance.now();
        client.send({
          type: "adjust.preview",
          id,
          adjustment: { kind: "blur", radius: step * 2 },
          visible: { x: 0, y: 0, width, height },
        });
        // A preview is worked out when the next frame is drawn, so that frame is what to wait for.
        while ((await client.request("debug.timing", {})).frames === frames) {
          await new Promise((resolve) => setTimeout(resolve, 0));
        }
        await client.request("debug.screen", { x: 5, y: 5 });
        times.push(performance.now() - started);
      }
      client.send({ type: "adjust.clear" });
      await client.request("debug.screen", { x: 5, y: 5 });
      return times;
    }, top),
  );
  record(
    "adjust/blur-apply",
    "Applying a 12 px blur",
    await repeat(REPEAT, () =>
      timed(
        page,
        { type: "layer.adjust", id: top, adjustment: { kind: "blur", radius: 12 } },
        { type: "undo" },
      ),
    ),
  );
  record(
    "adjust/hue-apply",
    "Applying hue and saturation",
    await repeat(REPEAT, () =>
      timed(
        page,
        {
          type: "layer.adjust",
          id: top,
          adjustment: { kind: "hsl", hue: 40, saturation: 0.3, lightness: -0.1 },
        },
        { type: "undo" },
      ),
    ),
  );

  record(
    "history/undo",
    "Undoing a stroke that crossed the whole sheet",
    await repeat(REPEAT * 2, () => timed(page, { type: "undo" }, { type: "redo" })),
  );

  const request = (name: string, input: unknown) =>
    page.evaluate(
      async ([requestName, requestInput]) => {
        const started = performance.now();
        await window.studio.client.request(requestName as never, requestInput as never);
        return performance.now() - started;
      },
      [name, input] as const,
    );
  record(
    "file/export-png",
    "Exporting a PNG",
    await repeat(REPEAT, () => request("file.export", {})),
  );
  record(
    "file/save-blossom",
    "Saving a .blossom file of a painting the browser has saved",
    await repeat(REPEAT, () => request("file.save", { history: false })),
  );
  record(
    "file/save-blossom-history",
    "Saving that file with its history",
    await repeat(REPEAT, () => request("file.save", { history: true })),
  );
  record(
    "file/export-psd",
    "Exporting a PSD",
    await repeat(REPEAT, () => request("file.exportPsd", {})),
  );
  record(
    "save/after-stroke",
    "Saving to the browser after a stroke across the sheet",
    await repeat(REPEAT, async () => {
      await page.evaluate(() => {
        const { studio } = window;
        studio.client.send({
          type: "stroke.begin",
          settings: {
            tool: "paint",
            brush: "soft",
            color: [10, 10, 10],
            size: 300,
            opacity: 0.5,
            profile: studio.brushById("soft").profile,
          },
        });
        studio.client.send({
          type: "stroke.samples",
          samples: [
            { x: 100, y: 200, pressure: 0.8 },
            { x: 1900, y: 1800, pressure: 0.8 },
          ],
        });
        studio.client.send({ type: "stroke.end" });
      });
      const elapsed = await request("debug.flush", {});
      await timed(page, { type: "undo" });
      return elapsed;
    }),
  );

  // The first stroke of a visit, which the browser has had no chance to get fast at yet.
  const firstStrokes: number[] = [];
  for (let pass = 0; pass < REPEAT; pass += 1) {
    const context = await browser.newContext();
    const visitor = await context.newPage();
    await openStudio(visitor, { key: false });
    await ask(visitor, "debug.screen", { x: 5, y: 5 });
    // Long enough to pick up a pen.
    await visitor.waitForTimeout(2500);
    const events = await strokeEvents(visitor, "soft", 400);
    firstStrokes.push(Math.max(...events));
    await context.close();
  }
  record(
    "paint/first-stroke-slowest",
    "The slowest pen sample of the first airbrush stroke after opening",
    firstStrokes,
  );

  // Coming back to a painting that is already there.
  await ask(page, "debug.flush", {});
  const reopened: number[] = [];
  for (let pass = 0; pass < REPEAT; pass += 1) {
    await page.reload();
    reopened.push(
      await page.evaluate(
        () =>
          new Promise<number>((done) => {
            const poll = setInterval(() => {
              const studio = window.studio as typeof window.studio | undefined;
              if (studio === undefined || studio.store.get().layers.length < 8) return;
              clearInterval(poll);
              void studio.client
                .request("debug.screen", { x: 5, y: 5 })
                .then(() => done(performance.now()));
            }, 1);
          }),
      ),
    );
  }
  record("open/saved-painting", "Reloading until the painting is back on screen", reopened);

  // A first visit, with nothing saved and nothing cached: from this machine, and from far away.
  const distant = new URL(page.url());
  distant.port = String(Number(distant.port) + 1);
  let bytes = 0;
  for (const [suffix, origin] of [
    ["", page.url()],
    ["-far", distant.href],
  ] as const) {
    const far = suffix !== "";
    const ready: number[] = [];
    const painted: number[] = [];
    for (let pass = 0; pass < REPEAT; pass += 1) {
      const context = await browser.newContext();
      const visitor = await context.newPage();
      await visitor.addInitScript(() => localStorage.setItem("blossom.welcomed", "1"));
      await visitor.goto(origin);
      const result = await visitor.evaluate(
        () =>
          new Promise<{ ready: number; paint: number; bytes: number }>((done) => {
            const poll = setInterval(() => {
              const studio = window.studio as typeof window.studio | undefined;
              if (studio === undefined || studio.store.get().layers.length < 1) return;
              if (studio.view.zoom === 1) return;
              clearInterval(poll);
              void studio.client.request("debug.screen", { x: 5, y: 5 }).then(() => {
                // The worker's script is asked for twice, and comes from the cache the second time.
                const sizes = new Map<string, number>();
                for (const entry of performance.getEntriesByType(
                  "resource",
                ) as PerformanceResourceTiming[]) {
                  sizes.set(entry.name, entry.decodedBodySize);
                }
                let total = 0;
                for (const size of sizes.values()) total += size;
                done({
                  ready: performance.now(),
                  paint: performance.getEntriesByName("first-contentful-paint")[0]?.startTime ?? 0,
                  bytes: total,
                });
              });
            }, 1);
          }),
      );
      ready.push(result.ready);
      painted.push(result.paint);
      bytes = result.bytes;
      await context.close();
    }
    record(
      `open/first-visit${suffix}`,
      far
        ? "Ready to paint, a tenth of a second from the server"
        : "A first visit until a blank sheet is ready",
      ready,
    );
    record(
      `open/first-paint${suffix}`,
      far
        ? "Anything drawn, a tenth of a second from the server"
        : "A first visit until anything is drawn",
      painted,
    );
  }
  console.log(`a first visit loads ${(bytes / 1024).toFixed(0)} KB before it can paint`);

  // Keep the larger painting last so it cannot affect opening or saving the eight-layer fixture.
  await page.evaluate(() => window.studio.newDocument(4096, 4096));
  await page.waitForFunction(() => window.studio.store.get().width === 4096);
  await paintFixture(page, 2, 4096);
  const large: number[] = [];
  for (let pass = 0; pass < REPEAT; pass += 1) {
    large.push(...(await strokeEvents(page, "soft", 500)));
  }
  // strokeEvents undoes each pass. Put the last stroke back and zoom through the smaller copies.
  await timed(page, { type: "redo" });
  const painted = await ask(page, "debug.hash", {});
  record("paint/soft-500-4096", "A 500 px airbrush event on a 4096 px painting", large, painted);
  const zoom = await page.evaluate(async () => {
    const { studio } = window;
    const times: number[] = [];
    for (let step = 0; step < 40; step += 1) {
      const started = performance.now();
      studio.zoomBy(step < 20 ? 1.1 : 1 / 1.1);
      await studio.client.request("debug.screen", { x: 5, y: 5 });
      times.push(performance.now() - started);
    }
    return times;
  });
  const afterZoom = await ask(page, "debug.hash", {});
  if (afterZoom !== painted) throw new Error("Zooming changed the painting.");
  record("canvas/zoom-4096", "One zoom step on a 4096 px painting", zoom, afterZoom);

  writeResults(renderer, bytes);
});
