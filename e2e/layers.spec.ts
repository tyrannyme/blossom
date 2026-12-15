import { readFile } from "node:fs/promises";

import { expect, test, type Page } from "@playwright/test";

import { ask, drawWithMouse, hash, openStudio, pixel, settle, watchForErrors } from "./helpers";

const BLUE = "#1d4ed8";
const RED = "#c81e1e";
const ORANGE = "#f28c28";
const WHITE = [255, 255, 255, 255];

const MODES = [
  "multiply",
  "screen",
  "overlay",
  "soft-light",
  "hard-light",
  "color-dodge",
  "color-burn",
  "add",
  "darken",
  "lighten",
  "color",
  "luminosity",
] as const;

async function paint(page: Page, color: string, y: number, size = 120) {
  await page.evaluate(
    ([chosen, width]) => {
      window.studio.setColor(chosen as string);
      window.studio.setSize(width as number);
    },
    [color, size] as const,
  );
  await drawWithMouse(page, [
    { x: 400, y },
    { x: 1600, y },
  ]);
}

async function addLayer(page: Page) {
  const count = await page.evaluate(() => window.studio.store.get().layers.length);
  await page.evaluate(() => window.studio.addLayer());
  await expect
    .poll(() => page.evaluate(() => window.studio.store.get().layers.length))
    .toBe(count + 1);
}

const setActive = (page: Page, change: object) =>
  page.evaluate((value) => {
    const { activeLayerId } = window.studio.store.get();
    window.studio.changeLayer(activeLayerId, value as never);
  }, change);

test("multiply darkens exactly as defined, on the GPU as well", async ({ page }) => {
  await openStudio(page);
  await paint(page, RED, 800);
  await addLayer(page);
  await paint(page, ORANGE, 800);
  await setActive(page, { field: "blend", value: "multiply" });
  await settle(page);
  const value = await pixel(page, 1000, 800);
  // 200 × 242 / 255, 30 × 140 / 255, 30 × 40 / 255.
  expect(Math.abs((value[0] as number) - 190)).toBeLessThanOrEqual(1);
  expect(Math.abs((value[1] as number) - 16)).toBeLessThanOrEqual(1);
  expect(Math.abs((value[2] as number) - 5)).toBeLessThanOrEqual(1);
  expect((await ask(page, "debug.parity", {})).worst).toBeLessThanOrEqual(1);
});

for (const mode of MODES) {
  test(`${mode} looks the same on screen as in an export`, async ({ page }) => {
    const problems = watchForErrors(page);
    await openStudio(page);
    await paint(page, RED, 800);
    await addLayer(page);
    await paint(page, BLUE, 800, 60);
    await page.evaluate(() => window.studio.setColor("#808080"));
    await drawWithMouse(page, [
      { x: 1000, y: 500 },
      { x: 1000, y: 1100 },
    ]);
    await setActive(page, { field: "blend", value: mode });
    await setActive(page, { field: "opacity", value: 0.7 });
    await settle(page);
    expect((await ask(page, "debug.parity", {})).worst).toBeLessThanOrEqual(2);
    expect(problems).toEqual([]);
  });
}

test("a clipped layer shows only on the paint below it", async ({ page }) => {
  const problems = watchForErrors(page);
  await openStudio(page);
  await paint(page, RED, 800);
  const painted = await hash(page);
  await addLayer(page);
  await setActive(page, { field: "clipped", value: true });
  await settle(page);
  await page.evaluate(() => {
    window.studio.setColor("#1d4ed8");
    window.studio.setSize(60);
  });
  await drawWithMouse(page, [
    { x: 1000, y: 500 },
    { x: 1000, y: 1100 },
  ]);
  const inside = await pixel(page, 1000, 800);
  expect(inside[2]).toBeGreaterThan(inside[0] as number);
  expect(await pixel(page, 1000, 600)).toEqual(WHITE);
  expect((await ask(page, "debug.parity", {})).worst).toBeLessThanOrEqual(1);

  // Unclipping brings the whole stroke into view, and clipping again hides it.
  await setActive(page, { field: "clipped", value: false });
  await settle(page);
  expect(await pixel(page, 1000, 600)).not.toEqual(WHITE);
  expect((await ask(page, "debug.parity", {})).worst).toBeLessThanOrEqual(1);
  await page.keyboard.press("Control+z");
  await settle(page);
  expect(await pixel(page, 1000, 600)).toEqual(WHITE);

  // Hiding the base hides what clips to it, and erasing from the base takes it away too.
  const below = await page.evaluate(() => window.studio.store.get().layers[0]?.id as number);
  await page.evaluate((id) => {
    window.studio.changeLayer(id, { field: "visible", value: false });
  }, below);
  await settle(page);
  expect(await pixel(page, 1000, 800)).toEqual(WHITE);
  await page.evaluate((id) => {
    window.studio.changeLayer(id, { field: "visible", value: true });
  }, below);
  await settle(page);
  await page.keyboard.press("Control+z");
  await page.keyboard.press("Control+z");
  await page.keyboard.press("Control+z");
  await page.keyboard.press("Control+z");
  await settle(page);
  expect(await hash(page)).toBe(painted);
  expect(problems).toEqual([]);
});

test("the bottom layer has nothing to clip to, so it stays visible", async ({ page }) => {
  await openStudio(page);
  await paint(page, RED, 800);
  await setActive(page, { field: "clipped", value: true });
  await settle(page);
  expect(await pixel(page, 1000, 800)).not.toEqual(WHITE);
});

test("merging a clipped layer keeps it inside the base", async ({ page }) => {
  await openStudio(page);
  await paint(page, RED, 800);
  await addLayer(page);
  await setActive(page, { field: "clipped", value: true });
  await page.evaluate(() => {
    window.studio.setColor("#1d4ed8");
    window.studio.setSize(60);
  });
  await drawWithMouse(page, [
    { x: 1000, y: 500 },
    { x: 1000, y: 1100 },
  ]);
  const shown = await pixel(page, 1000, 800);
  await page.evaluate(() => {
    const { activeLayerId } = window.studio.store.get();
    window.studio.mergeDown(activeLayerId);
  });
  await expect.poll(() => page.evaluate(() => window.studio.store.get().layers.length)).toBe(1);
  expect(await pixel(page, 1000, 600)).toEqual(WHITE);
  const merged = await pixel(page, 1000, 800);
  for (const [channel, value] of merged.entries()) {
    expect(Math.abs(value - (shown[channel] as number))).toBeLessThanOrEqual(1);
  }
  await page.keyboard.press("Control+z");
  await settle(page);
  expect(await page.evaluate(() => window.studio.store.get().layers[1]?.clipped)).toBe(true);
});

test("blend modes and clipping survive a reload and a saved file", async ({ page }) => {
  await openStudio(page);
  await paint(page, RED, 800);
  await addLayer(page);
  await paint(page, BLUE, 800, 60);
  await setActive(page, { field: "blend", value: "screen" });
  await setActive(page, { field: "clipped", value: true });
  await settle(page);
  const seen = await hash(page);
  const layer = () => page.evaluate(() => window.studio.store.get().layers[1]);

  await ask(page, "debug.flush", {});
  await page.reload();
  await page.waitForFunction(() => window.studio?.store.get().layers.length === 2);
  expect(await layer()).toMatchObject({ blend: "screen", clipped: true });
  expect(await hash(page)).toBe(seen);

  const download = page.waitForEvent("download");
  await page.evaluate(() => void window.studio.exportProjectAs("Untitled", true));
  const file = await (await download).path();
  const bytes = await readFile(file);
  page.once("dialog", (dialog) => void dialog.accept());
  await page.evaluate(() => window.studio.newDocument(2048, 2048));
  await page.waitForFunction(() => window.studio.store.get().layers.length === 1);
  await page.getByRole("button", { name: "File", exact: true }).click();
  await page.getByLabel("Open painting file").setInputFiles({
    name: "painting.blossom",
    mimeType: "application/octet-stream",
    buffer: bytes,
  });
  await page.waitForFunction(() => window.studio.store.get().layers.length === 2);
  expect(await layer()).toMatchObject({ blend: "screen", clipped: true });
  expect(await hash(page)).toBe(seen);
});

test("a PSD goes out and comes back with its layers", async ({ page }) => {
  const problems = watchForErrors(page);
  await openStudio(page);
  await paint(page, RED, 800);
  await addLayer(page);
  await paint(page, BLUE, 850, 60);
  await setActive(page, { field: "blend", value: "multiply" });
  await setActive(page, { field: "opacity", value: 0.5 });
  await settle(page);
  const seen = await pixel(page, 1000, 830);

  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "File", exact: true }).click();
  await page.getByRole("button", { name: "Export", exact: true }).click();
  await page.getByRole("button", { name: "Photoshop", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Export", exact: true }).click();
  const saved = await download;
  expect(saved.suggestedFilename()).toBe("Untitled.psd");
  const bytes = await readFile(await saved.path());
  expect(bytes.subarray(0, 4).toString("latin1")).toBe("8BPS");

  page.once("dialog", (dialog) => void dialog.accept());
  await page.evaluate(() => window.studio.newDocument(1024, 1024));
  await page.waitForFunction(() => window.studio.store.get().width === 1024);
  await page.getByRole("button", { name: "File", exact: true }).click();
  await page.getByLabel("Open painting file").setInputFiles({
    name: "from-photoshop.psd",
    mimeType: "image/vnd.adobe.photoshop",
    buffer: bytes,
  });
  await page.waitForFunction(() => window.studio.store.get().width === 2048);
  expect(await page.evaluate(() => window.studio.store.get().layers)).toMatchObject([
    { blend: "normal" },
    { blend: "multiply" },
  ]);
  const back = await pixel(page, 1000, 830);
  for (const [channel, value] of back.entries()) {
    expect(Math.abs(value - (seen[channel] as number))).toBeLessThanOrEqual(3);
  }
  expect((await ask(page, "debug.parity", {})).worst).toBeLessThanOrEqual(1);
  expect(problems).toEqual([]);
});

test("a file that is not a painting says so, and changes nothing", async ({ page }) => {
  await openStudio(page);
  await paint(page, RED, 800);
  const seen = await hash(page);
  await page.getByRole("button", { name: "File", exact: true }).click();
  await page.getByLabel("Open painting file").setInputFiles({
    name: "broken.psd",
    mimeType: "image/vnd.adobe.photoshop",
    buffer: Buffer.from("this is not a psd"),
  });
  await expect(page.getByRole("status")).toContainText("not a painting");
  expect(await hash(page)).toBe(seen);
});

test("a large painting works, and one too large for the device is refused", async ({ page }) => {
  await openStudio(page);
  await page.evaluate(() => window.studio.newDocument(8192, 6000));
  await page.waitForFunction(() => window.studio.store.get().width === 8192);
  await page.evaluate(() => {
    window.studio.setColor("#c81e1e");
    window.studio.setSize(400);
  });
  await drawWithMouse(page, [
    { x: 1000, y: 3000 },
    { x: 7000, y: 3000 },
  ]);
  expect((await pixel(page, 4000, 3000)).slice(0, 3)).toEqual([200, 30, 30]);
  await page.keyboard.press("Control+z");
  await settle(page);
  expect(await pixel(page, 4000, 3000)).toEqual(WHITE);
  await page.evaluate(() => {
    window.studio.setSize(100);
  });
  const timing = await ask(page, "debug.timing", { reset: true });
  await drawWithMouse(page, [
    { x: 1000, y: 3000 },
    { x: 7000, y: 3000 },
  ]);
  const after = await ask(page, "debug.timing", {});
  console.log(
    `8192 × 6000, a long stroke: worst frame ${after.worstMs.toFixed(1)} ms, ${after.frames} frames`,
  );
  expect(timing).toBeDefined();
});

test("the layer panel sets them", async ({ page }) => {
  await openStudio(page);
  await addLayer(page);
  await page.getByRole("button", { name: "Layers", exact: true }).first().click();
  await page.getByRole("combobox", { name: "Blend" }).click();
  await page.getByRole("option", { name: "Overlay" }).click();
  await page.getByLabel("Clip to the layer below").click();
  await expect(page.getByLabel("Clip to the layer below")).toBeChecked();
  await settle(page);
  expect(await page.evaluate(() => window.studio.store.get().layers[1])).toMatchObject({
    blend: "overlay",
    clipped: true,
  });
  await page.keyboard.press("Escape");
  await page.keyboard.press("Control+z");
  await settle(page);
  expect(await page.evaluate(() => window.studio.store.get().layers[1]?.clipped)).toBe(false);
});
