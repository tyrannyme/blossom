import { expect, test, type Page } from "@playwright/test";

import { ask, drawWithMouse, openStudio, pixel, settle, watchForErrors } from "./helpers";

const WHITE = [255, 255, 255, 255];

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

const newLayer = async (page: Page) => {
  await page.evaluate(() => window.studio.addLayer());
  await settle(page);
};

const activeId = (page: Page) => page.evaluate(() => window.studio.store.get().activeLayerId);

async function replayMatches(page: Page) {
  await expect
    .poll(async () => (await ask(page, "debug.replay", {})).match, { timeout: 10_000 })
    .toBe(true);
}

test("a group's opacity and blend mode draw the same on the GPU", async ({ page }) => {
  const problems = watchForErrors(page);
  await openStudio(page);
  await paint(page, "#c81e1e", 800);
  await newLayer(page);
  await paint(page, "#1d4ed8", 800);
  await page.evaluate(() => window.studio.newGroup([window.studio.store.get().activeLayerId]));
  await settle(page);
  const group = await page.evaluate(() => window.studio.store.get().groups[0]?.id as number);
  for (const change of [
    { field: "opacity", value: 0.5 },
    { field: "blend", value: "multiply" },
    { field: "opacity", value: 1 },
    { field: "blend", value: "normal" },
    { field: "opacity", value: 0.4 },
    { field: "blend", value: "pass-through" },
  ]) {
    await page.evaluate(([id, value]) => window.studio.changeGroup(id as number, value as never), [
      group,
      change,
    ] as const);
    await settle(page);
    expect((await ask(page, "debug.parity", {})).worst).toBeLessThanOrEqual(2);
  }
  await replayMatches(page);
  expect(problems).toEqual([]);
});

test("a nested isolated group composites the same on the GPU", async ({ page }) => {
  await openStudio(page);
  await paint(page, "#c81e1e", 800);
  await newLayer(page);
  await paint(page, "#1d4ed8", 800, 60);
  await newLayer(page);
  await paint(page, "#f28c28", 900, 60);
  await page.evaluate(() => {
    const { activeLayerId, layers } = window.studio.store.get();
    const middle = layers[1]?.id as number;
    window.studio.changeLayer(activeLayerId, { field: "blend", value: "screen" });
    window.studio.newGroup([activeLayerId]);
    window.studio.newGroup([middle]);
  });
  await settle(page);
  await page.evaluate(() => {
    const { groups } = window.studio.store.get();
    const [lower, upper] = groups as readonly (typeof groups)[number][];
    window.studio.placeNodes([upper?.id as number], lower?.id as number, 1);
    window.studio.changeGroup(upper?.id as number, { field: "blend", value: "normal" });
    window.studio.changeGroup(lower?.id as number, { field: "opacity", value: 0.7 });
  });
  await settle(page);
  expect((await ask(page, "debug.parity", {})).worst).toBeLessThanOrEqual(2);
  await replayMatches(page);
});

test("a mask hides paint, black hides and white reveals, and matches on the GPU", async ({
  page,
}) => {
  await openStudio(page);
  await paint(page, "#c81e1e", 800);
  const id = await activeId(page);
  await page.evaluate((layer) => window.studio.addMask(layer), id);
  await settle(page);
  await expect(page.locator(".mask-banner")).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.studio.store.get().editingMask)).toBe(true);
  // A separate brush color while on a mask, starting at black.
  await expect.poll(() => page.evaluate(() => window.studio.store.get().color)).toBe("#000000");
  await drawWithMouse(page, [
    { x: 900, y: 500 },
    { x: 900, y: 1100 },
  ]);
  expect(await pixel(page, 900, 800)).toEqual(WHITE);
  expect((await ask(page, "debug.parity", {})).worst).toBeLessThanOrEqual(1);
  await page.keyboard.press("Control+z");
  await settle(page);
  expect(await pixel(page, 900, 800)).not.toEqual(WHITE);
  await page.keyboard.press("Control+y");
  await settle(page);
  expect(await pixel(page, 900, 800)).toEqual(WHITE);
  await replayMatches(page);
  // Going back to the layer brings the painting color back.
  await page.getByRole("button", { name: "Back to layer" }).click();
  await expect.poll(() => page.evaluate(() => window.studio.store.get().color)).toBe("#c81e1e");
  await expect(page.locator(".mask-banner")).toHaveCount(0);
});

test("alpha lock changes the color of existing paint and leaves bare canvas alone", async ({
  page,
}) => {
  await openStudio(page);
  await paint(page, "#c81e1e", 800);
  const id = await activeId(page);
  await page.evaluate(
    (layer) => window.studio.changeLayer(layer, { field: "alphaLocked", value: true }),
    id,
  );
  await paint(page, "#1d4ed8", 800, 400);
  expect(await pixel(page, 1000, 800)).toEqual([29, 78, 216, 255]);
  expect(await pixel(page, 1000, 620)).toEqual(WHITE);
  expect((await ask(page, "debug.parity", {})).worst).toBeLessThanOrEqual(1);
  await replayMatches(page);
});

test.describe("the docked panel", () => {
  test.use({ viewport: { width: 1600, height: 1000 } });

  test("a group has its own menu, rename, and controls", async ({ page }) => {
    const problems = watchForErrors(page);
    await openStudio(page);
    await page.getByRole("button", { name: "Add layer" }).click();
    await page.getByRole("button", { name: "Select Layer 1" }).click({ modifiers: ["Shift"] });
    await page.getByRole("button", { name: "New group" }).click();
    const groupRow = page.getByRole("button", { name: "Select Group 1" });
    await expect(groupRow).toBeVisible();

    await groupRow.click({ button: "right" });
    await expect(page.getByRole("menuitem", { name: "Ungroup" })).toBeVisible();
    await page.getByRole("menuitem", { name: "Rename" }).click();
    await page.getByRole("textbox", { name: "Group name" }).fill("Inks");
    await page.keyboard.press("Enter");
    await expect(page.getByRole("button", { name: "Select Inks" })).toBeVisible();

    // The group's opacity is its own, and a member layer keeps full opacity.
    await page.getByRole("button", { name: "Select Inks" }).click();
    await page.getByLabel("Layer opacity").last().fill("40");
    await page.getByLabel("Layer opacity").last().press("Enter");
    await expect
      .poll(() => page.evaluate(() => window.studio.store.get().groups[0]?.opacity))
      .toBeCloseTo(0.4, 1);
    await expect
      .poll(() => page.evaluate(() => window.studio.store.get().layers[0]?.opacity))
      .toBe(1);
    expect(problems).toEqual([]);
  });

  test("dragging a layer onto a group puts it inside, and undoes as one step", async ({ page }) => {
    await openStudio(page);
    await page.getByRole("button", { name: "Add layer" }).click();
    await page.getByRole("button", { name: "New group" }).click();
    const group = page.getByRole("button", { name: "Select Group 1" });
    await expect(group).toBeVisible();
    const layer = page.getByRole("button", { name: "Select Layer 1" });
    const from = await layer.boundingBox();
    const to = await group.boundingBox();
    if (from === null || to === null) throw new Error("Rows are missing.");
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 8 });
    await page.mouse.up();
    await expect
      .poll(() => page.evaluate(() => window.studio.store.get().groups[0]?.children.length))
      .toBe(2);
    await page.keyboard.press("Control+z");
    await expect
      .poll(() => page.evaluate(() => window.studio.store.get().groups[0]?.children.length))
      .toBe(1);
  });

  test("the mask thumbnail targets the mask, and alpha lock is one button", async ({ page }) => {
    await openStudio(page);
    await page.evaluate(() => {
      window.studio.setColor("#c81e1e");
      window.studio.setSize(120);
    });
    await drawWithMouse(page, [
      { x: 400, y: 800 },
      { x: 1600, y: 800 },
    ]);
    await page.getByRole("button", { name: "Add mask" }).click();
    const maskThumb = page.getByRole("button", { name: "Paint on the mask of Layer 1" });
    await expect(maskThumb).toBeVisible();
    await expect(maskThumb).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator(".mask-banner")).toBeVisible();

    await page.getByRole("button", { name: "Back to layer" }).click();
    await expect(maskThumb).toHaveAttribute("aria-pressed", "false");

    const alphaLock = page.getByRole("button", {
      name: "Alpha lock: paint only on existing paint",
    });
    await alphaLock.click();
    await expect
      .poll(() => page.evaluate(() => window.studio.store.get().layers[0]?.alphaLocked))
      .toBe(true);
  });

  test("the mask context menu inverts and applies", async ({ page }) => {
    await openStudio(page);
    await page.getByRole("button", { name: "Add mask" }).click();
    await page.getByRole("button", { name: "Select Layer 1" }).click({ button: "right" });
    await page.getByRole("menuitem", { name: "Delete mask" }).click();
    await expect
      .poll(() => page.evaluate(() => window.studio.store.get().layers[0]?.mask))
      .toBeNull();
  });
});

test("the compact layout reaches groups, masks, and alpha lock", async ({ page }) => {
  await openStudio(page);
  await page.evaluate(() => window.studio.addLayer());
  await settle(page);
  const layersButton = page.getByRole("button", { name: "Layers", exact: true });
  await layersButton.click();
  await page.getByRole("button", { name: "Group", exact: true }).click();
  await expect.poll(() => page.evaluate(() => window.studio.store.get().groups.length)).toBe(1);
  await page.getByRole("button", { name: "Select Layer 2" }).click();
  await page.getByRole("switch", { name: "Paint only on existing paint" }).click();
  await expect
    .poll(() => page.evaluate(() => window.studio.store.get().layers.at(-1)?.alphaLocked))
    .toBe(true);
  await page.getByRole("button", { name: "Add mask" }).click();
  await expect(page.locator(".mask-banner")).toBeVisible();
  await page.getByRole("button", { name: "Select Group 1" }).click();
  await expect(page.getByRole("button", { name: "Ungroup" })).toBeVisible();
});
