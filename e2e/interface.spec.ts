import { expect, test } from "@playwright/test";

import {
  drawWithMouse,
  hash,
  IMAGES_URL,
  MODEL_ID,
  MODELS_URL,
  openStudio,
  settle,
  solidPng,
  STROKE,
} from "./helpers";

const GREEN = "rgb(20, 200, 40)";

async function circleWithMouse(page: import("@playwright/test").Page): Promise<void> {
  const points = [];
  for (let step = 0; step <= 20; step += 1) {
    const angle = (step / 20) * Math.PI * 2;
    points.push({ x: 1200 + Math.cos(angle) * 300, y: 900 + Math.sin(angle) * 300 });
  }
  await drawWithMouse(page, points);
}

test("a new painting is one button away, and shows the sheet it will make", async ({ page }) => {
  await openStudio(page);
  await drawWithMouse(page, STROKE);
  await page.getByRole("button", { name: "New painting" }).click();
  const dialog = page.getByRole("dialog", { name: "New painting" });
  await expect(dialog).not.toContainText("replaces");
  await dialog.getByRole("button", { name: "Wide", exact: true }).click();
  await dialog.getByRole("button", { name: "Large", exact: true }).click();
  await expect(dialog.locator(".sheet")).toHaveCSS("width", "220px");
  await expect(dialog).toContainText("4096 × 2304 pixels");
  await dialog.getByRole("button", { name: "Start painting" }).click();
  await page.waitForFunction(() => window.studio.store.get().width === 4096);
  expect(await page.evaluate(() => window.studio.store.get().height)).toBe(2304);
  await expect(dialog).toBeHidden();
});

test("right-clicking the canvas offers what the keyboard does", async ({ page }) => {
  await openStudio(page);
  await drawWithMouse(page, STROKE);
  await page.mouse.click(640, 450, { button: "right" });
  const menu = page.getByRole("menu", { name: "Canvas" });
  await expect(menu.getByRole("menuitem", { name: /Undo/ })).toBeEnabled();
  await expect(menu.getByRole("menuitem", { name: /Deselect/ })).toBeDisabled();
  await menu.getByRole("menuitem", { name: /Select all/ }).click();
  await expect(menu).toBeHidden();
  await page.waitForFunction(() => window.studio.store.get().hasSelection);
});

test("a menu picks a color from exactly where it was opened", async ({ page }) => {
  await openStudio(page);
  await page.evaluate(() => window.studio.setColor("#c81e1e"));
  await page.evaluate(() => window.studio.setSize(80));
  await drawWithMouse(page, STROKE);
  await settle(page);
  await page.evaluate(() => window.studio.setColor("#000000"));
  const spot = await page.evaluate(() => {
    const { view } = window.studio;
    return { x: 700 * view.zoom + view.x, y: 700 * view.zoom + view.y };
  });
  await page.mouse.click(spot.x, spot.y, { button: "right" });
  await page.getByRole("menuitem", { name: /Pick this color/ }).click();
  await expect.poll(() => page.evaluate(() => window.studio.store.get().color)).not.toBe("#000000");
});

test("a pen held still mid-stroke does not open a menu over it", async ({ page }) => {
  await openStudio(page);
  const canvas = page.locator("canvas.surface");
  await canvas.dispatchEvent("pointerdown", {
    pointerId: 7,
    pointerType: "pen",
    button: 0,
    buttons: 1,
    pressure: 0.5,
    clientX: 640,
    clientY: 450,
    bubbles: true,
  });
  await canvas.dispatchEvent("contextmenu", { clientX: 640, clientY: 450, bubbles: true });
  await expect(page.getByRole("menu")).toHaveCount(0);
  await canvas.dispatchEvent("pointerup", {
    pointerId: 7,
    pointerType: "pen",
    button: 0,
    clientX: 640,
    clientY: 450,
    bubbles: true,
  });
});

test("a layer has its own menu, and can rename from it", async ({ page }) => {
  await openStudio(page);
  await page.getByRole("button", { name: "Select Layer 1" }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Rename" }).click();
  const name = page.getByLabel("Name");
  await expect(name).toBeFocused();
  await name.fill("Sketch");
  await page.keyboard.press("Tab");
  await page.waitForFunction(() => window.studio.store.get().layers[0]?.name === "Sketch");
});

test("dragging a layer moves it in the stack, as one undo step", async ({ page }) => {
  await openStudio(page);
  await page.getByRole("button", { name: "Add layer" }).click();
  await page.waitForFunction(() => window.studio.store.get().layers.length === 2);
  const names = () => page.evaluate(() => window.studio.store.get().layers.map(({ name }) => name));
  const before = await names();
  const top = await page.getByRole("button", { name: `Select ${before[1]}` }).boundingBox();
  const bottom = await page.getByRole("button", { name: `Select ${before[0]}` }).boundingBox();
  if (top === null || bottom === null) throw new Error("The layers are not on screen.");
  await page.mouse.move(top.x + 24, top.y + 24);
  await page.mouse.down();
  await page.mouse.move(top.x + 24, bottom.y + 20, { steps: 6 });
  await page.mouse.move(top.x + 24, bottom.y + 50, { steps: 3 });
  await page.mouse.up();
  await expect.poll(names).toEqual([before[1], before[0]]);
});

test("the hand tool moves the view with an ordinary press", async ({ page }) => {
  await openStudio(page);
  const painted = await hash(page);
  await page.getByRole("button", { name: "Hand", exact: true }).click();
  const before = await page.evaluate(() => window.studio.view.x);
  await drawWithMouse(page, STROKE);
  expect(await page.evaluate(() => window.studio.view.x)).not.toBe(before);
  expect(await hash(page)).toBe(painted);
});

test("zoom controls work without a wheel", async ({ page }) => {
  await openStudio(page);
  const zoom = () => page.evaluate(() => window.studio.view.zoom);
  const before = await zoom();
  await page.getByRole("button", { name: "Zoom in" }).click();
  expect(await zoom()).toBeGreaterThan(before);
  const readout = page.getByRole("button", { name: "Actual size" });
  await expect(readout).toHaveText(`${Math.round((await zoom()) * 100)}%`);
  await readout.click();
  expect(await zoom()).toBeCloseTo(1, 5);
  await expect(readout).toHaveText("100%");
});

test("the model picker narrows as you type", async ({ page }) => {
  await openStudio(page);
  const architecture = { input_modalities: ["text", "image"], output_modalities: ["image"] };
  await page.route(MODELS_URL, (route) =>
    route.fulfill({
      json: {
        data: [
          { id: MODEL_ID, name: "Sunburst", architecture },
          { id: "black-forest-labs/flux-3-image", name: "FLUX 3 Image", architecture },
          { id: "qwen/qwen-image-3", name: "Qwen", architecture },
        ],
      },
    }),
  );
  await page.getByRole("button", { name: "Assist", exact: true }).click();
  const box = page.getByRole("combobox", { name: "Model" });
  await box.click();
  await box.fill("flux");
  const options = page.getByRole("listbox", { name: "Model" }).getByRole("option");
  await expect(options).toHaveCount(1);
  await options.first().click();
  await expect
    .poll(() => page.evaluate(() => window.studio.store.get().model))
    .toBe("black-forest-labs/flux-3-image");
  await expect(box).toHaveValue("FLUX 3 Image");
});

test("marks direct a suggestion and are never paint", async ({ page }) => {
  await openStudio(page);
  const png = await solidPng(page, GREEN);
  const bodies: { prompt: string; input_references: unknown[] }[] = [];
  await page.route(IMAGES_URL, (route) => {
    bodies.push(route.request().postDataJSON());
    return route.fulfill({ json: { data: [{ b64_json: png }] } });
  });
  await drawWithMouse(page, STROKE);
  await settle(page);
  const painted = await hash(page);

  await page.getByRole("button", { name: "Mark up" }).click();
  await circleWithMouse(page);
  await expect.poll(() => page.evaluate(() => window.studio.store.get().markCount)).toBe(1);
  await expect(page.getByTestId("marks").locator("path")).toHaveCount(1);
  expect(await hash(page)).toBe(painted);
  expect(await page.evaluate(() => window.studio.store.get().canUndo)).toBe(true);

  await page.getByRole("button", { name: "Suggest", exact: true }).click();
  await expect(page.getByRole("button", { name: "Accept" })).toBeVisible({ timeout: 20_000 });
  expect(bodies[0]?.prompt).toContain("bright red marks");
  // Whatever the marks reach, the model gets the room to act on them.
  expect(await page.evaluate(() => window.studio.store.get().assist.edit)).toEqual({
    x: 0,
    y: 0,
    width: 2048,
    height: 2048,
  });
  await expect(page.locator(".mark-overlay")).toHaveAttribute("data-hidden", "true");

  await page.getByRole("button", { name: "Accept" }).click();
  await expect.poll(() => page.evaluate(() => window.studio.store.get().markCount)).toBe(0);
});

test("undo takes back a mark while marking, and leaves the painting's history alone", async ({
  page,
}) => {
  await openStudio(page);
  await drawWithMouse(page, STROKE);
  await settle(page);
  const painted = await hash(page);
  await page.getByRole("button", { name: "Mark up" }).click();
  await circleWithMouse(page);
  await page.keyboard.press("Control+z");
  await expect.poll(() => page.evaluate(() => window.studio.store.get().markCount)).toBe(0);
  await settle(page);
  expect(await hash(page)).toBe(painted);
});

test("a prompt is cleared once its suggestion is accepted, and kept for another try", async ({
  page,
}) => {
  await openStudio(page);
  const png = await solidPng(page, GREEN);
  await page.route(IMAGES_URL, (route) => route.fulfill({ json: { data: [{ b64_json: png }] } }));
  const prompt = page.getByLabel("Prompt");
  await prompt.fill("Add a sun");
  await page.getByRole("button", { name: "Suggest", exact: true }).click();
  await page.getByRole("button", { name: "Dismiss" }).click();
  await expect(prompt).toHaveValue("Add a sun");
  await page.getByRole("button", { name: "Suggest", exact: true }).click();
  await page.getByRole("button", { name: "Accept" }).click();
  await expect(prompt).toHaveValue("");
});
