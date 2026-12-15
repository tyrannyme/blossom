import { readFileSync } from "node:fs";

import { expect, test, type Page } from "@playwright/test";
import { strFromU8, unzipSync, zipSync } from "fflate";

import { Painting } from "../src/engine/painting";
import { encodeProjectFile } from "../src/engine/project-file";
import {
  ask,
  drawWithMouse,
  FAKE_KEY,
  hash,
  IMAGES_URL,
  openStudio,
  pixel,
  settle,
  shown,
  solidPng,
  STROKE,
  toPage,
} from "./helpers";

test.use({ viewport: { width: 1440, height: 900 } });

const layerNames = (page: Page) =>
  page.evaluate(() => window.studio.store.get().layers.map(({ name }) => name));

const VIEWPORTS = [
  { width: 1280, height: 641 },
  { width: 1366, height: 768 },
  { width: 1920, height: 1080 },
];

for (const viewport of VIEWPORTS) {
  test(`nothing runs off a ${viewport.width} by ${viewport.height} window`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await openStudio(page);
    const problems = await page.evaluate(() =>
      [...document.querySelectorAll("button, input")]
        .filter((element) => {
          const { width, height, left, right, top, bottom } = element.getBoundingClientRect();
          if (width === 0 || height === 0 || element.closest(".dock-pane, .layer-list") !== null) {
            return false;
          }
          return left < 0 || top < 0 || right > innerWidth || bottom > innerHeight;
        })
        .map((element) => element.getAttribute("aria-label") ?? element.textContent),
    );
    expect(problems).toEqual([]);
    const canvas = await page.locator("canvas.surface").boundingBox();
    const dock = await page.locator(".dock").boundingBox();
    expect((canvas?.x ?? 0) + (canvas?.width ?? 0)).toBeLessThanOrEqual(dock?.x ?? 0);
  });
}

test("the view controls follow zoom, rotation and mirroring independently", async ({ page }) => {
  await openStudio(page);
  const zoom = page.getByRole("button", { name: "Actual size" });
  const mirror = page.getByRole("button", { name: "Mirror view" });
  await page.evaluate(() => window.studio.setView({ x: 11, y: 20, zoom: 1.236, rotation: 0 }));
  await expect(zoom).toHaveText("124%");
  await page.evaluate(() => window.studio.rotateBy(Math.PI / 4));
  const rotation = page.getByRole("button", { name: "Turned 45 degrees. Reset rotation" });
  await expect(rotation).toBeEnabled();
  await mirror.click();
  await expect(mirror).toHaveAttribute("aria-pressed", "true");
  await rotation.click();
  await expect(page.locator(".readout.rotation")).toBeDisabled();
  await expect(page.locator(".readout.rotation")).toBeHidden();
  await expect(zoom).toHaveText("124%");
  await expect(mirror).toHaveAttribute("aria-pressed", "true");
});

test("the desktop docks its panels, and has no floating ones", async ({ page }) => {
  await openStudio(page);
  await expect(page.getByRole("navigation", { name: "Menu" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Layers" })).toBeVisible();
  await expect(page.locator(".layer-stack")).toHaveCount(0);
  await expect(page.locator(".edge-sliders")).toHaveCount(0);
});

test("the File menu makes a new painting", async ({ page }) => {
  await openStudio(page);
  await page.getByRole("button", { name: "File", exact: true }).click();
  await page.getByRole("menuitem", { name: /New painting/ }).click();
  await page.getByRole("button", { name: "Wide", exact: true }).click();
  await page.getByRole("button", { name: "Start painting" }).click();
  await page.waitForFunction(() => window.studio.store.get().height === 1152);
  expect(await page.evaluate(() => window.studio.store.get().width)).toBe(2048);
});

test("a menu title opens, and pressing it again closes", async ({ page }) => {
  await openStudio(page);
  const edit = page.getByRole("button", { name: "Edit", exact: true });
  await edit.click();
  await expect(page.getByRole("menu", { name: "Edit" })).toBeVisible();
  await edit.click();
  await expect(page.getByRole("menu")).toHaveCount(0);
});

test("moving along the menu bar switches menus", async ({ page }) => {
  await openStudio(page);
  await page.getByRole("button", { name: "File", exact: true }).click();
  await page.getByRole("button", { name: "View", exact: true }).hover();
  await expect(page.getByRole("menu", { name: "View" })).toBeVisible();
  await expect(page.getByRole("menu", { name: "File" })).toHaveCount(0);
});

test("a layer renames in place by double-clicking", async ({ page }) => {
  await openStudio(page);
  await page.getByRole("button", { name: "Select Layer 1" }).dblclick();
  const name = page.getByLabel("Name", { exact: true });
  await name.fill("Sketch");
  await name.press("Enter");
  await expect.poll(() => layerNames(page)).toEqual(["Sketch"]);
});

test("Shift picks a run of layers, and they merge or delete together", async ({ page }) => {
  await openStudio(page);
  const add = page.getByRole("button", { name: "Add layer" });
  await add.click();
  await add.click();
  await expect.poll(async () => (await layerNames(page)).length).toBe(3);
  await page.getByRole("button", { name: "Select Layer 1" }).click({ modifiers: ["Shift"] });
  await expect
    .poll(() => page.evaluate(() => window.studio.store.get().selectedLayers.length))
    .toBe(3);
  await page.getByRole("button", { name: "Merge selected" }).click();
  await expect.poll(async () => (await layerNames(page)).length).toBe(1);
  await page.keyboard.press("Control+z");
  await expect.poll(async () => (await layerNames(page)).length).toBe(3);
});

test("a group gathers layers, collapses, and hides them together", async ({ page }) => {
  await openStudio(page);
  await page.getByRole("button", { name: "Add layer" }).click();
  await expect.poll(async () => (await layerNames(page)).length).toBe(2);
  await page.getByRole("button", { name: "Select Layer 1" }).click({ modifiers: ["Shift"] });
  await page.getByRole("button", { name: "New group" }).click();
  await expect(page.getByRole("button", { name: "Select Group 1" })).toBeVisible();

  await page.getByRole("button", { name: "Close Group 1" }).click();
  await expect(page.getByRole("button", { name: "Select Layer 1" })).toHaveCount(0);

  await page.getByRole("button", { name: "Hide Group 1" }).click();
  await expect
    .poll(() => page.evaluate(() => window.studio.store.get().layers.every(({ shown }) => !shown)))
    .toBe(true);
});

test("dragging a row reorders the layers", async ({ page }) => {
  await openStudio(page);
  await page.getByRole("button", { name: "Add layer" }).click();
  await expect.poll(async () => (await layerNames(page)).length).toBe(2);
  const before = await layerNames(page);
  const top = await page.getByRole("button", { name: `Select ${before[1]}` }).boundingBox();
  const bottom = await page.getByRole("button", { name: `Select ${before[0]}` }).boundingBox();
  if (top === null || bottom === null) throw new Error("The rows are not on screen.");
  await page.mouse.move(top.x + 80, top.y + 16);
  await page.mouse.down();
  await page.mouse.move(top.x + 80, bottom.y + 30, { steps: 8 });
  await page.mouse.up();
  await expect.poll(() => layerNames(page)).toEqual([before[1], before[0]]);
});

test("a locked layer refuses paint and says why", async ({ page }) => {
  await openStudio(page);
  const clean = await hash(page);
  await page.getByRole("button", { name: "Lock layer" }).click();
  await settle(page);
  await drawWithMouse(page, STROKE);
  expect(await hash(page)).toBe(clean);
  await expect(page.getByRole("status")).toHaveText("This layer is locked.");
});

test("a typed color code is what paints", async ({ page }) => {
  await openStudio(page);
  await page.getByLabel("Color code").fill("#ff0000");
  await expect.poll(() => page.evaluate(() => window.studio.store.get().color)).toBe("#ff0000");
});

test("Delete empty layers clears out the clutter", async ({ page }) => {
  await openStudio(page);
  await drawWithMouse(page, STROKE);
  const add = page.getByRole("button", { name: "Add layer" });
  await add.click();
  await add.click();
  await expect.poll(async () => (await layerNames(page)).length).toBe(3);
  await page.getByRole("button", { name: "Layer", exact: true }).click();
  await page.getByRole("menuitem", { name: "Delete empty layers" }).click();
  await expect.poll(async () => (await layerNames(page)).length).toBe(1);
});

test("a new painting can be transparent, and shows and exports that way", async ({ page }) => {
  await openStudio(page);
  await page.getByRole("button", { name: "File", exact: true }).click();
  await page.getByRole("menuitem", { name: /New painting/ }).click();
  await page.getByRole("button", { name: "Custom", exact: true }).click();
  await page.getByLabel("Width").fill("512");
  await page.getByLabel("Height").fill("512");
  await page.getByRole("radio", { name: "Transparent" }).click();
  await page.getByRole("button", { name: "Start painting" }).click();
  await page.waitForFunction(() => window.studio.store.get().paper === null);
  await page.waitForFunction(() => window.studio.store.get().width === 512);

  await page.evaluate(() => window.studio.fit());
  await page.waitForTimeout(100);
  const corners = await page.evaluate(async () => {
    const { x, y, zoom } = window.studio.view;
    const at = (cx: number, cy: number) =>
      window.studio.client.request("debug.screen", { x: x + cx * zoom, y: y + cy * zoom });
    const seen = [];
    for (let step = 0; step < 16; step += 1) seen.push(await at(20 + step * 9, 40));
    return seen.map((pixel) => pixel[0]);
  });
  expect(new Set(corners).size).toBeGreaterThan(1);

  const alpha = await page.evaluate(async () => {
    const bytes = await window.studio.client.request("file.export", {});
    const bitmap = await createImageBitmap(new Blob([bytes]));
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext("2d") as OffscreenCanvasRenderingContext2D;
    context.drawImage(bitmap, 0, 0);
    return context.getImageData(10, 10, 1, 1).data[3];
  });
  expect(alpha).toBe(0);
});

test("a colored background is what the canvas shows, and survives a reload", async ({ page }) => {
  await openStudio(page);
  await page.getByRole("button", { name: "File", exact: true }).click();
  await page.getByRole("menuitem", { name: /New painting/ }).click();
  await page.getByRole("radio", { name: "Black" }).click();
  await page.getByRole("button", { name: "Start painting" }).click();
  await page.waitForFunction(() => window.studio.store.get().paper?.[0] === 0);
  await expect(pixel(page, 100, 100)).resolves.toEqual([0, 0, 0, 255]);
  await ask(page, "debug.flush", {});
  await page.reload();
  await page.waitForFunction(() => window.studio?.store.get().paper?.[0] === 0);
  await expect(pixel(page, 100, 100)).resolves.toEqual([0, 0, 0, 255]);
});

test("the background can be changed later, as one undo", async ({ page }) => {
  await openStudio(page);
  await page.getByRole("button", { name: "File", exact: true }).click();
  await page.getByRole("menuitem", { name: /Paper/ }).click();
  await page.getByRole("radio", { name: "Black" }).click();
  await page.getByRole("button", { name: "Use this paper" }).click();
  await expect.poll(() => pixel(page, 50, 50)).toEqual([0, 0, 0, 255]);
  await page.keyboard.press("Control+z");
  await expect.poll(() => pixel(page, 50, 50)).toEqual([255, 255, 255, 255]);
});

test("the GPU matches the engine on a transparent painting with blend modes", async ({ page }) => {
  await openStudio(page);
  await page.evaluate(() => {
    window.studio.newDocument(1024, 1024, null);
  });
  await page.waitForFunction(() => window.studio.store.get().paper === null);
  await page.evaluate(() => window.studio.setSize(200));
  await drawWithMouse(page, [
    { x: 200, y: 400 },
    { x: 800, y: 500 },
  ]);
  await page.getByRole("button", { name: "Add layer" }).click();
  await page.waitForFunction(() => window.studio.store.get().layers.length === 2);
  await page.evaluate(() => {
    const { activeLayerId } = window.studio.store.get();
    window.studio.changeLayer(activeLayerId, { field: "blend", value: "multiply" });
    window.studio.setColor("#3366cc");
  });
  await drawWithMouse(page, [
    { x: 500, y: 100 },
    { x: 520, y: 900 },
  ]);
  await settle(page);
  const { worst } = await ask(page, "debug.parity", {});
  expect(worst).toBeLessThanOrEqual(3);
});

test("export lets you pick a background for that one image", async ({ page }) => {
  await openStudio(page);
  await page.getByRole("button", { name: "File", exact: true }).click();
  await page.getByRole("menuitem", { name: /^Export/ }).click();
  await page.getByRole("radio", { name: "Transparent" }).click();
  const download = page.waitForEvent("download");
  await page.getByRole("dialog").getByRole("button", { name: "Export", exact: true }).click();
  expect((await download).suggestedFilename()).toBe("Untitled.png");
  expect(await page.evaluate(() => window.studio.store.get().paper)).toEqual([255, 255, 255]);
});

test("the paint bucket fills up to a line on another layer, as one undo", async ({ page }) => {
  await openStudio(page);
  await page.evaluate(() => {
    window.studio.setColor("#000000");
    window.studio.setSize(30);
  });
  await drawWithMouse(page, [
    { x: 1000, y: 0 },
    { x: 1000, y: 2047 },
  ]);
  await page.getByRole("button", { name: "Select Layer 1" }).click();
  await page.getByRole("button", { name: "Add layer" }).click();
  await page.waitForFunction(() => window.studio.store.get().layers.length === 2);
  await page.getByRole("button", { name: "Paint bucket" }).click();
  await page.evaluate(() => window.studio.setColor("#ff0000"));
  await drawWithMouse(page, [{ x: 400, y: 900 }]);
  await settle(page);
  await expect.poll(() => pixel(page, 300, 300)).toEqual([255, 0, 0, 255]);
  await expect.poll(() => pixel(page, 1600, 300)).toEqual([255, 255, 255, 255]);
  await page.keyboard.press("Control+z");
  await expect.poll(() => pixel(page, 300, 300)).toEqual([255, 255, 255, 255]);
});

test("the left rail holds the colors, and they swap", async ({ page }) => {
  await openStudio(page);
  await page.evaluate(() => window.studio.setColor("#112233"));
  await page.getByRole("button", { name: "Swap colors" }).click();
  await expect
    .poll(() =>
      page.evaluate(() => {
        const { color, backgroundColor } = window.studio.store.get();
        return [color, backgroundColor];
      }),
    )
    .toEqual(["#ffffff", "#112233"]);
  await page.getByRole("button", { name: "Second color" }).click();
  await expect(page.getByRole("dialog", { name: "Second color" })).toBeVisible();
});

test("a suggestion says it is only a preview, and the prompt stays editable", async ({ page }) => {
  await openStudio(page);
  const png = await solidPng(page, "rgb(20, 200, 40)");
  await page.route(IMAGES_URL, (route) => route.fulfill({ json: { data: [{ b64_json: png }] } }));
  await drawWithMouse(page, STROKE);
  await page.getByRole("button", { name: "Suggest", exact: true }).click();
  await expect(page.getByRole("button", { name: "Accept" })).toBeVisible();
  await expect(page.locator(".preview-banner")).toContainText("not in your painting until");
  await expect(page.locator(".preview-chip")).toContainText("not added yet");
  await page.getByLabel("Prompt").fill("A different idea");
  await expect(page.getByRole("button", { name: "Another" })).toBeVisible();
});

test("the history keeps prompts, and a trace never holds the key", async ({ page }) => {
  await openStudio(page);
  const png = await solidPng(page, "rgb(20, 200, 40)");
  await page.route(IMAGES_URL, (route) =>
    route.fulfill({ json: { data: [{ b64_json: png }], usage: { cost: 0.02 } } }),
  );
  await drawWithMouse(page, STROKE);
  await page.getByLabel("Prompt").fill("Add a sun");
  await page.getByRole("button", { name: "Suggest", exact: true }).click();
  await page.getByRole("button", { name: "Accept" }).click();
  await settle(page);

  await page.getByRole("button", { name: "View", exact: true }).click();
  await page.getByRole("menuitem", { name: /History/ }).click();
  const list = page.getByRole("list", { name: "History of this painting" });
  await expect(list).toContainText("Add a sun");
  await expect(list).toContainText("Accepted the suggestion");
  await expect(list).toContainText("Painted");

  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export trace" }).click();
  const path = await (await download).path();
  const zip = unzipSync(new Uint8Array(readFileSync(path)));
  const trace = strFromU8(zip["trace.json"] as Uint8Array);
  expect(trace).toContain("Add a sun");
  expect(trace).not.toContain(FAKE_KEY);
  expect(Object.keys(zip).some((name) => name.endsWith("-sent.png"))).toBe(true);
  expect(Object.keys(zip).some((name) => name.endsWith("-result.png"))).toBe(true);
});

test("a trace holds only images from the painting it is about", async ({ page }) => {
  await openStudio(page);
  const png = await solidPng(page, "rgb(20, 200, 40)");
  await page.route(IMAGES_URL, (route) => route.fulfill({ json: { data: [{ b64_json: png }] } }));
  await drawWithMouse(page, STROKE);
  await page.getByRole("button", { name: "Suggest", exact: true }).click();
  await page.getByRole("button", { name: "Accept" }).click();
  await settle(page);
  await page.evaluate(() => window.studio.newDocument(512, 512));
  await expect.poll(() => page.evaluate(() => window.studio.store.get().width)).toBe(512);
  const download = page.waitForEvent("download");
  await page.evaluate(() => window.studio.exportTrace());
  const zip = unzipSync(new Uint8Array(readFileSync(await (await download).path())));
  expect(Object.keys(zip)).toEqual(["trace.json"]);
});

test("the history comes back with a saved painting", async ({ page }) => {
  await openStudio(page);
  await drawWithMouse(page, STROKE);
  await ask(page, "debug.flush", {});
  await page.reload();
  await page.waitForFunction(() => window.studio?.store.get().layers.length > 0);
  const entries = await page.evaluate(() => window.studio.readJournal());
  expect(entries.some(({ kind }) => kind === "stroke")).toBe(true);
});

test("commands reach everything picked, and say how many", async ({ page }) => {
  await openStudio(page);
  await page.getByRole("button", { name: "Add layer" }).click();
  await expect.poll(async () => (await layerNames(page)).length).toBe(2);
  await page.getByRole("button", { name: "Select Layer 1" }).click({ modifiers: ["Shift"] });
  await expect(page.locator(".layer-count")).toHaveText("2 layers selected");
  await page.getByRole("button", { name: "Lock layer" }).click();
  await expect
    .poll(() => page.evaluate(() => window.studio.store.get().layers.every(({ locked }) => locked)))
    .toBe(true);
});

test("hiding a group keeps which of its layers were hidden", async ({ page }) => {
  await openStudio(page);
  await page.getByRole("button", { name: "Add layer" }).click();
  await expect.poll(async () => (await layerNames(page)).length).toBe(2);
  await page.getByRole("button", { name: "Hide Layer 1" }).click();
  await page.getByRole("button", { name: "Select Layer 1" }).click({ modifiers: ["Shift"] });
  await page.getByRole("button", { name: "New group" }).click();
  await page.getByRole("button", { name: "Hide Group 1" }).click();
  await page.getByRole("button", { name: "Show Group 1" }).click();
  await expect
    .poll(() => page.evaluate(() => window.studio.store.get().layers.map(({ visible }) => visible)))
    .toEqual([false, true]);
});

const FIXED = [
  "canvas.surface",
  ".prompt-row",
  '[aria-label="Prompt"]',
  ".request-button",
  ".layer-list",
  ".layer-row",
  ".layer-actions",
  ".options-bar",
];

const measure = (page: Page) =>
  page.evaluate(
    (selectors) =>
      selectors.map((selector) => {
        const { x, y, width, height } = (
          document.querySelector(selector) as Element
        ).getBoundingClientRect();
        return [selector, x, y, width, height];
      }),
    FIXED,
  );

test("nothing moves as a suggestion and a selection come and go", async ({ page }) => {
  await openStudio(page);
  const png = await solidPng(page, "rgb(20, 200, 40)");
  await page.route(IMAGES_URL, (route) =>
    route.fulfill({ json: { data: [{ b64_json: png }], usage: { cost: 0.02 } } }),
  );
  await page.getByRole("button", { name: "Add layer" }).click();
  await expect.poll(async () => (await layerNames(page)).length).toBe(2);
  await page.waitForTimeout(100);
  const idle = await measure(page);

  await page.getByRole("button", { name: "Select Layer 1" }).click({ modifiers: ["Shift"] });
  await expect(page.locator(".layer-count")).toHaveText("2 layers selected");
  expect(await measure(page)).toEqual(idle);
  await page.getByRole("button", { name: "Select Layer 1" }).click();

  await page.locator(".prompt-row").getByRole("button", { name: "Mark up" }).click();
  await drawWithMouse(page, STROKE);
  await page.locator(".prompt-row").getByRole("button", { name: "Mark up" }).click();
  expect(await measure(page)).toEqual(idle);

  await page.getByRole("button", { name: "Suggest", exact: true }).click();
  await expect(page.getByRole("button", { name: "Accept" })).toBeVisible();
  await page.waitForTimeout(100);
  expect(await measure(page)).toEqual(idle);

  await page.getByRole("button", { name: "Hide", exact: true }).click();
  await expect(page.getByRole("button", { name: "Show", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Accept" })).toBeVisible();
  expect(await measure(page)).toEqual(idle);

  await page.evaluate(() => window.studio.notify("A message"));
  await expect(page.locator(".toast")).toBeVisible();
  expect(await measure(page)).toEqual(idle);
});

test("painting tells you the suggestion is safe, and Accept stays put", async ({ page }) => {
  await openStudio(page);
  const png = await solidPng(page, "rgb(20, 200, 40)");
  await page.route(IMAGES_URL, (route) => route.fulfill({ json: { data: [{ b64_json: png }] } }));
  await drawWithMouse(page, STROKE);
  await page.getByRole("button", { name: "Suggest", exact: true }).click();
  const accept = page.getByRole("button", { name: "Accept" });
  await expect(accept).toBeVisible();
  const before = await accept.boundingBox();

  await page.getByRole("button", { name: "Add layer" }).click();
  await drawWithMouse(page, [
    { x: 300, y: 300 },
    { x: 500, y: 300 },
  ]);
  await expect(page.locator(".preview-banner")).toContainText("Your suggestion is safe");
  await expect(page.locator(".preview-badge")).toHaveText("Hidden");
  expect(await accept.boundingBox()).toEqual(before);

  await accept.click();
  await expect(page.locator(".preview-banner")).toHaveCount(0);
  await expect.poll(async () => (await layerNames(page)).length).toBeGreaterThan(2);
});

for (const [name, open, selector] of [
  [
    "a menu",
    (page: Page) => page.getByRole("button", { name: "File", exact: true }).click(),
    ".menu",
  ],
  ["a context menu", (page: Page) => page.mouse.click(600, 400, { button: "right" }), ".menu"],
  [
    "the color picker",
    (page: Page) => page.getByRole("button", { name: "Second color" }).click(),
    ".popover",
  ],
  [
    "a dropdown",
    (page: Page) => page.getByRole("combobox", { name: "Blend" }).click(),
    ".popup-list",
  ],
] as const) {
  test(`${name} animates in`, async ({ page }) => {
    await openStudio(page);
    await open(page);
    await expect(page.locator(selector)).toBeVisible();
    await expect(page.locator(selector)).toHaveCSS("animation-name", "pop-in");
  });
}

test("holding Alt turns the brush into an eyedropper until it is let go", async ({ page }) => {
  await openStudio(page);
  const canvas = page.locator("canvas.surface");
  await page.mouse.move(600, 400);
  await expect(page.locator(".cursor-mark")).not.toHaveCSS("display", "none");
  await page.keyboard.down("Alt");
  await expect(canvas).toHaveCSS("cursor", /svg\+xml.*2 22, crosshair/);
  await expect(page.locator(".cursor-mark")).toHaveCSS("display", "none");
  await page.keyboard.up("Alt");
  await expect(canvas).toHaveCSS("cursor", "none");
  await expect(page.locator(".cursor-mark")).not.toHaveCSS("display", "none");
});

test("Alt only means the eyedropper while a brush is in hand", async ({ page }) => {
  await openStudio(page);
  await page.getByRole("button", { name: "Select", exact: true }).click();
  await page.mouse.move(600, 400);
  await page.keyboard.down("Alt");
  await expect(page.locator("canvas.surface")).toHaveCSS("cursor", "crosshair");
  await page.keyboard.up("Alt");
});

test("the timelapse is a real video that shows the painting", async ({ page }) => {
  await openStudio(page);
  await page.evaluate(() => {
    window.studio.setColor("#ff0000");
    window.studio.setSize(200);
  });
  await drawWithMouse(page, [
    { x: 200, y: 200 },
    { x: 1800, y: 200 },
  ]);
  await settle(page);
  await page.getByRole("button", { name: "File", exact: true }).click();
  await page.getByRole("menuitem", { name: /^Export/ }).click();
  const dialog = page.getByRole("dialog", { name: "Export" });
  await dialog.getByRole("button", { name: "Timelapse", exact: true }).click();
  await expect(dialog).toContainText("Plays for about");
  await page.getByRole("button", { name: "All", exact: true }).click();
  await dialog.getByRole("button", { name: "Export", exact: true }).click();
  // The dialog goes straight away, and painting carries on while the video is made.
  await expect(dialog).toBeHidden();
  await drawWithMouse(page, [
    { x: 200, y: 1800 },
    { x: 800, y: 1800 },
  ]);
  // It plays first, so nothing has to be downloaded just to see how it came out.
  const ready = page.getByRole("dialog", { name: "Your timelapse" });
  await expect(ready.locator("video")).toBeVisible({ timeout: 60_000 });
  const download = page.waitForEvent("download");
  await ready.getByRole("link", { name: "Download" }).click();
  const file = await download;
  expect(file.suggestedFilename()).toMatch(/^Untitled timelapse\.(mp4|webm)$/);
  expect(readFileSync(await file.path()).length).toBeGreaterThan(1000);
  await expect(page.locator(".export-chip")).toHaveCount(0);
});

test("stopping an export leaves nothing running", async ({ page }) => {
  await openStudio(page);
  await drawWithMouse(page, STROKE);
  await settle(page);
  await page.evaluate(() => void window.studio.exportTimelapse(30));
  await expect(page.locator(".export-chip")).toBeVisible();
  await page.locator(".export-chip").getByRole("button", { name: "Cancel" }).click();
  await expect(page.locator(".export-chip")).toHaveCount(0);
});

test("history survives a reload, and a replay still matches afterward", async ({ page }) => {
  await openStudio(page);
  await drawWithMouse(page, STROKE);
  await settle(page);
  await ask(page, "history.flush", {});
  await page.reload();
  await page.waitForFunction(() => window.studio?.store.get().layers.length > 0);
  await drawWithMouse(page, [
    { x: 300, y: 300 },
    { x: 700, y: 400 },
  ]);
  await settle(page);
  expect((await ask(page, "history.info", {}))?.strokes).toBe(2);
  expect((await ask(page, "debug.replay", {})).match).toBe(true);
});

test("a new painting starts a new history, from its own background", async ({ page }) => {
  await openStudio(page);
  await drawWithMouse(page, STROKE);
  await settle(page);
  await page.evaluate(() => window.studio.newDocument(512, 512, [10, 20, 30]));
  await page.waitForFunction(() => window.studio.store.get().width === 512);
  await drawWithMouse(page, [
    { x: 100, y: 100 },
    { x: 300, y: 200 },
  ]);
  await settle(page);
  expect((await ask(page, "history.info", {}))?.strokes).toBe(1);
  expect((await ask(page, "debug.replay", {})).match).toBe(true);
});

test("a file can carry its history, or leave it behind", async ({ page }) => {
  await openStudio(page);
  await drawWithMouse(page, STROKE);
  await settle(page);
  const saved = (history: boolean) =>
    page.evaluate(async (keep) => {
      const bytes = await window.studio.client.request("file.save", { history: keep });
      return [...new Uint8Array(bytes)];
    }, history);
  const names = (bytes: number[]) => Object.keys(unzipSync(Uint8Array.from(bytes)));
  const withHistory = names(await saved(true));
  expect(withHistory.some((name) => name.startsWith("history/chunk"))).toBe(true);
  const without = await saved(false);
  expect(names(without).some((name) => name.startsWith("history/"))).toBe(false);
  const manifest = JSON.parse(
    strFromU8(unzipSync(Uint8Array.from(without))["manifest.json"] as Uint8Array),
  );
  expect(manifest.journal).toEqual([]);
});

test("a history reopens from a file, and replays", async ({ page }) => {
  await openStudio(page);
  await drawWithMouse(page, STROKE);
  await settle(page);
  await page.evaluate(async () => {
    const project = await window.studio.client.request("file.save", { history: true });
    await window.studio.client.request("file.open", { project, name: "Again" }, [project]);
  });
  await settle(page);
  expect((await ask(page, "history.info", {}))?.strokes).toBe(1);
  expect((await ask(page, "debug.replay", {})).match).toBe(true);
});

test("recording is decided when a painting starts, not when exporting", async ({ page }) => {
  await openStudio(page);
  await page.getByRole("button", { name: "File", exact: true }).click();
  await page.getByRole("menuitem", { name: /New painting/ }).click();
  await page.getByRole("switch", { name: /Record for a timelapse/ }).click();
  await page.getByRole("button", { name: "Start painting" }).click();
  await page.waitForFunction(() => !window.studio.store.get().historyEnabled);
  await drawWithMouse(page, STROKE);
  await settle(page);
  expect((await ask(page, "history.info", {}))?.strokes).toBe(0);
  await page.getByRole("button", { name: "File", exact: true }).click();
  await page.getByRole("menuitem", { name: /^Export/ }).click();
  const dialog = page.getByRole("dialog", { name: "Export" });
  await dialog.getByRole("button", { name: "Timelapse", exact: true }).click();
  await expect(dialog).toContainText("Recording is off");
  await expect(dialog.getByRole("button", { name: "Export", exact: true })).toBeDisabled();
});

test("stopping recording asks first, deletes it, and stops prompts being kept", async ({
  page,
}) => {
  await openStudio(page);
  await drawWithMouse(page, STROKE);
  await settle(page);
  await page.getByRole("button", { name: "File", exact: true }).click();
  await page.getByRole("menuitem", { name: /Delete recording/ }).click();
  await page.getByRole("button", { name: "Keep recording" }).click();
  expect((await ask(page, "history.info", {}))?.strokes).toBe(1);

  await page.getByRole("button", { name: "File", exact: true }).click();
  await page.getByRole("menuitem", { name: /Delete recording/ }).click();
  await page.getByRole("button", { name: "Delete recording" }).click();
  await page.waitForFunction(() => !window.studio.store.get().historyEnabled);
  await drawWithMouse(page, [
    { x: 300, y: 300 },
    { x: 700, y: 400 },
  ]);
  await settle(page);
  expect((await ask(page, "history.info", {}))?.strokes).toBe(0);
  expect(await page.evaluate(() => window.studio.readJournal())).toEqual([]);

  await page.getByRole("button", { name: "File", exact: true }).click();
  await page.getByRole("menuitem", { name: "Start recording" }).click();
  await page.waitForFunction(() => window.studio.store.get().historyEnabled);
  await drawWithMouse(page, STROKE);
  await settle(page);
  expect((await ask(page, "debug.replay", {})).match).toBe(true);
});

test("an enormous log collapses its older half, and still ends up the same", async ({ page }) => {
  test.setTimeout(120_000);
  await openStudio(page);
  await page.evaluate(async () => {
    const { client } = window.studio;
    for (let stroke = 0; stroke < 1400; stroke += 1) {
      client.send({
        type: "stroke.begin",
        settings: { tool: "paint", brush: "ink", color: [200, 20, 20], size: 8, opacity: 1 },
      });
      client.send({
        type: "stroke.samples",
        samples: [
          { x: 100 + (stroke % 900), y: 100 + (stroke % 700), pressure: 1 },
          { x: 130 + (stroke % 900), y: 110 + (stroke % 700), pressure: 1 },
        ],
      });
      client.send({ type: "stroke.end" });
    }
    await client.request("history.flush", {});
  });
  const before = await ask(page, "history.info", {});
  await page.evaluate(() => window.studio.collapseHistory());
  await expect
    .poll(async () => (await ask(page, "history.info", {}))?.strokes ?? 0, { timeout: 60_000 })
    .toBeLessThan(before?.strokes ?? 0);
  expect((await ask(page, "debug.replay", {})).match).toBe(true);
});

test("Escape closes History, which also has a visible way out", async ({ page }) => {
  await openStudio(page);
  await page.evaluate(() => window.studio.openHistory());
  await expect(page.getByRole("dialog", { name: "How this was made" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "How this was made" })).toHaveCount(0);
  await page.evaluate(() => window.studio.openHistory());
  await page.getByRole("button", { name: "Close", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "How this was made" })).toHaveCount(0);
});

test("the sliders stay in one place from tool to tool", async ({ page }) => {
  await openStudio(page);
  const sizeX = async (tool: string) => {
    await page.getByRole("button", { name: tool, exact: true }).click();
    const box = await page.getByRole("slider", { name: "Size" }).boundingBox();
    return box?.x;
  };
  const brush = await sizeX("Brush");
  expect(await sizeX("Eraser")).toBe(brush);
  expect(await sizeX("Smudge")).toBe(brush);
});

test("a single letter never spends money", async ({ page }) => {
  await openStudio(page);
  let requests = 0;
  await page.route(IMAGES_URL, (route) => {
    requests += 1;
    return route.abort();
  });
  await drawWithMouse(page, STROKE);
  await settle(page);
  await page.keyboard.press("g");
  await page.waitForTimeout(150);
  expect(requests).toBe(0);
  await expect.poll(() => page.evaluate(() => window.studio.store.get().assist.phase)).toBe("idle");
});

test("a space bar tap does not press the button last clicked", async ({ page }) => {
  await openStudio(page);
  const count = () => page.evaluate(() => window.studio.store.get().layers.length);
  await page.getByRole("button", { name: "Add layer" }).first().click();
  await expect.poll(count).toBe(2);
  const before = await count();
  await page.keyboard.press("Space");
  await page.waitForTimeout(100);
  expect(await count()).toBe(before);
});

test("something that is not a painting is refused before anything is replaced", async ({
  page,
}) => {
  await openStudio(page);
  await drawWithMouse(page, STROKE);
  await settle(page);
  await page.getByLabel("Open painting file").setInputFiles({
    name: "notes.blossom",
    mimeType: "application/octet-stream",
    buffer: Buffer.from("this is not a painting"),
  });
  await expect(page.getByRole("status")).toContainText("not a painting");
  await expect(page.getByRole("dialog", { name: "Replace this painting?" })).toHaveCount(0);
  await page.getByRole("button", { name: "Close message" }).click();
  await expect(page.getByRole("status")).toHaveCount(0);
});

test("a file dropped on the app opens as an image layer", async ({ page }) => {
  await openStudio(page);
  const png = await solidPng(page, "#20a040");
  await page.evaluate((encoded) => {
    const bytes = Uint8Array.from(atob(encoded), (character) => character.charCodeAt(0));
    const data = new DataTransfer();
    data.items.add(new File([bytes], "photo.png", { type: "image/png" }));
    window.dispatchEvent(new DragEvent("dragover", { dataTransfer: data, cancelable: true }));
    window.dispatchEvent(new DragEvent("drop", { dataTransfer: data, cancelable: true }));
  }, png);
  await expect
    .poll(() => page.evaluate(() => window.studio.store.get().layers.map(({ name }) => name)))
    .toContain("photo");
  await expect(page.locator(".drop-veil")).toHaveCount(0);
});

test("Shift joins a new press to the last stroke with a straight line", async ({ page }) => {
  await openStudio(page);
  await page.evaluate(() => window.studio.setSize(12));
  await drawWithMouse(page, [
    { x: 300, y: 300 },
    { x: 320, y: 300 },
  ]);
  await settle(page);
  const paper = await pixel(page, 700, 300);
  await page.keyboard.down("Shift");
  await drawWithMouse(page, [
    { x: 1100, y: 300 },
    { x: 1101, y: 300 },
  ]);
  await page.keyboard.up("Shift");
  await settle(page);
  expect(await pixel(page, 700, 300)).not.toEqual(paper);
});

test("a painter who never asks for Assist never sees it", async ({ page }) => {
  await openStudio(page, { key: false });
  await expect(page.getByRole("textbox", { name: "Prompt" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Mark up" })).toHaveCount(0);
  await expect(page.getByText(/\$\d/)).toHaveCount(0);
  await page.keyboard.press("m");
  expect(await page.evaluate(() => window.studio.store.get().mode)).toBe("paint");

  const stage = page.locator(".stage");
  const before = (await stage.boundingBox())?.height ?? 0;
  await page.getByRole("button", { name: "Assist", exact: true }).click();
  await expect(page.getByLabel("OpenRouter key")).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Prompt" })).toBeVisible();
  expect((await stage.boundingBox())?.height ?? 0).toBeLessThan(before);

  await page.getByRole("button", { name: "Hide Assist" }).click();
  await expect(page.getByRole("textbox", { name: "Prompt" })).toHaveCount(0);
  await page.reload();
  await page.waitForFunction(() => window.studio.store.get().layers.length > 0);
  await expect(page.getByRole("textbox", { name: "Prompt" })).toHaveCount(0);
});

const paintingCount = (page: Page) =>
  page.evaluate(async () => (await window.studio.listPaintings()).length);

test("a new painting never replaces the last one", async ({ page }) => {
  await openStudio(page);
  await drawWithMouse(page, STROKE);
  await settle(page);
  const first = await hash(page);
  const firstId = await page.evaluate(() => window.studio.store.get().paintingId);

  await page.getByRole("button", { name: "File", exact: true }).click();
  await page.getByRole("menuitem", { name: /New painting/ }).click();
  await expect(page.getByText("This replaces")).toHaveCount(0);
  await page.getByRole("button", { name: "Start painting" }).click();
  await expect
    .poll(() => page.evaluate(() => window.studio.store.get().paintingId))
    .not.toBe(firstId);
  expect(await paintingCount(page)).toBe(2);

  await page.getByRole("button", { name: "Sketchbook" }).first().click();
  await expect(page.getByRole("dialog", { name: "Sketchbook" })).toBeVisible();
  await page.locator(".page[data-current='false'] .page-cover").first().click();
  await expect.poll(() => page.evaluate(() => window.studio.store.get().paintingId)).toBe(firstId);
  await settle(page);
  expect(await hash(page)).toBe(first);
});

test("the last painting comes back on reload, with no gate in front of it", async ({ page }) => {
  await openStudio(page);
  await drawWithMouse(page, STROKE);
  await settle(page);
  await ask(page, "debug.flush", {});
  const seen = await hash(page);
  await page.reload();
  await page.waitForFunction(() => window.studio.store.get().layers.length > 0);
  await expect(page.getByRole("dialog", { name: "Sketchbook" })).toHaveCount(0);
  await settle(page);
  expect(await hash(page)).toBe(seen);
});

test("a painting can be renamed, duplicated, and deleted from the Sketchbook", async ({ page }) => {
  await openStudio(page);
  await drawWithMouse(page, STROKE);
  await settle(page);
  await page.getByLabel("Painting name").fill("Koi study");
  await page.getByLabel("Painting name").blur();
  await expect.poll(() => page.title()).toBe("Koi study · Blossom");

  await page.evaluate(() => window.studio.openSketchbook());
  await page.getByRole("button", { name: "More for Koi study" }).click();
  await page.getByRole("menuitem", { name: "Duplicate" }).click();
  await expect(page.getByRole("button", { name: "Open Koi study copy" })).toBeVisible();

  await page.getByRole("button", { name: "More for Koi study copy" }).click();
  await page.getByRole("menuitem", { name: "Delete" }).click();
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(page.getByRole("button", { name: "Open Koi study copy" })).toHaveCount(0);
  expect(await paintingCount(page)).toBe(1);
});

test("an untouched blank sheet is not left behind", async ({ page }) => {
  await openStudio(page);
  await page.evaluate(() => window.studio.newDocument(800, 800));
  await expect.poll(() => page.evaluate(() => window.studio.store.get().width)).toBe(800);
  await settle(page);
  expect(await paintingCount(page)).toBe(1);
});

test("a timelapse follows the painting that is open", async ({ page }) => {
  await openStudio(page);
  await drawWithMouse(page, STROKE);
  await settle(page);
  await page.evaluate(() => window.studio.newDocument(1000, 1000));
  await expect.poll(() => page.evaluate(() => window.studio.store.get().width)).toBe(1000);
  await drawWithMouse(page, [
    { x: 200, y: 200 },
    { x: 400, y: 400 },
  ]);
  await settle(page);
  await ask(page, "history.flush", {});
  expect((await ask(page, "debug.replay", {})).match).toBe(true);
  expect((await ask(page, "history.info", {}))?.strokes).toBe(1);
});

test("a backup holds every painting, and restores into the Sketchbook", async ({ page }) => {
  await openStudio(page);
  await drawWithMouse(page, STROKE);
  await settle(page);
  await page.evaluate(() => window.studio.newDocument(1000, 1000));
  await expect.poll(() => page.evaluate(() => window.studio.store.get().width)).toBe(1000);
  await drawWithMouse(page, [
    { x: 200, y: 200 },
    { x: 400, y: 400 },
  ]);
  await settle(page);
  await page.evaluate(async () => {
    const { bytes } = await window.studio.client.request("library.backup", { brushes: [] });
    await window.studio.openFile(new File([bytes], "backup.zip", { type: "application/zip" }));
  });
  await expect.poll(() => paintingCount(page)).toBe(4);
});

test("a damaged painting in a backup does not cost the others", async ({ page }) => {
  await openStudio(page);
  await drawWithMouse(page, STROKE);
  await settle(page);
  const { bytes } = await page.evaluate(async () => {
    const backup = await window.studio.client.request("library.backup", { brushes: [] });
    return { bytes: [...new Uint8Array(backup.bytes)] };
  });
  const [name, good] = Object.entries(unzipSync(new Uint8Array(bytes)))[0] as [string, Uint8Array];
  const mixed = zipSync({ "Broken.blossom": new Uint8Array([1, 2, 3]), [name]: good });
  await page.evaluate(
    async (zip) => {
      const file = new File([new Uint8Array(zip)], "backup.zip", { type: "application/zip" });
      await window.studio.openFile(file);
    },
    [...mixed],
  );
  await expect(page.getByText(/Restored 1 painting.*Broken/)).toBeVisible();
  await expect.poll(() => paintingCount(page)).toBe(2);
});

test("a backup without storage says it failed, rather than holding nothing", async ({ page }) => {
  await page.context().route("**/assets/painting.worker-*.js", async (route) => {
    const response = await route.fetch();
    const gone = 'Object.defineProperty(self, "indexedDB", { value: undefined });';
    await route.fulfill({ response, body: gone + (await response.text()) });
  });
  await openStudio(page);
  await drawWithMouse(page, STROKE);
  await page.evaluate(() => window.studio.backUpAll());
  await expect(page.getByText("Could not make that backup.")).toBeVisible();
});

test("a painting stops at the number of layers it can be saved with", async ({ page }) => {
  test.slow();
  await openStudio(page);
  const full = new Painting(64, 64);
  while (full.layers.length < 512) full.addLayer();
  const file = [...(await encodeProjectFile(full.snapshot(), () => Promise.resolve()))];
  const count = () => page.evaluate(() => window.studio.store.get().layers.length);
  await page.evaluate(
    (bytes) => window.studio.openFile(new File([new Uint8Array(bytes)], "full.blossom")),
    file,
  );
  // Laying out that many rows is slow on a busy machine.
  await expect.poll(count, { timeout: 45_000 }).toBe(512);
  await page.evaluate(() => window.studio.addLayer());
  await expect(page.getByText("512 layers at most")).toBeVisible();
  await settle(page);
  expect(await count()).toBe(512);
});

test("a first visit gets one line on the paper, gone at the first mark", async ({ page }) => {
  await openStudio(page, { key: false, welcomed: false });
  await expect(page.getByText("A new painting")).toBeVisible();
  await drawWithMouse(page, STROKE);
  await expect(page.getByText("A new painting")).toHaveCount(0);
});

test("mirroring and checking values change only the view", async ({ page }) => {
  await openStudio(page);
  await drawWithMouse(page, STROKE);
  await settle(page);
  const before = await hash(page);
  await page.keyboard.press("Shift+M");
  await page.keyboard.press("Shift+V");
  await settle(page);
  expect(await hash(page)).toBe(before);
  await expect(page.getByText(/Mirrored view · Values only/)).toBeVisible();
  // A stroke made in a mirrored view still lands where it looks like it does.
  const point = { x: 400, y: 400 };
  const paper = await pixel(page, point.x, point.y);
  await drawWithMouse(page, [point, { x: 410, y: 400 }]);
  await settle(page);
  expect(await pixel(page, point.x, point.y)).not.toEqual(paper);
  await page.keyboard.press("Shift+M");
  await page.keyboard.press("Shift+V");
  await expect(page.getByText(/Your painting is unchanged/)).toHaveCount(0);
});

test("pausing recording leaves a gap, and the replay still ends on the same painting", async ({
  page,
}) => {
  await openStudio(page);
  await drawWithMouse(page, STROKE);
  await settle(page);
  await page.getByRole("button", { name: "File", exact: true }).click();
  await page.getByRole("menuitem", { name: "Pause recording" }).click();
  await expect.poll(() => page.evaluate(() => window.studio.store.get().historyPaused)).toBe(true);
  await drawWithMouse(page, [
    { x: 300, y: 300 },
    { x: 600, y: 500 },
  ]);
  await settle(page);
  expect((await ask(page, "history.info", {}))?.strokes).toBe(1);
  await page.getByRole("button", { name: "File", exact: true }).click();
  await page.getByRole("menuitem", { name: "Resume recording" }).click();
  await expect.poll(() => page.evaluate(() => window.studio.store.get().historyPaused)).toBe(false);
  await drawWithMouse(page, [
    { x: 800, y: 300 },
    { x: 1000, y: 500 },
  ]);
  await settle(page);
  expect((await ask(page, "history.info", {}))?.strokes).toBe(2);
  expect((await ask(page, "debug.replay", {})).match).toBe(true);
});

test("History tells who made it, and lets you move through the making", async ({ page }) => {
  await openStudio(page);
  await drawWithMouse(page, STROKE);
  await drawWithMouse(page, [
    { x: 300, y: 300 },
    { x: 600, y: 500 },
  ]);
  await settle(page);
  await page.evaluate(() => window.studio.openHistory());
  const dialog = page.getByRole("dialog", { name: "How this was made" });
  await expect(dialog.locator(".authorship")).toContainText("2 strokes");
  await expect(dialog.locator(".authorship")).toContainText("no AI suggestions accepted");
  await expect(dialog.locator(".film-frame img")).toBeVisible({ timeout: 20_000 });
});

test("the Export sheet shows what it will make, and takes the name and size", async ({ page }) => {
  await openStudio(page);
  await drawWithMouse(page, STROKE);
  await settle(page);
  await page.getByRole("button", { name: "File", exact: true }).click();
  await page.getByRole("menuitem", { name: /^Export/ }).click();
  const dialog = page.getByRole("dialog", { name: "Export" });
  await expect(dialog.locator(".export-preview img")).toBeVisible();
  await dialog.getByLabel("Name").fill("Study one");
  await dialog.getByRole("button", { name: "50%" }).click();
  await expect(dialog).toContainText("1024 × 1024 pixels");
  const download = page.waitForEvent("download");
  await dialog.getByRole("button", { name: "Export", exact: true }).click();
  expect((await download).suggestedFilename()).toBe("Study one.png");
});

test("Paper is tried in plain view, and Cancel leaves the painting as it was", async ({ page }) => {
  await openStudio(page);
  await settle(page);
  const before = await shown(page, { x: 1000, y: 1000 });
  await page.getByRole("button", { name: "File", exact: true }).click();
  await page.getByRole("menuitem", { name: /Paper/ }).click();
  await page.getByRole("radio", { name: "Black" }).click();
  await settle(page);
  await expect.poll(() => shown(page, { x: 1000, y: 1000 })).not.toEqual(before);
  expect(await page.evaluate(() => window.studio.store.get().canUndo)).toBe(false);
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect.poll(() => shown(page, { x: 1000, y: 1000 })).toEqual(before);
  expect(await page.evaluate(() => window.studio.store.get().paper)).toEqual([255, 255, 255]);
});

test("right-click offers size, recent colors, and the layers under the pointer", async ({
  page,
}) => {
  await openStudio(page);
  await page.evaluate(() => window.studio.setColor("#aa2211"));
  await drawWithMouse(page, STROKE);
  await settle(page);
  await page.getByRole("button", { name: "Add layer" }).first().click();
  await expect.poll(() => page.evaluate(() => window.studio.store.get().layers.length)).toBe(2);
  const point = await toPage(page, { x: 1000, y: 1020 });
  await page.mouse.click(point.x, point.y, { button: "right" });
  const menu = page.getByRole("menu", { name: "Canvas" });
  await expect(menu.getByRole("slider", { name: "Brush size" })).toBeVisible();
  await expect(menu.getByRole("button", { name: "Use #aa2211" })).toBeVisible();
  await menu.getByRole("menuitem", { name: "Go to Layer 1" }).click();
  await expect
    .poll(() =>
      page.evaluate(() => {
        const { layers, activeLayerId } = window.studio.store.get();
        return layers.find(({ id }) => id === activeLayerId)?.name;
      }),
    )
    .toBe("Layer 1");
});
