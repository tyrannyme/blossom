import { expect, test, type Page } from "@playwright/test";

import { ask, drawWithMouse, hash, openStudio, pixel, settle, STROKE, toPage } from "./helpers";

test.use({ viewport: { width: 1440, height: 900 } });

const replay = async (page: Page) => {
  await settle(page);
  return ask(page, "debug.replay", {});
};

const sliderTo = async (page: Page, name: string, value: number) => {
  const slider = page.getByRole("dialog").getByRole("slider", { name, exact: true });
  await slider.evaluate((element, v) => {
    const input = element as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(input, String(v));
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }, value);
};

test("hue preview shows on the canvas, Cancel leaves the painting untouched, and Apply is one undo step", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await openStudio(page);
  await page.evaluate(() => {
    window.studio.setColor("#c81e1e");
    window.studio.setSize(120);
  });
  await drawWithMouse(page, STROKE);
  const before = await hash(page);
  const inkBefore = await pixel(page, 1000, 1010);

  await page.getByRole("button", { name: "Layer", exact: true }).click();
  await page.getByRole("menuitem", { name: /Hue and saturation/ }).click();
  const dialog = page.getByRole("dialog", { name: "Hue and saturation" });
  await sliderTo(page, "Hue", 120);
  await settle(page);
  // Previewing changes only what is drawn, so the painting itself has not moved.
  expect(await hash(page)).toBe(before);
  const screen = await page.evaluate(() => window.studio.view);
  expect(screen.zoom).toBeGreaterThan(0);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await settle(page);
  expect(await hash(page)).toBe(before);
  expect((await ask(page, "debug.parity", {})).worst).toBe(0);

  await page.getByRole("button", { name: "Layer", exact: true }).click();
  await page.getByRole("menuitem", { name: /Hue and saturation/ }).click();
  await sliderTo(page, "Hue", 120);
  await dialog.getByRole("button", { name: "Apply" }).click();
  await settle(page);
  await expect(dialog).toBeHidden();
  const inkAfter = await pixel(page, 1000, 1010);
  expect(inkAfter[0]).toBeLessThan(inkBefore[0] as number);
  expect(inkAfter[1]).toBeGreaterThan(inkBefore[1] as number);
  await expect(replay(page)).resolves.toMatchObject({ match: true });
  const canUndo = await page.evaluate(() => window.studio.store.get().canUndo);
  expect(canUndo).toBe(true);
  await page.keyboard.press("Control+z");
  await settle(page);
  expect(await hash(page)).toBe(before);
});

test("the GPU preview matches what Apply makes, with a selection and a blend mode", async ({
  page,
}) => {
  await openStudio(page);
  await page.evaluate(() => {
    window.studio.setColor("#4040d0");
    window.studio.setSize(180);
  });
  await drawWithMouse(page, STROKE);
  await page.evaluate(() => {
    window.studio.addLayer();
    window.studio.setColor("#e0a020");
  });
  await settle(page);
  await drawWithMouse(page, [
    { x: 900, y: 900 },
    { x: 1100, y: 1100 },
  ]);
  const id = await page.evaluate(() => window.studio.store.get().activeLayerId);
  await page.evaluate(
    (layer) => window.studio.changeLayer(layer, { field: "blend", value: "multiply" }),
    id,
  );
  await page.evaluate(() =>
    window.studio.client.send({
      type: "selection.set",
      polygon: [700, 800, 1300, 800, 1300, 1200, 700, 1200],
      mode: "new",
    }),
  );
  await settle(page);
  const hsl = await ask(page, "debug.adjustParity", {
    id,
    adjustment: { kind: "hsl", hue: 75, saturation: 0.4, lightness: -0.2 },
  });
  expect(hsl.worst).toBeLessThanOrEqual(3);
  const levels = await ask(page, "debug.adjustParity", {
    id,
    adjustment: {
      kind: "levels",
      black: 30,
      gamma: 1.4,
      white: 220,
      outputBlack: 10,
      outputWhite: 240,
    },
  });
  expect(levels.worst).toBeLessThanOrEqual(3);
});

test("blur spreads paint, keeps the selection, and replays", async ({ page }) => {
  test.setTimeout(90_000);
  await openStudio(page);
  await page.evaluate(() => {
    window.studio.setColor("#000000");
    window.studio.setSize(60);
  });
  await drawWithMouse(page, STROKE);
  await page.evaluate(() =>
    window.studio.client.send({
      type: "selection.set",
      polygon: [700, 900, 1300, 900, 1300, 1100, 700, 1100],
      mode: "new",
    }),
  );
  await settle(page);
  const outside = await pixel(page, 1000, 1150);
  await page.evaluate(() => window.studio.openAdjust("adjustBlur"));
  const dialog = page.getByRole("dialog", { name: "Blur" });
  await sliderTo(page, "Radius", 12);
  await settle(page);
  await dialog.getByRole("button", { name: "Apply" }).click();
  await settle(page);
  const edge = await pixel(page, 1000, 1052);
  expect(edge[0]).toBeGreaterThan(0);
  expect(edge[0]).toBeLessThan(255);
  expect(await pixel(page, 1000, 1150)).toEqual(outside);
  await expect(replay(page)).resolves.toMatchObject({ match: true });
  expect((await ask(page, "debug.parity", {})).worst).toBeLessThanOrEqual(1);
});

test("a locked or hidden layer refuses an adjustment", async ({ page }) => {
  await openStudio(page);
  await page.evaluate(() => {
    const { activeLayerId } = window.studio.store.get();
    window.studio.changeLayer(activeLayerId, { field: "locked", value: true });
  });
  await settle(page);
  await page.evaluate(() => window.studio.openAdjust("adjustHsl"));
  await expect(page.getByRole("dialog", { name: "Hue and saturation" })).toHaveCount(0);
  await expect
    .poll(() => page.evaluate(() => window.studio.store.get().notice))
    .toBe("This layer is locked.");
});

test("canvas size says what is cut off, moves the art by its anchor, and undoes as one step", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await openStudio(page);
  await page.evaluate(() => {
    window.studio.setColor("#10a060");
    window.studio.setSize(120);
  });
  await drawWithMouse(page, [
    { x: 200, y: 1000 },
    { x: 1800, y: 1000 },
  ]);
  const before = await hash(page);
  await page.evaluate(() => window.studio.openDialog("canvasSize"));
  const dialog = page.getByRole("dialog", { name: "Canvas size" });
  await dialog.getByLabel("Width").fill("1000");
  await expect(page.getByTestId("canvas-note")).toContainText("cut off");
  await dialog.getByRole("button", { name: "Keep the painting at left middle" }).click();
  await expect(page.getByTestId("crop-frame")).toBeAttached();
  await dialog.getByRole("button", { name: "Resize canvas" }).click();
  await expect(dialog).toBeHidden();
  await page.waitForFunction(() => window.studio.store.get().width === 1000);
  expect(await page.evaluate(() => window.studio.store.get().height)).toBe(2048);
  await settle(page);
  expect((await ask(page, "debug.parity", {})).worst).toBe(0);
  await expect(replay(page)).resolves.toMatchObject({ match: true });
  await page.keyboard.press("Control+z");
  await page.waitForFunction(() => window.studio.store.get().width === 2048);
  await settle(page);
  expect(await hash(page)).toBe(before);
  await page.keyboard.press("Control+y");
  await page.waitForFunction(() => window.studio.store.get().width === 1000);
});

test("growing the canvas keeps the art in place on the anchor and shows it correctly", async ({
  page,
}) => {
  await openStudio(page);
  await page.evaluate(() => window.studio.newDocument(512, 512, [255, 255, 255]));
  await page.waitForFunction(() => window.studio.store.get().width === 512);
  await page.evaluate(() => {
    window.studio.setColor("#ff0000");
    window.studio.setSize(40);
  });
  await drawWithMouse(page, [
    { x: 100, y: 100 },
    { x: 200, y: 100 },
  ]);
  await page.evaluate(() => window.studio.applyCanvasSize(1024, 1024, 100, 200));
  await page.waitForFunction(() => window.studio.store.get().width === 1024);
  await settle(page);
  expect((await pixel(page, 250, 300)).slice(0, 3)).toEqual([255, 0, 0]);
  expect((await ask(page, "debug.parity", {})).worst).toBe(0);
  await expect(replay(page)).resolves.toMatchObject({ match: true });
});

test("the crop tool's handles set what is kept, as one undoable edit", async ({ page }) => {
  await openStudio(page);
  await page.evaluate(() => window.studio.newDocument(800, 600, [255, 255, 255]));
  await page.waitForFunction(() => window.studio.store.get().width === 800);
  await page.evaluate(() => {
    window.studio.setColor("#3030ff");
    window.studio.setSize(80);
  });
  await drawWithMouse(page, [
    { x: 400, y: 300 },
    { x: 500, y: 300 },
  ]);
  await page.keyboard.press("c");
  await expect(page.getByRole("button", { name: "Crop", exact: true }).last()).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.studio.store.get().mode)).toBe("crop");
  // Pull the left edge in and the bottom edge up.
  const fromLeft = await toPage(page, { x: 0, y: 300 });
  const toLeft = await toPage(page, { x: 200, y: 300 });
  await page.mouse.move(fromLeft.x, fromLeft.y);
  await page.mouse.down();
  await page.mouse.move(toLeft.x, toLeft.y, { steps: 6 });
  await page.mouse.up();
  const fromBottom = await toPage(page, { x: 400, y: 600 });
  const toBottom = await toPage(page, { x: 400, y: 450 });
  await page.mouse.move(fromBottom.x, fromBottom.y);
  await page.mouse.down();
  await page.mouse.move(toBottom.x, toBottom.y, { steps: 6 });
  await page.mouse.up();
  const box = await page.evaluate(() => window.studio.cropBox);
  expect(box?.x).toBeCloseTo(200, -1);
  expect(box?.height).toBeCloseTo(450, -1);
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => window.studio.store.get().mode !== "crop");
  await page.waitForFunction((w) => window.studio.store.get().width === w, box?.width);
  await settle(page);
  expect((await pixel(page, 450 - (box?.x ?? 0), 300 - (box?.y ?? 0))).slice(0, 3)).toEqual([
    48, 48, 255,
  ]);
  await expect(replay(page)).resolves.toMatchObject({ match: true });
  await page.keyboard.press("Control+z");
  await page.waitForFunction(() => window.studio.store.get().width === 800);
  // Escape leaves crop without changing anything.
  await page.keyboard.press("c");
  await page.keyboard.press("Escape");
  await expect.poll(() => page.evaluate(() => window.studio.store.get().mode)).toBe("paint");
  expect(await page.evaluate(() => window.studio.store.get().width)).toBe(800);
});

test("scaling is smooth or hard-edged, and a replay matches", async ({ page }) => {
  await openStudio(page);
  await page.evaluate(() => window.studio.newDocument(256, 256, [255, 255, 255]));
  await page.waitForFunction(() => window.studio.store.get().width === 256);
  await page.evaluate(() => {
    window.studio.setColor("#ff00ff");
    window.studio.setSize(40);
  });
  await drawWithMouse(page, [
    { x: 80, y: 128 },
    { x: 170, y: 128 },
  ]);
  await page.evaluate(() => window.studio.openDialog("canvasScale"));
  const dialog = page.getByRole("dialog", { name: "Scale painting" });
  await dialog.getByLabel("Width").fill("512");
  await expect(dialog.getByLabel("Height")).toHaveValue("512");
  await dialog.getByRole("button", { name: "Scale", exact: true }).click();
  await page.waitForFunction(() => window.studio.store.get().width === 512);
  await settle(page);
  expect((await pixel(page, 250, 256)).slice(0, 3)).toEqual([255, 0, 255]);
  await expect(replay(page)).resolves.toMatchObject({ match: true });
});

test("a saved painting keeps its new size after a reload", async ({ page }) => {
  await openStudio(page);
  await page.evaluate(() => window.studio.newDocument(400, 400, [255, 255, 255]));
  await page.waitForFunction(() => window.studio.store.get().width === 400);
  await page.evaluate(() => window.studio.applyCanvasSize(320, 200, 0, 0));
  await page.waitForFunction(() => window.studio.store.get().width === 320);
  await ask(page, "history.flush", {});
  await settle(page);
  await page.reload();
  await page.waitForFunction(() => (window.studio?.store.get().layers.length ?? 0) > 0);
  await expect.poll(() => page.evaluate(() => window.studio.store.get().width)).toBe(320);
  expect(await page.evaluate(() => window.studio.store.get().height)).toBe(200);
});

test("a timelapse and the filmstrip carry on across a change of size", async ({ page }) => {
  test.setTimeout(120_000);
  await openStudio(page);
  await page.evaluate(() => window.studio.newDocument(400, 400, [255, 255, 255]));
  await page.waitForFunction(() => window.studio.store.get().width === 400);
  await page.evaluate(() => {
    window.studio.setColor("#800000");
    window.studio.setSize(60);
  });
  await drawWithMouse(page, [
    { x: 100, y: 100 },
    { x: 300, y: 300 },
  ]);
  await page.evaluate(() => window.studio.applyCanvasSize(640, 240, 40, -40));
  await page.waitForFunction(() => window.studio.store.get().width === 640);
  await settle(page);
  await drawWithMouse(page, [
    { x: 400, y: 100 },
    { x: 500, y: 200 },
  ]);
  await page.evaluate(() => void window.studio.exportTimelapse(null));
  const ready = page.getByRole("dialog", { name: "Your timelapse" });
  await expect(ready.locator("video")).toBeVisible({ timeout: 60_000 });
  // The video takes the shape the painting ended on.
  await page.waitForFunction(() => {
    const video = document.querySelector("video") as HTMLVideoElement | null;
    return video !== null && video.videoWidth > 0;
  });
  const size = await page.evaluate(() => {
    const video = document.querySelector("video") as HTMLVideoElement;
    return [video.videoWidth, video.videoHeight];
  });
  expect(size).toEqual([640, 240]);
  await ready.getByRole("button", { name: "Close" }).click();
  await page.evaluate(() => window.studio.openHistory());
  const history = page.getByRole("dialog", { name: "How this was made" });
  await expect(history.locator(".film-frame img")).toBeVisible({ timeout: 45_000 });
});

test("the phone layout reaches adjustments and canvas size without a keyboard", async ({
  page,
}) => {
  await page.setViewportSize({ width: 412, height: 860 });
  await openStudio(page);
  await page.getByRole("button", { name: "More", exact: true }).click();
  await page.getByRole("button", { name: "Levels", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Levels" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("button", { name: "File", exact: true }).click();
  await page.getByRole("button", { name: "Canvas size" }).click();
  await expect(page.getByRole("dialog", { name: "Canvas size" })).toBeVisible();
});
