import { expect, test } from "@playwright/test";

import { ask, openStudio, pixel, settle, toScreen } from "./helpers";

/**
 * The spec's fixture: 2048 × 2048, eight layers of dense paint. CPU compositing is the part this
 * measures. Software WebGL says nothing about a real GPU, and nothing here says anything about feel.
 */
test.skip(process.env.SOFTWARE_GL === "1", "This measures a real GPU. CI has only software WebGL.");

test("a dense eight-layer painting stays correct, and reports its frame cost", async ({ page }) => {
  test.setTimeout(120_000);
  await openStudio(page);
  await page.evaluate(() => {
    const { studio } = window;
    studio.setSize(400);
    for (let layer = 0; layer < 8; layer += 1) {
      if (layer > 0) studio.addLayer();
      studio.setOpacity(0.7);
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
      for (let row = 0; row < 12; row += 1) {
        studio.client.send({
          type: "stroke.samples",
          samples: [
            { x: 0, y: row * 180, pressure: 1 },
            { x: 2048, y: row * 180 + 90, pressure: 1 },
          ],
        });
      }
      studio.client.send({ type: "stroke.end" });
    }
  });
  await settle(page);
  expect(await page.evaluate(() => window.studio.store.get().layers.length)).toBe(8);
  await expect.poll(async () => (await pixel(page, 1000, 1000))[3]).toBe(255);

  const report = async (name: string, action: () => Promise<void>) => {
    await ask(page, "debug.timing", { reset: true });
    await action();
    await settle(page);
    await page.waitForTimeout(100);
    const { frames, totalMs, worstMs, batches, batchMs, worstBatchMs } = await ask(
      page,
      "debug.timing",
      {},
    );
    const batch = batches === 0 ? 0 : batchMs / batches;
    const average = frames === 0 ? 0 : totalMs / frames;
    console.log(
      `${name}: ${frames} frames, average ${average.toFixed(1)} ms, worst ${worstMs.toFixed(1)} ms; rasterizing ${batch.toFixed(2)} ms per event, worst ${worstBatchMs.toFixed(1)} ms`,
    );
  };

  /** Moves the pointer at about the rate a person's hand produces events, one per frame. */
  const paced = async (points: readonly { x: number; y: number }[], steps = 90) => {
    const [from, to] = [await toScreen(page, points[0]!), await toScreen(page, points[1]!)];
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    for (let step = 1; step <= steps; step += 1) {
      const t = step / steps;
      await page.mouse.move(from.x + (to.x - from.x) * t, from.y + (to.y - from.y) * t);
      await page.waitForTimeout(16);
    }
    await page.mouse.up();
  };

  const bench = await ask(page, "debug.bench", {});
  console.log(`renderer: ${bench.renderer}`);
  console.log(
    `full-canvas composite: CPU ${bench.cpuCompositeMs.toFixed(1)} ms, GPU ${bench.gpuCompositeMs.toFixed(1)} ms`,
  );
  const parity = await ask(page, "debug.parity", {});
  console.log(
    `GPU vs engine: worst channel difference ${parity.worst}, ${parity.differing} channels differ`,
  );
  expect(parity.worst).toBeLessThanOrEqual(3);

  await report("30 px ink stroke, one frame per event", async () => {
    await page.evaluate(() => window.studio.setSize(30));
    await paced([
      { x: 600, y: 600 },
      { x: 1400, y: 1400 },
    ]);
  });
  await report("400 px soft stroke, one frame per event", async () => {
    await page.evaluate(() => {
      window.studio.selectTool("paint", "soft");
      window.studio.setSize(400);
    });
    await paced([
      { x: 600, y: 1400 },
      { x: 1400, y: 600 },
    ]);
  });
  await report("full-canvas layer opacity drag", async () => {
    const id = await page.evaluate(() => window.studio.store.get().layers[3]?.id as number);
    for (let step = 0; step < 20; step += 1) {
      await page.evaluate(
        ([layer, value]) =>
          window.studio.changeLayer(
            layer as number,
            { field: "opacity", value: value as number },
            99,
          ),
        [id, 1 - step / 40],
      );
      await page.waitForTimeout(16);
    }
  });
  await report("pan", async () => {
    const start = await toScreen(page, { x: 1000, y: 1000 });
    await page.mouse.move(start.x, start.y);
    await page.keyboard.down("Space");
    await page.mouse.down();
    await page.mouse.move(start.x + 200, start.y + 100, { steps: 20 });
    await page.mouse.up();
    await page.keyboard.up("Space");
  });
});
