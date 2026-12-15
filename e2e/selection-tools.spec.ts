import { expect, test, type Page } from "@playwright/test";

import {
  ask,
  drawWithMouse,
  hash,
  openStudio,
  pixel,
  settle,
  toPage,
  toScreen,
  type Point,
} from "./helpers";

const RED: readonly [number, number, number] = [200, 30, 30];
const WHITE = [255, 255, 255, 255];
const BLOCK = { x: 600, y: 600, width: 200, height: 200 };
const OTHER = { x: 1200, y: 1200, width: 100, height: 100 };

type Rect = {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
};

/** Lays down an exact opaque rectangle through the same edits an artist's actions produce. */
async function block(page: Page, rect: Rect, color: readonly [number, number, number] = RED) {
  await page.evaluate(
    ([{ x, y, width, height }, rgb]) => {
      const { studio } = window as unknown as { studio: Window["studio"] };
      studio.client.send({
        type: "selection.set",
        polygon: [x, y, x + width, y, x + width, y + height, x, y + height],
        mode: "new",
      });
      studio.client.send({
        type: "fill",
        x: x + 1,
        y: y + 1,
        color: rgb,
        opacity: 1,
        tolerance: 0,
        expand: 0,
        allLayers: false,
      });
      studio.client.send({ type: "selection.deselect" });
    },
    [rect, color] as const,
  );
  await settle(page);
}

const wand = (page: Page, options: Parameters<Window["studio"]["setWandOptions"]>[0] = {}) =>
  page.evaluate((opts) => {
    window.studio.chooseSelect();
    window.studio.setSelectShape("wand");
    window.studio.setWandOptions(opts);
  }, options);

async function clickAt(page: Page, point: Point) {
  const screen = await toPage(page, point);
  await page.mouse.click(screen.x, screen.y);
  await settle(page);
}

const coverage = (page: Page, point: Point) => ask(page, "debug.selection", point);
const selected = async (page: Page, point: Point) => (await coverage(page, point)).coverage;

const selectRectangle = async (page: Page, from: Point, to: Point) => {
  await page.evaluate(() => {
    window.studio.pickSelect();
    window.studio.setSelectShape("rectangle");
    window.studio.setSelectMode("new");
  });
  await drawWithMouse(page, [from, to]);
};

async function dragDocument(page: Page, from: Point, to: Point) {
  const start = await toPage(page, from);
  const end = await toPage(page, to);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(end.x, end.y, { steps: 6 });
  await page.mouse.up();
  await settle(page);
}

test.describe("the wand", () => {
  test("takes the connected area, and is one undo step", async ({ page }) => {
    await openStudio(page);
    await block(page, BLOCK);
    await block(page, OTHER);
    await wand(page);
    await clickAt(page, { x: 700, y: 700 });
    expect(await selected(page, { x: 700, y: 700 })).toBe(255);
    expect(await selected(page, { x: 1250, y: 1250 })).toBe(0);
    expect(await selected(page, { x: 590, y: 700 })).toBe(0);
    await expect(page.getByTestId("selection-outline")).toBeAttached();

    await page.keyboard.press("Delete");
    await settle(page);
    expect(await pixel(page, 700, 700)).toEqual(WHITE);
    await page.keyboard.press("Control+z");
    await page.keyboard.press("Control+z");
    await settle(page);
    await expect(page.getByTestId("selection-outline")).not.toBeAttached();
    expect((await pixel(page, 700, 700))[0]).toBe(RED[0]);
  });

  test("takes the same color everywhere when not connected", async ({ page }) => {
    await openStudio(page);
    await block(page, BLOCK);
    await block(page, OTHER);
    await wand(page, { wandContiguous: false });
    await clickAt(page, { x: 700, y: 700 });
    expect(await selected(page, { x: 1250, y: 1250 })).toBe(255);
    expect(await selected(page, { x: 400, y: 400 })).toBe(0);
  });

  test("reads the current layer or everything showing", async ({ page }) => {
    await openStudio(page);
    await page.evaluate(() => window.studio.addLayer());
    await settle(page);
    await block(page, BLOCK);
    const bottom = await page.evaluate(() => window.studio.store.get().layers[0]!.id);
    await page.evaluate((id) => window.studio.selectLayer(id), bottom);
    await settle(page);

    await wand(page);
    await clickAt(page, { x: 700, y: 700 });
    // Layer 1 is empty, so empty canvas is what got selected.
    expect(await selected(page, { x: 200, y: 200 })).toBe(255);

    await wand(page, { wandAllLayers: true });
    await page.keyboard.press("Control+d");
    await settle(page);
    await clickAt(page, { x: 700, y: 700 });
    expect(await selected(page, { x: 700, y: 700 })).toBe(255);
    expect(await selected(page, { x: 200, y: 200 })).toBe(0);
  });

  test("refuses to read a hidden layer, but all layers still works", async ({ page }) => {
    await openStudio(page);
    const id = await page.evaluate(() => window.studio.store.get().activeLayerId);
    await page.evaluate((layer) => {
      window.studio.changeLayer(layer, { field: "visible", value: false });
    }, id);
    await settle(page);
    await wand(page);
    await clickAt(page, { x: 400, y: 400 });
    await expect(page.getByRole("status")).toContainText("hidden");
    expect((await coverage(page, { x: 400, y: 400 })).bounds).toBeNull();

    await wand(page, { wandAllLayers: true });
    await clickAt(page, { x: 400, y: 400 });
    expect(await selected(page, { x: 400, y: 400 })).toBe(255);
  });

  test("a tap off the painting drops the selection", async ({ page }) => {
    await openStudio(page);
    await block(page, BLOCK);
    await wand(page);
    await clickAt(page, { x: 700, y: 700 });
    const canvas = await page.locator("canvas.surface").boundingBox();
    await page.mouse.click((canvas?.x ?? 0) + 8, (canvas?.y ?? 0) + (canvas?.height ?? 0) / 2);
    await settle(page);
    await expect(page.getByTestId("selection-outline")).not.toBeAttached();
  });

  test("Shift adds, and Alt removes", async ({ page }) => {
    await openStudio(page);
    await block(page, BLOCK);
    await block(page, OTHER);
    await wand(page);
    await clickAt(page, { x: 700, y: 700 });
    await page.keyboard.down("Shift");
    await clickAt(page, { x: 1250, y: 1250 });
    await page.keyboard.up("Shift");
    expect(await selected(page, { x: 700, y: 700 })).toBe(255);
    expect(await selected(page, { x: 1250, y: 1250 })).toBe(255);
    await page.keyboard.down("Alt");
    await clickAt(page, { x: 700, y: 700 });
    await page.keyboard.up("Alt");
    expect(await selected(page, { x: 700, y: 700 })).toBe(0);
    expect(await selected(page, { x: 1250, y: 1250 })).toBe(255);
  });
});

test("the selection menu on a layer takes its paint, with its edges", async ({ page }) => {
  await openStudio(page);
  await block(page, BLOCK);
  await page.getByRole("button", { name: "Select Layer 1" }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Select this layer's paint" }).click();
  await settle(page);
  expect(await selected(page, { x: 700, y: 700 })).toBe(255);
  expect(await selected(page, { x: 300, y: 300 })).toBe(0);
  expect((await coverage(page, { x: 0, y: 0 })).bounds).toEqual({
    x: BLOCK.x,
    y: BLOCK.y,
    width: BLOCK.width,
    height: BLOCK.height,
  });

  await page.keyboard.press("Control+z");
  await settle(page);
  expect((await coverage(page, { x: 0, y: 0 })).bounds).toBeNull();
});

test("an empty layer has nothing to select, and says so", async ({ page }) => {
  await openStudio(page);
  await page.evaluate(() => window.studio.selectLayerPaint());
  await settle(page);
  await expect(page.getByRole("status")).toContainText("Nothing is painted");
  expect((await coverage(page, { x: 100, y: 100 })).bounds).toBeNull();
});

test.describe("changing the edge", () => {
  const FROM = { x: 800, y: 800 };
  const TO = { x: 1000, y: 1000 };

  test("grow, shrink, and soften are one undo step each", async ({ page }) => {
    await openStudio(page);
    await selectRectangle(page, FROM, TO);
    await page.evaluate(() => window.studio.setSelectEdge(8));
    const bounds = async () => (await coverage(page, { x: 0, y: 0 })).bounds;

    await page.evaluate(() => window.studio.changeSelectionEdge("grow"));
    await settle(page);
    expect(await bounds()).toEqual({ x: 792, y: 792, width: 216, height: 216 });

    await page.evaluate(() => window.studio.changeSelectionEdge("shrink"));
    await settle(page);
    expect((await bounds())?.width).toBe(200);

    await page.evaluate(() => window.studio.changeSelectionEdge("feather"));
    await settle(page);
    const soft = await selected(page, { x: 800, y: 900 });
    expect(soft).toBeGreaterThan(0);
    expect(soft).toBeLessThan(255);
    expect(await selected(page, { x: 900, y: 900 })).toBe(255);
    expect(await selected(page, { x: 795, y: 900 })).toBeGreaterThan(0);

    await page.keyboard.press("Control+z");
    await settle(page);
    expect(await selected(page, { x: 800, y: 900 })).toBe(255);
    await page.keyboard.press("Control+z");
    await settle(page);
    expect((await bounds())?.width).toBe(216);
    await page.keyboard.press("Control+z");
    await settle(page);
    expect((await bounds())?.width).toBe(200);
  });

  test("the controls wait until there is a selection", async ({ page }) => {
    await openStudio(page);
    await page.evaluate(() => window.studio.changeSelectionEdge("grow"));
    await expect(page.getByRole("status")).toContainText("Select something");
  });
});

test.describe("moving a marquee", () => {
  const FROM = { x: 800, y: 800 };
  const TO = { x: 1000, y: 1000 };

  test("drags the outline and leaves the pixels alone", async ({ page }) => {
    await openStudio(page);
    await block(page, { x: 780, y: 780, width: 240, height: 240 });
    await selectRectangle(page, FROM, TO);
    const before = await hash(page);
    await dragDocument(page, { x: 900, y: 900 }, { x: 1100, y: 1100 });
    expect((await coverage(page, { x: 0, y: 0 })).bounds).toEqual({
      x: 1000,
      y: 1000,
      width: 200,
      height: 200,
    });
    expect(await hash(page)).toBe(before);

    // Painting now goes where the marquee went.
    await page.keyboard.press("b");
    await page.evaluate(() => {
      window.studio.setColor("#1e6cc8");
      window.studio.setSize(50);
    });
    await drawWithMouse(page, [
      { x: 900, y: 1100 },
      { x: 1300, y: 1100 },
    ]);
    expect((await pixel(page, 1100, 1100))[2]).toBeGreaterThan(100);
    expect(await pixel(page, 950, 1100)).toEqual(WHITE);

    await page.keyboard.press("Control+z");
    await page.keyboard.press("Control+z");
    await settle(page);
    expect((await coverage(page, { x: 0, y: 0 })).bounds).toEqual({
      x: 800,
      y: 800,
      width: 200,
      height: 200,
    });
  });

  test("stops at the edge of the painting instead of losing any of it", async ({ page }) => {
    await openStudio(page);
    await selectRectangle(page, FROM, TO);
    await dragDocument(page, { x: 900, y: 900 }, { x: -900, y: 900 });
    expect((await coverage(page, { x: 0, y: 0 })).bounds).toEqual({
      x: 0,
      y: 800,
      width: 200,
      height: 200,
    });
  });

  test("pressing outside or tapping behaves as it always has", async ({ page }) => {
    await openStudio(page);
    await selectRectangle(page, FROM, TO);
    await dragDocument(page, { x: 200, y: 200 }, { x: 400, y: 400 });
    expect((await coverage(page, { x: 0, y: 0 })).bounds).toEqual({
      x: 200,
      y: 200,
      width: 200,
      height: 200,
    });
    await selectRectangle(page, FROM, TO);
    await clickAt(page, { x: 900, y: 900 });
    await expect(page.getByTestId("selection-outline")).not.toBeAttached();
  });

  test("Add draws from inside the selection instead of moving it", async ({ page }) => {
    await openStudio(page);
    await selectRectangle(page, FROM, TO);
    await page.evaluate(() => window.studio.setSelectMode("add"));
    await dragDocument(page, { x: 900, y: 900 }, { x: 1300, y: 1300 });
    expect(await selected(page, { x: 850, y: 850 })).toBe(255);
    expect(await selected(page, { x: 1200, y: 1200 })).toBe(255);
  });

  test("a press inside a full selection still draws a new one", async ({ page }) => {
    await openStudio(page);
    await page.evaluate(() => window.studio.selectAll());
    await settle(page);
    await page.evaluate(() => {
      window.studio.pickSelect();
      window.studio.setSelectShape("rectangle");
    });
    await dragDocument(page, { x: 200, y: 200 }, { x: 400, y: 400 });
    expect((await coverage(page, { x: 0, y: 0 })).bounds).toEqual({
      x: 200,
      y: 200,
      width: 200,
      height: 200,
    });
  });
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test("the panel leaves the fitted painting in view, and a selection stays visible", async ({
    page,
  }) => {
    await openStudio(page);
    const select = page.getByRole("button", { name: "Select", exact: true });
    await page.evaluate(() => window.studio.openSelectPanel());
    const panel = page.locator(".select-panel");
    await expect(panel).toBeVisible();
    const box = await panel.boundingBox();
    const bottomEdge = await toScreen(page, { x: 0, y: 2048 });
    expect(box?.y ?? 0).toBeGreaterThan(bottomEdge.y);
    expect(box?.height ?? 999).toBeLessThan(180);
    await expect(page.getByTestId("selection-dot")).toHaveCount(0);

    await page.evaluate(() => {
      window.studio.setSelectShape("rectangle");
    });
    await dragDocument(page, { x: 400, y: 400 }, { x: 1600, y: 1600 });
    // The panel stays for Add and Deselect, so the area stays reachable and visible.
    await expect(panel).toBeVisible();
    await expect(page.getByTestId("selection-dot")).toBeVisible();
    await expect(panel.getByRole("button", { name: "Deselect" })).toBeEnabled();

    await select.click();
    await expect(panel).toBeHidden();
    const chip = page.getByTestId("selection-chip");
    await expect(chip).toBeVisible();
    await chip.getByRole("button", { name: "Deselect" }).click();
    await settle(page);
    await expect(chip).toBeHidden();
    await expect(page.getByTestId("selection-outline")).not.toBeAttached();
  });

  test("the wand's options come up from the panel without moving anything below", async ({
    page,
  }) => {
    await openStudio(page);
    await page.evaluate(() => window.studio.openSelectPanel());
    const panel = page.locator(".select-panel");
    const deselect = panel.getByRole("button", { name: "Deselect", exact: true });
    // The panel animates open, so the rows are only in their final place afterwards.
    await panel.evaluate((element) =>
      Promise.all(element.getAnimations({ subtree: true }).map(({ finished }) => finished)),
    );
    const before = await deselect.boundingBox();
    await panel.getByRole("button", { name: "Wand", exact: true }).click();
    await expect(panel.getByRole("switch", { name: "Only connected" })).toBeVisible();
    expect(await deselect.boundingBox()).toEqual(before);
  });

  test("More holds the rest, and closes again to give the painting back", async ({ page }) => {
    await openStudio(page);
    await page.evaluate(() => {
      window.studio.setSelectShape("rectangle");
      window.studio.openSelectPanel();
    });
    await page.getByRole("button", { name: "More selection options" }).click();
    await expect(page.getByRole("button", { name: "Soften" })).toBeVisible();
    await dragDocument(page, { x: 400, y: 400 }, { x: 900, y: 900 });
    await expect(page.getByRole("button", { name: "Soften" })).toBeHidden();
    await expect(page.locator(".select-panel")).toBeVisible();
  });
});

test.describe("docked on a desktop", () => {
  test.use({ viewport: { width: 1400, height: 900 } });

  test("the bar's wand options apply, and choosing the wand moves nothing", async ({ page }) => {
    await openStudio(page);
    await page.getByRole("button", { name: "Select", exact: true }).click();
    const deselect = page.locator(".options-bar").getByRole("button", { name: "Deselect" });
    const before = await deselect.boundingBox();
    await page.locator(".options-bar").getByRole("button", { name: "Wand", exact: true }).click();
    expect(await deselect.boundingBox()).toEqual(before);

    await page.getByRole("button", { name: "Wand options" }).click();
    await page.getByRole("switch", { name: "Only connected areas" }).click();
    await page.getByRole("switch", { name: "Sample all layers" }).click();
    const { wandContiguous, wandAllLayers } = await page.evaluate(() => window.studio.store.get());
    expect(wandContiguous).toBe(false);
    expect(wandAllLayers).toBe(true);
  });

  test("Selection in the menu bar reaches every new action", async ({ page }) => {
    await openStudio(page);
    await block(page, BLOCK);
    await page.getByRole("button", { name: "Selection", exact: true }).click();
    await page.getByRole("menuitem", { name: "Select by color" }).click();
    expect(await page.evaluate(() => window.studio.store.get().wandContiguous)).toBe(false);
    await clickAt(page, { x: 700, y: 700 });
    expect(await selected(page, { x: 700, y: 700 })).toBe(255);

    await page.getByRole("button", { name: "Selection", exact: true }).click();
    await page.getByRole("menuitem", { name: /Grow by 4 px/ }).click();
    await settle(page);
    expect(await selected(page, { x: 597, y: 700 })).toBe(255);

    await page.getByRole("button", { name: "Selection", exact: true }).click();
    await page.getByRole("menuitem", { name: "Select this layer's paint" }).click();
    await settle(page);
    expect((await coverage(page, { x: 0, y: 0 })).bounds).toEqual({
      x: BLOCK.x,
      y: BLOCK.y,
      width: BLOCK.width,
      height: BLOCK.height,
    });
  });
});
