import { expect, test, type Page } from "@playwright/test";

import { ask, drawWithMouse, IMAGES_URL, openStudio, settle, solidPng, STROKE } from "./helpers";

const replay = async (page: Page) => {
  await settle(page);
  return ask(page, "debug.replay", {});
};

test("a replay repaints exactly what was painted, whatever was done", async ({ page }) => {
  test.setTimeout(120_000);
  await openStudio(page);
  const png = await solidPng(page, "rgb(20, 200, 40)");
  await page.route(IMAGES_URL, (route) => route.fulfill({ json: { data: [{ b64_json: png }] } }));

  const use = (brush: string, color: string, size: number) =>
    page.evaluate(
      ([b, c, s]) => {
        window.studio.selectTool("paint", b as never);
        window.studio.setColor(c as string);
        window.studio.setSize(s as number);
      },
      [brush, color, size] as const,
    );

  // Every brush.
  await use("ink", "#c81e1e", 40);
  await drawWithMouse(page, STROKE);
  await use("grain", "#1e6cc8", 120);
  await drawWithMouse(page, [
    { x: 300, y: 400 },
    { x: 900, y: 500 },
  ]);
  await use("soft", "#20a050", 200);
  await drawWithMouse(page, [
    { x: 1300, y: 300 },
    { x: 1700, y: 900 },
  ]);
  await expect(replay(page)).resolves.toMatchObject({ match: true });

  // Eraser and smudge.
  await page.evaluate(() => window.studio.selectTool("erase"));
  await drawWithMouse(page, [
    { x: 800, y: 960 },
    { x: 1200, y: 1040 },
  ]);
  await page.evaluate(() => window.studio.selectTool("smudge"));
  await drawWithMouse(page, [
    { x: 500, y: 300 },
    { x: 700, y: 700 },
  ]);

  // Undo and redo.
  await page.keyboard.press("Control+z");
  await page.keyboard.press("Control+z");
  await page.keyboard.press("Control+y");
  await expect(replay(page)).resolves.toMatchObject({ match: true });

  // Layers, blend modes, clipping, groups, masks, alpha lock, merging.
  await use("ink", "#7040d0", 90);
  await page.evaluate(() => window.studio.addLayer());
  await settle(page);
  await drawWithMouse(page, [
    { x: 400, y: 1400 },
    { x: 1600, y: 1500 },
  ]);
  await page.evaluate(() => {
    const { activeLayerId, layers } = window.studio.store.get();
    window.studio.changeLayer(activeLayerId, { field: "blend", value: "multiply" });
    window.studio.changeLayer(activeLayerId, { field: "opacity", value: 0.6 });
    window.studio.changeLayer(activeLayerId, { field: "clipped", value: true });
    window.studio.newGroup(layers.map(({ id }) => id));
  });
  await settle(page);
  await page.evaluate(() => {
    const { activeLayerId } = window.studio.store.get();
    window.studio.addLayer();
    window.studio.duplicateLayer(activeLayerId);
    window.studio.pickLayer(activeLayerId);
    window.studio.moveSelection(1);
  });
  await settle(page);
  await page.evaluate(() => {
    const { activeLayerId } = window.studio.store.get();
    window.studio.mergeDown(activeLayerId);
  });
  await expect(replay(page)).resolves.toMatchObject({ match: true });

  // Selections, painting inside one, fill, clearing, transform.
  await page.evaluate(() => {
    window.studio.pickSelect();
    window.studio.setSelectShape("rectangle");
  });
  await drawWithMouse(page, [
    { x: 300, y: 300 },
    { x: 1100, y: 1100 },
  ]);
  await settle(page);
  await use("ink", "#ff8800", 60);
  await drawWithMouse(page, [
    { x: 100, y: 700 },
    { x: 1500, y: 800 },
  ]);
  await page.evaluate(() => {
    window.studio.pickFill();
    window.studio.setColor("#00a0a0");
  });
  await drawWithMouse(page, [{ x: 500, y: 900 }]);
  await page.keyboard.press("Escape");
  await expect(replay(page)).resolves.toMatchObject({ match: true });
  await page.evaluate(() => window.studio.beginTransform());
  await expect(page.getByRole("button", { name: "Done" })).toBeVisible();
  await drawWithMouse(page, [
    { x: 700, y: 700 },
    { x: 880, y: 760 },
  ]);
  await page.getByRole("button", { name: "Done" }).click();
  await expect(replay(page)).resolves.toMatchObject({ match: true });

  // Selecting by wand, color, and layer paint, and moving and reshaping the result.
  await page.evaluate(() => {
    window.studio.pickSelect();
    window.studio.setSelectShape("wand");
    window.studio.setWandOptions({ wandTolerance: 40 });
  });
  await drawWithMouse(page, [{ x: 500, y: 900 }]);
  await page.evaluate(() => {
    window.studio.setWandOptions({ wandContiguous: false, wandAllLayers: true });
    window.studio.setSelectMode("add");
  });
  await drawWithMouse(page, [{ x: 1000, y: 1200 }]);
  await page.evaluate(() => {
    window.studio.setSelectMode("new");
    window.studio.setWandOptions({ wandContiguous: true, wandAllLayers: false });
    window.studio.selectLayerPaint();
    window.studio.setSelectEdge(6);
    window.studio.changeSelectionEdge("grow");
    window.studio.changeSelectionEdge("shrink");
    window.studio.changeSelectionEdge("feather");
    window.studio.setSelectShape("rectangle");
  });
  await settle(page);
  await drawWithMouse(page, [
    { x: 700, y: 300 },
    { x: 1300, y: 900 },
  ]);
  await drawWithMouse(page, [
    { x: 1000, y: 600 },
    { x: 1100, y: 700 },
  ]);
  await use("ink", "#ff00aa", 120);
  await drawWithMouse(page, [
    { x: 700, y: 700 },
    { x: 1400, y: 700 },
  ]);
  await expect(replay(page)).resolves.toMatchObject({ match: true });

  // Copy, cut, paste, and an imported image.
  await page.evaluate(() => window.studio.copy(true));
  await settle(page);
  await page.evaluate(() => window.studio.paste());
  await expect(page.getByRole("button", { name: "Done" })).toBeVisible();
  await page.getByRole("button", { name: "Done" }).click();
  await page.evaluate(() => window.studio.deselect());
  await page.getByRole("button", { name: "File", exact: true }).click();
  await page.getByLabel("Import image file").setInputFiles("e2e/fixtures/flowerpot.png");
  await expect
    .poll(() =>
      page.evaluate(() =>
        window.studio.store.get().layers.some(({ name }) => name.includes("flowerpot")),
      ),
    )
    .toBe(true);
  await page.keyboard.press("Escape");
  await page.evaluate(() => {
    const { activeLayerId } = window.studio.store.get();
    window.studio.whiteToTransparent(activeLayerId);
  });
  await expect(replay(page)).resolves.toMatchObject({ match: true });

  // An accepted suggestion, then more paint on top, then the background.
  await page.evaluate(() => window.studio.setInstruction("Add a sun"));
  await page.evaluate(() => window.studio.requestSuggestion());
  await expect(page.getByRole("button", { name: "Accept" })).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: "Accept" }).click();
  await use("ink", "#102040", 30);
  await drawWithMouse(page, [
    { x: 1000, y: 200 },
    { x: 1800, y: 300 },
  ]);
  await page.evaluate(() => window.studio.setPaper([240, 225, 190]));
  const final = await replay(page);
  expect(final).toMatchObject({ match: true, differing: 0 });
  expect(final.edits).toBeGreaterThan(20);
});
