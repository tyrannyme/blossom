import { test, type Page } from "@playwright/test";

import { ask, openStudio } from "../e2e/helpers";
import { paintFixture, record, REPEAT, strokeEvents, writeResults } from "./browser";

/**
 * BENCH_SPEC=view.spec.ts pnpm bench:browser
 * BENCH_ONLY=open or BENCH_ONLY=canvas to run one part. Like browser.spec.ts, a readback
 * waits for the GPU. The time between animation frames also counts missed refreshes.
 */
async function openings(page: Page, side: number, layers: number, hash: string): Promise<void> {
  const id = await page.evaluate(() => window.studio.store.get().paintingId);
  for (const source of ["reload", "storage", "file"] as const) {
    const file =
      source === "file"
        ? await page.evaluateHandle(
            async () =>
              new File(
                [await window.studio.client.request("file.save", { history: true })],
                "bench.blossom",
              ),
          )
        : null;
    const paints: number[] = [];
    const strokes: number[] = [];
    for (let pass = 0; pass < REPEAT; pass += 1) {
      if (source === "reload") await page.reload({ waitUntil: "domcontentloaded" });
      const times = await page.evaluate(
        async ({ source, id, side, layers, hash, file }) => {
          if (source === "reload") {
            while (
              !window.studio ||
              window.studio.store.get().layers.length === 0 ||
              window.studio.view.zoom === 1
            ) {
              await new Promise((done) => setTimeout(done, 1));
            }
          }
          const { studio } = window;
          const { client, canvas } = studio;
          let start = 0;
          if (source !== "reload") {
            // Leave the same empty sheet each time. File creation and saving the previous
            // painting are outside the measurement. Reading the File itself is inside it.
            studio.newDocument(256, 256);
            await client.request("debug.flush", {});
            await client.request("debug.screen", { x: 1, y: 1 });
            start = performance.now();
            if (file === null) await studio.openPainting(id);
            else await studio.openFile(file);
          }
          const state = studio.store.get();
          if (
            state.width !== side ||
            state.layers.length !== layers ||
            (source !== "file" && state.paintingId !== id)
          ) {
            throw new Error("The requested painting did not open.");
          }
          const center = { x: canvas.clientWidth / 2, y: canvas.clientHeight / 2 };
          const before = await client.request("debug.screen", center);
          const paint = performance.now() - start;
          client.send({
            type: "stroke.begin",
            settings: { tool: "paint", brush: "ink", color: [255, 0, 0], size: 80, opacity: 1 },
          });
          client.send({
            type: "stroke.samples",
            samples: [{ x: side / 2, y: side / 2, pressure: 1 }],
          });
          const after = await client.request("debug.screen", center);
          const stroke = performance.now() - start;
          client.send({ type: "stroke.cancel" });
          if (
            before.length !== 4 ||
            after[0] !== 255 ||
            after[1] !== 0 ||
            after[2] !== 0 ||
            before.join() === after.join()
          ) {
            throw new Error("The first mark did not reach the screen.");
          }
          if ((await client.request("debug.hash", {})) !== hash)
            throw new Error("Opening changed the painting.");
          return { paint, stroke };
        },
        { source, id, side, layers, hash, file },
      );
      paints.push(times.paint);
      strokes.push(times.stroke);
    }
    await file?.dispose();
    const name = `open/${source}-${side}`;
    record(`${name}-paint`, `${source} to full painting at ${side} px`, paints, hash);
    record(`${name}-stroke`, `${source} to first mark on screen at ${side} px`, strokes, hash);
  }
}

async function navigation(page: Page, hash: string): Promise<void> {
  for (const zoom of [0.125, 1, 4]) {
    for (const kind of ["wheel", "pinch", "pan"] as const) {
      const { costs, frames, input } = await page.evaluate(
        async ({ zoom, kind, repeat }) => {
          const { studio } = window;
          const { canvas, client } = studio;
          const rect = canvas.getBoundingClientRect();
          const clientX = rect.left + rect.width / 2;
          const clientY = rect.top + rect.height / 2;
          studio.fit();
          studio.zoomBy(zoom / studio.view.zoom);
          const pixel = { x: rect.width / 2, y: rect.height / 2 };
          await client.request("debug.screen", pixel);
          // Synthetic touches have no browser capture. Every move is sent to the canvas itself.
          const capture = canvas.setPointerCapture;
          canvas.setPointerCapture = () => {};
          const pointer = (type: string, pointerId: number, offset: number) =>
            canvas.dispatchEvent(
              new PointerEvent(type, {
                pointerType: kind === "pan" ? "mouse" : "touch",
                pointerId,
                button: kind === "pan" ? 1 : 0,
                clientX: clientX + offset,
                clientY,
              }),
            );
          if (kind === "pan") pointer("pointerdown", 1, 0);
          if (kind === "pinch") {
            pointer("pointerdown", 1, -100);
            pointer("pointerdown", 2, 100);
          }
          const costs: number[] = [];
          const input: number[] = [];
          const frames: number[] = [];
          const tick = () => new Promise<number>((done) => requestAnimationFrame(done));
          let last = await tick();
          for (let step = 0; step < repeat * 24; step += 1) {
            const distance = (12 - Math.abs((step % 24) + 1 - 12)) * 5;
            const previous = studio.view;
            const start = performance.now();
            if (kind === "wheel") {
              canvas.dispatchEvent(
                new WheelEvent("wheel", {
                  clientX,
                  clientY,
                  deltaY: step % 24 < 12 ? -26 : 26,
                  cancelable: true,
                }),
              );
            } else if (kind === "pinch") {
              pointer("pointermove", 1, -100 - distance);
              pointer("pointermove", 2, 100 + distance);
            } else pointer("pointermove", 1, distance);
            // Include the controls' synchronous React updates in the main-thread work.
            await Promise.resolve();
            input.push(performance.now() - start);
            await client.request("debug.screen", pixel);
            costs.push(performance.now() - start);
            if (
              kind === "pan" ? studio.view.x === previous.x : studio.view.zoom === previous.zoom
            ) {
              throw new Error("Input did not move the view.");
            }
            const now = await tick();
            frames.push(now - last);
            last = now;
          }
          if (kind === "pinch") pointer("pointerup", 2, 100);
          if (kind !== "wheel") pointer("pointerup", 1, 0);
          canvas.setPointerCapture = capture;
          return { costs, frames, input };
        },
        { zoom, kind, repeat: REPEAT },
      );
      if ((await ask(page, "debug.hash", {})) !== hash)
        throw new Error("Moving the view changed pixels.");
      const name = `canvas/${kind}-${zoom * 100}%`;
      record(`${name}-input`, `Main thread handling ${kind} from ${zoom * 100}%`, input, hash);
      record(name, `${kind} from ${zoom * 100}% to GPU readback`, costs, hash);
      record(`${name}-frame`, `Frame interval during ${kind} from ${zoom * 100}%`, frames, hash);
    }
  }
}

test("opening and moving around a painting", async ({ page }) => {
  test.setTimeout(600_000);
  await openStudio(page, { key: false });
  const { renderer } = await ask(page, "debug.bench", {});
  console.log(`renderer: ${renderer}`);
  for (const [side, layers] of [
    [512, 4],
    [2048, 8],
    [4096, 4],
  ] as const) {
    if (process.env.BENCH_ONLY === "canvas" && side !== 4096) continue;
    await page.evaluate((size) => window.studio.newDocument(size, size), side);
    await ask(page, "debug.flush", {});
    await paintFixture(page, layers, side);
    // Put a soft stroke over the bands so the painting also has some detailed tiles.
    await strokeEvents(page, "soft", side / 8);
    await page.evaluate(() => window.studio.client.send({ type: "redo" }));
    await ask(page, "debug.flush", {});
    const hash = await ask(page, "debug.hash", {});
    if (process.env.BENCH_ONLY !== "canvas") await openings(page, side, layers, hash);
    if (side === 4096 && process.env.BENCH_ONLY !== "open") await navigation(page, hash);
  }
  writeResults(renderer);
});
