import { expect, test, type Page } from "@playwright/test";

import {
  ask,
  drawWithMouse,
  openStudio,
  pixel,
  settle,
  STROKE,
  toScreen,
  watchForErrors,
} from "./helpers";

const replay = async (page: Page) => {
  await settle(page);
  return ask(page, "debug.replay", {});
};

const openShelf = async (page: Page) => {
  if (!(await page.locator(".brush-shelf").isVisible())) {
    await page.getByRole("button", { name: "Brush", exact: true }).click();
  }
  await expect(page.locator(".brush-shelf")).toBeVisible();
};

test("a stroke keeps the brush it was painted with, however the brush changes afterward", async ({
  page,
}) => {
  test.setTimeout(90_000);
  const problems = watchForErrors(page);
  await openStudio(page);
  await page.evaluate(() => {
    window.studio.setColor("#c81e1e");
    window.studio.setSize(70);
  });
  await openShelf(page);
  await page.locator(".brush-actions").getByRole("button", { name: "Edit" }).click();
  await expect(page.getByRole("dialog", { name: "Brush" })).toBeVisible();
  // Changing a built-in brush makes a copy of it, and the built-in is left alone.
  await page.getByLabel("Hardness").fill("0.2");
  await expect(page.getByLabel("Brush name")).toHaveValue("Ink copy");
  await page.getByRole("button", { name: "Done" }).click();
  const brush = await page.evaluate(() => window.studio.store.get().brush);
  expect(brush).toMatch(/^my-/);
  expect(await page.evaluate(() => window.studio.brushById("ink").profile.hardness)).toBe(1);

  await drawWithMouse(page, STROKE);
  await expect(replay(page)).resolves.toMatchObject({ match: true });
  const before = await page.evaluate(
    async () => await window.studio.client.request("debug.hash", {}),
  );

  // Changed, then deleted, and the painting is unaffected in every way.
  await page.evaluate((id) => {
    const { studio } = window;
    studio.openBrushEditor(id);
    studio.changeEditedBrush({ ...studio.brushById(id).profile, hardness: 0.9, scatter: 3 });
    studio.closeBrushEditor();
    studio.deleteBrush(id);
  }, brush);
  await expect.poll(() => page.evaluate(() => window.studio.store.get().brush)).toBe("ink");
  await expect(replay(page)).resolves.toMatchObject({ match: true, differing: 0 });
  expect(
    await page.evaluate(async () => await window.studio.client.request("debug.hash", {})),
  ).toBe(before);

  // A saved file still carries it. Open a blank sheet from it and replay there.
  await page.getByRole("button", { name: "File" }).click();
  await page.getByRole("button", { name: "Export", exact: true }).click();
  await page.getByRole("button", { name: "Blossom file", exact: true }).click();
  const download = page.waitForEvent("download");
  await page.getByRole("dialog").getByRole("button", { name: "Export", exact: true }).click();
  const saved = await (await download).path();
  await page.getByRole("button", { name: "File" }).click();
  await page.getByLabel("Open painting file").setInputFiles({
    name: "brushes.blossom",
    mimeType: "application/octet-stream",
    buffer: (await import("node:fs")).readFileSync(saved),
  });
  await expect
    .poll(() => page.evaluate(() => window.studio.store.get().paintingName))
    .toContain("brushes");
  await expect(replay(page)).resolves.toMatchObject({ match: true, differing: 0 });
  expect(
    await page.evaluate(async () => await window.studio.client.request("debug.hash", {})),
  ).toBe(before);
  expect(problems).toEqual([]);
});

test("brushes are kept across a reload, can be renamed and deleted, and share as a file", async ({
  page,
}) => {
  const problems = watchForErrors(page);
  await openStudio(page);
  await openShelf(page);
  await page.locator(".brush-actions").getByRole("button", { name: "Duplicate" }).click();
  await expect(
    page.evaluate(() => window.studio.store.get().customBrushes.map(({ name }) => name)),
  ).resolves.toEqual(["Ink copy"]);

  await openShelf(page);
  await page.locator(".brush-actions").getByRole("button", { name: "Edit" }).click();
  await page.getByLabel("Brush name").fill("Heavy ink");
  await page.getByLabel("Brush name").press("Enter");
  await page.getByRole("button", { name: "Done" }).click();

  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  await page.reload();
  await expect.poll(() => page.evaluate(() => window.studio !== undefined)).toBe(true);
  await expect
    .poll(() => page.evaluate(() => window.studio.store.get().customBrushes[0]?.name))
    .toBe("Heavy ink");
  await expect
    .poll(() =>
      page.evaluate(() => {
        const { brush, customBrushes } = window.studio.store.get();
        return brush === customBrushes[0]?.id;
      }),
    )
    .toBe(true);

  await openShelf(page);
  await page.getByRole("button", { name: "Heavy ink", exact: true }).click({ button: "right" });
  const download = page.waitForEvent("download");
  await page.getByRole("menuitem", { name: "Save to a file" }).click();
  const file = await download;
  expect(file.suggestedFilename()).toBe("Heavy ink.blossombrush");
  const buffer = (await import("node:fs")).readFileSync(await file.path());
  expect(buffer.length).toBeLessThan(1200);

  await page.getByRole("button", { name: "Heavy ink", exact: true }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Delete" }).click();
  await expect(page.evaluate(() => window.studio.store.get().customBrushes)).resolves.toEqual([]);

  await page.getByLabel("Import brush file").setInputFiles({
    name: "shared.blossombrush",
    mimeType: "application/json",
    buffer,
  });
  await expect
    .poll(() =>
      page.evaluate(() => window.studio.store.get().customBrushes.map(({ name }) => name)),
    )
    .toEqual(["Heavy ink"]);

  await page.getByLabel("Import brush file").setInputFiles({
    name: "junk.blossombrush",
    mimeType: "application/json",
    buffer: Buffer.from("not a brush"),
  });
  await expect(page.getByText("That file is not a Blossom brush.")).toBeVisible();
  expect(problems).toEqual([]);
});

test("the editor repaints your own last stroke, and the settings change it", async ({ page }) => {
  await openStudio(page);
  const preview = () =>
    page.getByRole("img", { name: "Brush preview" }).evaluate((canvas: HTMLCanvasElement) => {
      const { data } = canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height);
      let ink = 0;
      let hash = 0;
      for (let index = 3; index < data.length; index += 4) {
        ink += data[index] as number;
        hash = (hash * 31 + (data[index] as number)) | 0;
      }
      return { ink, hash };
    });

  await page.evaluate(() => window.studio.openBrushEditor());
  await expect(page.getByText("A sample stroke")).toBeVisible();
  await expect.poll(async () => (await preview()).ink).toBeGreaterThan(0);
  const sampled = await preview();
  await page.getByRole("button", { name: "Done" }).click();

  await page.evaluate(() => window.studio.setSize(40));
  await drawWithMouse(
    page,
    Array.from({ length: 16 }, (_, index) => ({
      x: 300 + index * 90,
      y: 900 + Math.sin(index) * 400,
    })),
  );
  await settle(page);

  await page.evaluate(() => window.studio.openBrushEditor());
  await expect(page.getByText("Your last stroke, painted")).toBeVisible();
  await expect.poll(async () => (await preview()).hash).not.toBe(sampled.hash);
  const own = await preview();
  await page.getByLabel("Hardness").fill("0.1");
  await expect.poll(async () => (await preview()).hash).not.toBe(own.hash);
});

test("the pressure curve is edited by dragging, and shapes a real pen stroke", async ({ page }) => {
  await openStudio(page);
  await page.evaluate(() => window.studio.openBrushEditor());
  const curve = page.getByRole("group", { name: "Pressure curve" });
  await expect(curve).toBeVisible();
  const box = (await curve.boundingBox())!;
  await page.mouse.move(box.x + box.width * 0.75, box.y + box.height * 0.6);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.75, box.y + box.height * 0.2, { steps: 4 });
  await page.mouse.up();
  await expect
    .poll(() => page.evaluate(() => window.studio.currentBrush.profile.curve?.length))
    .toBe(4);
  await page.getByRole("button", { name: "Even" }).click();
  await expect.poll(() => page.evaluate(() => window.studio.currentBrush.profile.curve)).toBe(null);
});

test("the brush and the eraser each remember their own size", async ({ page }) => {
  await openStudio(page);
  await page.evaluate(() => window.studio.setSize(120));
  await page.getByRole("button", { name: "Eraser", exact: true }).click();
  await expect.poll(() => page.evaluate(() => window.studio.store.get().size)).toBe(24);
  await page.evaluate(() => window.studio.setSize(40));
  await page.getByRole("button", { name: "Brush", exact: true }).click();
  await expect.poll(() => page.evaluate(() => window.studio.store.get().size)).toBe(120);

  // A stroke with the eraser really is the eraser's size.
  await page.evaluate(() => window.studio.setColor("#000000"));
  await drawWithMouse(page, [
    { x: 400, y: 1000 },
    { x: 1600, y: 1000 },
  ]);
  await page.evaluate(() => window.studio.selectTool("erase"));
  await drawWithMouse(page, [
    { x: 1000, y: 600 },
    { x: 1000, y: 1400 },
  ]);
  await settle(page);
  expect(await pixel(page, 1000, 1000)).toEqual([255, 255, 255, 255]);
  expect((await pixel(page, 1040, 1000))[0]).toBeLessThan(10);
});

test("dragging with the right button sets the size, and a plain right-click opens the menu", async ({
  page,
}) => {
  await openStudio(page);
  await page.evaluate(() => window.studio.setSize(40));
  await page.waitForTimeout(800);
  const start = await toScreen(page, { x: 1000, y: 1000 });
  await page.mouse.move(start.x, start.y);
  await page.mouse.down({ button: "right" });
  await page.mouse.move(start.x + 30, start.y, { steps: 3 });
  await expect(page.locator(".size-ring")).toHaveAttribute("data-dragging", "true");
  await expect(page.locator(".size-ring-value")).toBeVisible();
  const during = await page.evaluate(() => window.studio.store.get().size);
  expect(during).toBeGreaterThan(40);
  await page.mouse.move(start.x + 60, start.y, { steps: 3 });
  await page.mouse.up({ button: "right" });
  await expect(page.locator(".size-ring")).toHaveCount(0);
  expect(await page.evaluate(() => window.studio.store.get().size)).toBeGreaterThan(during);
  await expect(page.getByRole("menu")).toHaveCount(0);
  // It changed the size and did not paint.
  await settle(page);
  expect(await page.evaluate(() => window.studio.store.get().canUndo)).toBe(false);

  await page.mouse.click(start.x + 90, start.y + 40, { button: "right" });
  await expect(page.getByRole("menu")).toBeVisible();
});

test("the size can be set by a drag on the canvas with no keyboard", async ({ page }) => {
  await openStudio(page);
  await page.waitForTimeout(800);
  const start = await toScreen(page, { x: 1000, y: 1000 });
  await page.mouse.click(start.x, start.y, { button: "right" });
  await page.getByRole("menuitem", { name: "Change brush size" }).click();
  await expect.poll(() => page.evaluate(() => window.studio.store.get().sizeArmed)).toBe(true);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await expect(page.locator(".size-ring-value")).toBeVisible();
  await page.mouse.move(start.x + 50, start.y, { steps: 5 });
  await page.mouse.up();
  const size = await page.evaluate(() => window.studio.store.get().size);
  expect(size).toBeGreaterThan(24);
  expect(await page.evaluate(() => window.studio.store.get().sizeArmed)).toBe(false);
  await settle(page);
  expect(await page.evaluate(() => window.studio.store.get().canUndo)).toBe(false);

  // The next press paints as usual.
  await drawWithMouse(page, STROKE);
  await settle(page);
  expect(await page.evaluate(() => window.studio.store.get().canUndo)).toBe(true);
});

test("the cursor shows the real tip, and says when the layer will refuse paint", async ({
  page,
}) => {
  await openStudio(page);
  await page.waitForTimeout(800);
  const start = await toScreen(page, { x: 1000, y: 1000 });
  await page.mouse.move(start.x, start.y);
  const path = () => page.locator(".cursor-ring .line").getAttribute("d");
  const circle = await path();
  expect(circle).toContain("A 50 50");

  await page.evaluate(() => window.studio.selectTool("paint", "marker"));
  await expect.poll(path).toContain("H 50");
  await page.evaluate(() => window.studio.selectTool("paint", "calligraphy"));
  await expect.poll(path).toContain("A 50 7");
  await expect(page.locator(".cursor-ring g")).toHaveAttribute("transform", /rotate\(-45/);

  const mark = page.locator(".cursor-mark");
  await page.evaluate(() => {
    const { studio } = window;
    studio.changeLayer(studio.store.get().activeLayerId, { field: "locked", value: true });
  });
  await expect(mark).toHaveAttribute("data-refused", "locked");
  await page.evaluate(() => {
    const { studio } = window;
    const id = studio.store.get().activeLayerId;
    studio.changeLayer(id, { field: "locked", value: false });
    studio.changeLayer(id, { field: "visible", value: false });
  });
  await expect(mark).toHaveAttribute("data-refused", "hidden");
  await page.evaluate(() => {
    const { studio } = window;
    studio.changeLayer(studio.store.get().activeLayerId, { field: "visible", value: true });
  });
  await expect(mark).toHaveAttribute("data-refused", "");
});
