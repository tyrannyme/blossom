import { readFileSync } from "node:fs";

import { expect, test, type Page } from "@playwright/test";

import {
  ask,
  drawWithMouse,
  hash,
  openStudio,
  pixel,
  settle,
  STROKE,
  toScreen,
  watchForErrors,
} from "./helpers";

async function paint(page: Page) {
  await drawWithMouse(page, STROKE);
  await ask(page, "debug.flush", {});
}

async function saveToDisk(page: Page): Promise<string> {
  await page.getByRole("button", { name: "File" }).click();
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export", exact: true }).click();
  await page.getByRole("button", { name: "Blossom file", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Export", exact: true }).click();
  const file = await download;
  expect(file.suggestedFilename()).toBe("Untitled.blossom");
  return file.path();
}

async function reopen(page: Page) {
  await page.reload();
  await expect(page.getByRole("button", { name: "Suggest" })).toBeVisible();
  await page.waitForFunction(() => window.studio.store.get().layers.length > 0);
}

test("a reload brings back the painting, its layers, and nothing extra", async ({ page }) => {
  const problems = watchForErrors(page);
  page.on("dialog", (dialog) => {
    problems.push(`unexpected warning: ${dialog.type()}`);
    void dialog.accept();
  });
  await openStudio(page);
  await paint(page);
  await page.evaluate(() => window.studio.addLayer());
  await page.evaluate(() => window.studio.setColor("#c02020"));
  await drawWithMouse(page, [
    { x: 300, y: 300 },
    { x: 700, y: 400 },
  ]);
  await ask(page, "debug.flush", {});
  const before = await hash(page);
  const layers = await page.evaluate(() => window.studio.store.get().layers);

  await reopen(page);
  expect(await hash(page)).toBe(before);
  expect(await page.evaluate(() => window.studio.store.get().layers)).toEqual(layers);
  // Undo history lasts for a session. The painting itself is what persists.
  expect(await page.evaluate(() => window.studio.store.get().canUndo)).toBe(false);

  await reopen(page);
  expect(await hash(page)).toBe(before);
  expect(problems).toEqual([]);
});

test("edits saved after a reload do not disturb earlier work", async ({ page }) => {
  await openStudio(page);
  await paint(page);
  await reopen(page);
  await drawWithMouse(page, [
    { x: 300, y: 300 },
    { x: 700, y: 400 },
  ]);
  await ask(page, "debug.flush", {});
  const painted = await hash(page);
  await reopen(page);
  expect(await hash(page)).toBe(painted);

  await page.keyboard.press("Control+z");
  await settle(page);
  expect(await page.evaluate(() => window.studio.store.get().canUndo)).toBe(false);
  expect(await hash(page)).toBe(painted);
});

test("identical tiles stay independent after opening a file and saving edits", async ({ page }) => {
  await openStudio(page);
  await page.evaluate(async () => {
    const { studio } = window;
    studio.newDocument(512, 512);
    studio.client.send({
      type: "fill",
      x: 0,
      y: 0,
      color: [180, 90, 60],
      opacity: 1,
      tolerance: 0,
      expand: 0,
      allLayers: false,
    });
    const bytes = await studio.client.request("file.save", { history: false });
    await studio.openFile(new File([bytes], "wash.blossom"));
  });
  const wash = await hash(page);
  await ask(page, "debug.flush", {});
  await reopen(page);
  expect(await hash(page)).toBe(wash);
  await drawWithMouse(page, [
    { x: 100, y: 128 },
    { x: 156, y: 128 },
  ]);
  const edited = await hash(page);
  expect(edited).not.toBe(wash);
  expect(await pixel(page, 128, 128)).not.toEqual([180, 90, 60, 255]);
  for (const [x, y] of [
    [384, 128],
    [128, 384],
    [384, 384],
  ] as const) {
    expect(await pixel(page, x, y)).toEqual([180, 90, 60, 255]);
  }
  expect((await ask(page, "debug.parity", {})).differing).toBe(0);
  await ask(page, "debug.flush", {});
  await reopen(page);
  expect(await hash(page)).toBe(edited);
});

test("undo is what gets saved, not what it replaced", async ({ page }) => {
  await openStudio(page);
  const blank = await hash(page);
  await drawWithMouse(page, STROKE);
  await page.keyboard.press("Control+z");
  await settle(page);
  await ask(page, "debug.flush", {});
  await reopen(page);
  expect(await hash(page)).toBe(blank);
});

test("a reload right after pen-up keeps the stroke or warns first", async ({ page }) => {
  await openStudio(page);
  await drawWithMouse(page, STROKE);
  const painted = await hash(page);
  let warned = false;
  page.on("dialog", (dialog) => {
    warned = true;
    expect(dialog.type()).toBe("beforeunload");
    void dialog.accept();
  });
  await reopen(page);
  if (!warned) expect(await hash(page)).toBe(painted);
});

test("leaving mid-stroke warns, and staying keeps the stroke going", async ({ page }) => {
  await openStudio(page);
  const start = await toScreen(page, STROKE[0]);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + 80, start.y + 20, { steps: 4 });
  const warning = page.waitForEvent("dialog");
  void page.evaluate(() => location.reload()).catch(() => {});
  const dialog = await warning;
  expect(dialog.type()).toBe("beforeunload");
  await dialog.dismiss();
  await page.mouse.up();
  await settle(page);
  await ask(page, "debug.flush", {});
  expect(await page.evaluate(() => window.studio.store.get().empty)).toBe(false);
  expect(await page.evaluate(() => window.studio.store.get().saved)).toBe(true);
});

test("a saved file reopens exactly, as a painting of its own", async ({ page }) => {
  const problems = watchForErrors(page);
  await openStudio(page);
  await paint(page);
  const saved = await hash(page);
  const path = await saveToDisk(page);
  const project = readFileSync(path);

  await drawWithMouse(page, [
    { x: 300, y: 300 },
    { x: 700, y: 400 },
  ]);
  const changed = await hash(page);
  expect(changed).not.toBe(saved);

  await page.getByRole("button", { name: "File" }).click();
  await page.getByLabel("Open painting file").setInputFiles({
    name: "painting.blossom",
    mimeType: "application/octet-stream",
    buffer: project,
  });
  await expect.poll(() => hash(page)).toBe(saved);
  expect(await page.evaluate(() => window.studio.store.get().canUndo)).toBe(false);
  expect(await page.evaluate(() => window.studio.store.get().paintingName)).toBe("painting");
  expect(await page.evaluate(async () => (await window.studio.listPaintings()).length)).toBe(2);

  await ask(page, "debug.flush", {});
  await reopen(page);
  expect(await hash(page)).toBe(saved);
  expect(problems).toEqual([]);
});

test("a file that is not a painting changes nothing and says so", async ({ page }) => {
  await openStudio(page);
  await paint(page);
  const painted = await hash(page);
  await page.getByRole("button", { name: "File" }).click();
  await page.getByLabel("Open painting file").setInputFiles({
    name: "holiday.blossom",
    mimeType: "application/octet-stream",
    buffer: Buffer.from("this is not a painting"),
  });
  await expect(page.getByRole("status")).toContainText("not a painting");
  expect(await hash(page)).toBe(painted);
});

test("saving and painting work with the network gone", async ({ page, context }) => {
  await openStudio(page);
  await context.setOffline(true);
  await paint(page);
  const painted = await hash(page);
  const path = await saveToDisk(page);
  expect(readFileSync(path).length).toBeGreaterThan(100);
  await context.setOffline(false);
  await reopen(page);
  expect(await hash(page)).toBe(painted);
});

test("a new document has the chosen size, and survives a reload", async ({ page }) => {
  await openStudio(page);
  await page.getByRole("button", { name: "New painting" }).click();
  await page.getByRole("button", { name: "Custom", exact: true }).click();
  await page.getByLabel("Width").fill("512");
  await page.getByLabel("Height").fill("768");
  await page.getByRole("button", { name: "Start painting" }).click();
  await page.waitForFunction(() => window.studio.store.get().width === 512);
  await settle(page);

  await drawWithMouse(page, [
    { x: 100, y: 200 },
    { x: 400, y: 600 },
  ]);
  const painted = await hash(page);
  const midpoint = await pixel(page, 250, 400);
  expect(midpoint[0]).toBeLessThan(100);
  await ask(page, "debug.flush", {});

  await reopen(page);
  expect(await page.evaluate(() => window.studio.store.get().width)).toBe(512);
  expect(await page.evaluate(() => window.studio.store.get().height)).toBe(768);
  expect(await hash(page)).toBe(painted);
  expect(await ask(page, "debug.parity", {})).toEqual({ worst: 0, differing: 0 });
});

test("a new document rejects a size it cannot make", async ({ page }) => {
  await openStudio(page);
  await paint(page);
  const painted = await hash(page);
  await page.getByRole("button", { name: "New painting" }).click();
  await page.getByRole("button", { name: "Custom", exact: true }).click();
  await page.getByLabel("Width").fill("9000");
  await page.getByRole("button", { name: "Start painting" }).click();
  await expect(page.getByRole("alert")).toContainText("must be whole numbers from");
  expect(await hash(page)).toBe(painted);
});

test("a second tab stays out of the painting's way", async ({ page, context }) => {
  await openStudio(page);
  await paint(page);
  const painted = await hash(page);

  const second = await context.newPage();
  await second.goto("/");
  await expect(second.getByText("open in another tab")).toBeVisible();
  await expect(second.getByRole("button", { name: "Suggest" })).toBeHidden();

  await drawWithMouse(page, [
    { x: 300, y: 300 },
    { x: 700, y: 400 },
  ]);
  expect(await hash(page)).not.toBe(painted);
  await second.close();

  const after = await hash(page);
  await ask(page, "debug.flush", {});
  await reopen(page);
  expect(await hash(page)).toBe(after);
});

test("a waiting tab opens by itself once the first one closes", async ({ page, context }) => {
  await openStudio(page);
  await paint(page);
  const painted = await hash(page);

  const second = await context.newPage();
  await second.goto("/");
  await expect(second.getByText("open in another tab")).toBeVisible();
  await page.close();

  await expect(second.getByRole("button", { name: "Suggest" })).toBeVisible();
  await second.waitForFunction(() => window.studio.store.get().layers.length > 0);
  await expect(second.getByText("open in another tab")).toBeHidden();
  expect(await hash(second)).toBe(painted);
});

test("a second tab stays out even while the first is too busy to answer", async ({
  page,
  context,
}) => {
  await openStudio(page);
  await paint(page);
  const busy = page.evaluate(() => {
    const started = performance.now();
    while (performance.now() - started < 1000);
  });
  const second = await context.newPage();
  await second.goto("/");
  await expect(second.getByText("open in another tab")).toBeVisible();
  await busy;
});

test("over plain HTTP, where there are no locks, tabs still keep to one", async ({
  page,
  context,
}) => {
  await context.addInitScript(() => {
    Object.defineProperty(navigator, "locks", { value: undefined });
  });
  await openStudio(page);
  const second = await context.newPage();
  await second.goto("/");
  await expect(second.getByText("open in another tab")).toBeVisible();
});

test("a painting that cannot be read stays in the Sketchbook, and a new sheet opens", async ({
  page,
}) => {
  await openStudio(page);
  await paint(page);
  await page.evaluate(
    () =>
      new Promise<void>((resolve, reject) => {
        const request = indexedDB.open("blossom");
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const transaction = request.result.transaction("tiles", "readwrite");
          transaction.objectStore("tiles").clear();
          transaction.oncomplete = () => resolve();
        };
      }),
  );
  await reopen(page);
  await expect(page.getByText("It is still in your Sketchbook")).toBeVisible();
  await page.evaluate(() => window.studio.dismissAlert());
  expect(await page.evaluate(() => window.studio.store.get().empty)).toBe(true);
  expect(await page.evaluate(() => window.studio.listPaintings())).toHaveLength(2);
  await paint(page);
  await reopen(page);
  expect(await page.evaluate(() => window.studio.store.get().empty)).toBe(false);
});

test("a tab left open across an update says why an export cannot load", async ({
  page,
  context,
}) => {
  await context.route(/assets\/(psd|timelapse\.worker)-.*\.js/, (route) =>
    route.fulfill({ status: 404 }),
  );
  await openStudio(page);
  await paint(page);
  await page.evaluate(() => window.studio.exportPsdAs("Painting"));
  await expect(page.getByText("Blossom was updated since you opened it")).toBeVisible();
  await page.evaluate(() => window.studio.dismissAlert());
  await page.evaluate(() => window.studio.exportTimelapse(15));
  await expect(page.getByText("Blossom was updated since you opened it")).toBeVisible();
  expect(await page.evaluate(() => window.studio.store.get().timelapseProgress)).toBeNull();
});
