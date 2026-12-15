import { expect, test, type Page } from "@playwright/test";

import { ask, drawWithMouse, openStudio, pixel, settle, toScreen, watchForErrors } from "./helpers";

const WHITE = [255, 255, 255, 255];

async function darkRows(page: Page, x: number, y: number, reach: number) {
  let rows = 0;
  for (let offset = -reach; offset <= reach; offset += 2) {
    const value = await pixel(page, x, y + offset);
    if ((value[0] as number) < 250) rows += 1;
  }
  return rows;
}

test("every brush in the library paints, and its swatch shows", async ({ page }) => {
  const problems = watchForErrors(page);
  await openStudio(page);
  await page.getByRole("button", { name: "Brush", exact: true }).click();
  const names = await page
    .locator(".brush-library button")
    .evaluateAll((buttons) => buttons.map((button) => button.getAttribute("aria-label") as string));
  expect(names).toHaveLength(9);
  const swatch = await page
    .locator(".brush-library canvas")
    .first()
    .evaluate((canvas: HTMLCanvasElement) => {
      const { data } = canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height);
      return data.some((value, index) => index % 4 === 3 && value > 0);
    });
  expect(swatch).toBe(true);

  let y = 200;
  for (const name of names) {
    await page.getByRole("button", { name: "Brush", exact: true }).click();
    if (!(await page.locator(".brush-library").isVisible())) {
      await page.getByRole("button", { name: "Brush", exact: true }).click();
    }
    await page.getByRole("button", { name, exact: true }).click();
    await page.keyboard.press("Escape");
    await page.evaluate(() => window.studio.setSize(60));
    await drawWithMouse(page, [
      { x: 300, y },
      { x: 1500, y },
    ]);
    let touched = false;
    for (let x = 400; x < 1400 && !touched; x += 37) {
      touched = (await pixel(page, x, y))[0] !== 255;
    }
    expect(touched, name).toBe(true);
    expect(await pixel(page, 900, y + 100)).toEqual(WHITE);
    y += 200;
  }
  expect(problems).toEqual([]);
});

test("smudging drags paint on the canvas, on screen as in the file", async ({ page }) => {
  const problems = watchForErrors(page);
  await openStudio(page);
  await page.evaluate(() => {
    window.studio.setColor("#c81e1e");
    window.studio.setSize(200);
  });
  await drawWithMouse(page, [
    { x: 500, y: 1000 },
    { x: 800, y: 1000 },
  ]);
  expect(await pixel(page, 1100, 1000)).toEqual(WHITE);

  await page.keyboard.press("s");
  await page.evaluate(() => {
    window.studio.setSize(160);
    window.studio.setOpacity(1);
  });
  await drawWithMouse(page, [
    { x: 800, y: 1000 },
    { x: 1200, y: 1000 },
  ]);
  const smeared = await pixel(page, 1000, 1000);
  expect(smeared[1]).toBeLessThan(250);
  expect(smeared[0]).toBeGreaterThan(smeared[1] as number);
  expect((await ask(page, "debug.parity", {})).worst).toBe(0);

  await page.keyboard.press("Control+z");
  await settle(page);
  expect(await pixel(page, 1100, 1000)).toEqual(WHITE);
  expect((await ask(page, "debug.parity", {})).worst).toBe(0);
  expect(problems).toEqual([]);
});

test("the phone's extra buttons stay off the desktop panel", async ({ page }) => {
  await openStudio(page);
  await page.getByRole("button", { name: "Brush", exact: true }).click();
  await expect(page.locator(".brush-library")).toBeVisible();
  await expect(page.getByRole("button", { name: "Pick color" })).toBeHidden();
});

test("setting a color shows on the swatch", async ({ page }) => {
  await openStudio(page);
  await page.evaluate(() => window.studio.setColor("#1d4ed8"));
  const value = await page.evaluate(() => window.studio.store.get().pickerValue);
  expect(value.hue).toBeGreaterThan(215);
  expect(value.hue).toBeLessThan(235);
});

test("the eraser keeps its own brush", async ({ page }) => {
  await openStudio(page);
  await page.evaluate(() => window.studio.selectTool("paint", "spray"));
  await page.getByRole("button", { name: "Eraser", exact: true }).click();
  await page.getByRole("button", { name: "Eraser", exact: true }).click();
  await expect(page.getByRole("button", { name: "Ink", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await page.getByRole("button", { name: "Soft", exact: true }).click();
  const brushes = await page.evaluate(() => {
    const { brush, eraserBrush } = window.studio.store.get();
    return { brush, eraserBrush };
  });
  expect(brushes).toEqual({ brush: "spray", eraserBrush: "soft" });
});

test("leaning a real pen event widens a pencil", async ({ page }) => {
  await openStudio(page);
  await page.evaluate(() => {
    window.studio.selectTool("paint", "pencil");
    window.studio.setColor("#000000");
    window.studio.setSize(30);
  });
  const cdp = await page.context().newCDPSession(page);
  const stroke = async (y: number, tiltX: number, tiltY: number) => {
    const from = await toScreen(page, { x: 400, y });
    const to = await toScreen(page, { x: 1600, y });
    const send = (type: string, x: number, buttons: number) =>
      cdp.send("Input.dispatchMouseEvent", {
        type: type as "mouseMoved",
        x,
        y: from.y,
        button: "left",
        buttons,
        clickCount: 1,
        pointerType: "pen",
        force: 0.8,
        tiltX,
        tiltY,
      });
    await send("mouseMoved", from.x, 0);
    await send("mousePressed", from.x, 1);
    for (let step = 1; step <= 24; step += 1) {
      await send("mouseMoved", from.x + ((to.x - from.x) * step) / 24, 1);
    }
    await send("mouseReleased", to.x, 0);
    await settle(page);
  };
  await stroke(500, 0, 0);
  await stroke(1400, 0, 70);
  const upright = await darkRows(page, 1000, 500, 120);
  const leaning = await darkRows(page, 1000, 1400, 120);
  expect(upright).toBeGreaterThan(0);
  expect(leaning).toBeGreaterThan(upright * 1.5);
});
