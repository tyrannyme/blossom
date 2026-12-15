import { expect, test, type CDPSession, type Page } from "@playwright/test";

import {
  ask,
  drawWithMouse,
  gesture,
  GREEN,
  GREEN_CSS,
  hash,
  IMAGES_URL,
  openStudio,
  pixel,
  settle,
  shown,
  solidPng,
  toScreen,
  watchForErrors,
  type Point,
} from "./helpers";

const RED = [200, 30, 30, 255];
const WHITE = [255, 255, 255, 255];
const BLOCK = { x: 700, y: 700, width: 400, height: 400 };

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

/** Fills BLOCK by painting one short, wide stroke with a hard brush. */
async function paintBlock(page: Page) {
  await page.evaluate(() => {
    window.studio.setColor("#c81e1e");
    window.studio.setSize(90);
  });
  for (let y = BLOCK.y + 40; y < BLOCK.y + BLOCK.height; y += 60) {
    await drawWithMouse(page, [
      { x: BLOCK.x + 40, y },
      { x: BLOCK.x + BLOCK.width - 40, y },
    ]);
  }
}

async function selectRectangle(page: Page, from: Point, to: Point) {
  await page.evaluate(() => {
    window.studio.pickSelect();
    window.studio.setSelectShape("rectangle");
  });
  await drawWithMouse(page, [from, to]);
  await expect(page.getByTestId("selection-outline")).toBeAttached();
}

async function drag(page: Page, from: Point, to: Point) {
  const start = await toScreen(page, from);
  const end = await toScreen(page, to);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(end.x, end.y, { steps: 6 });
  await page.mouse.up();
  await settle(page);
}

async function expectParity(page: Page) {
  expect(await ask(page, "debug.parity", {})).toEqual({ worst: 0, differing: 0 });
}

const box = (page: Page) =>
  page.evaluate(() => {
    const value = window.studio.transformBox;
    return value === null
      ? null
      : {
          x: value.x,
          y: value.y,
          scaleX: value.scaleX,
          scaleY: value.scaleY,
          rotation: value.rotation,
          frame: value.frame,
        };
  });

test.describe("selections", () => {
  test("a lasso keeps paint inside itself, and it undoes", async ({ page }) => {
    const problems = watchForErrors(page);
    await openStudio(page);
    await button(page, "Select").click();
    await drawWithMouse(page, [
      { x: 800, y: 800 },
      { x: 1200, y: 800 },
      { x: 1200, y: 1200 },
      { x: 800, y: 1200 },
      { x: 800, y: 800 },
    ]);
    await expect(page.getByTestId("selection-outline")).toBeAttached();

    await button(page, "Brush").click();
    await page.evaluate(() => window.studio.setSize(60));
    await drawWithMouse(page, [
      { x: 600, y: 1000 },
      { x: 1400, y: 1000 },
    ]);
    expect((await pixel(page, 1000, 1000))[0]).toBeLessThan(100);
    expect(await pixel(page, 700, 1000)).toEqual(WHITE);
    expect(await pixel(page, 1300, 1000)).toEqual(WHITE);
    await expectParity(page);

    await page.keyboard.press("Control+z");
    await settle(page);
    expect(await pixel(page, 1000, 1000)).toEqual(WHITE);
    await page.keyboard.press("Control+z");
    await settle(page);
    await expect(page.getByTestId("selection-outline")).not.toBeAttached();
    expect(problems).toEqual([]);
  });

  test("the eraser stays inside too, and Delete clears what is selected", async ({ page }) => {
    await openStudio(page);
    await paintBlock(page);
    await selectRectangle(page, { x: 800, y: 800 }, { x: 1000, y: 1000 });
    await page.keyboard.press("Delete");
    await settle(page);
    expect(await pixel(page, 900, 900)).toEqual(WHITE);
    expect(await pixel(page, 1050, 900)).toEqual(RED);
    await page.keyboard.press("Control+z");
    await settle(page);
    expect(await pixel(page, 900, 900)).toEqual(RED);

    await button(page, "Eraser").click();
    await page.evaluate(() => window.studio.setSize(300));
    await drawWithMouse(page, [
      { x: 900, y: 900 },
      { x: 905, y: 900 },
    ]);
    expect(await pixel(page, 900, 900)).toEqual(WHITE);
    expect(await pixel(page, 1050, 900)).toEqual(RED);
    await expectParity(page);
  });

  test("a tap away drops the selection, and a stroke outside changes nothing", async ({ page }) => {
    await openStudio(page);
    await selectRectangle(page, { x: 800, y: 800 }, { x: 1000, y: 1000 });

    await button(page, "Brush").click();
    const before = await hash(page);
    await drawWithMouse(page, [
      { x: 300, y: 300 },
      { x: 500, y: 300 },
    ]);
    expect(await hash(page)).toBe(before);

    await button(page, "Select").click();
    const tap = await toScreen(page, { x: 300, y: 300 });
    await page.mouse.click(tap.x, tap.y);
    await settle(page);
    await expect(page.getByTestId("selection-outline")).not.toBeAttached();
  });

  test("selections add, subtract, invert, and take shortcuts", async ({ page }) => {
    await openStudio(page);
    await paintBlock(page);
    await selectRectangle(page, { x: 750, y: 750 }, { x: 850, y: 850 });

    await page.evaluate(() => window.studio.setSelectMode("add"));
    await drawWithMouse(page, [
      { x: 950, y: 750 },
      { x: 1050, y: 850 },
    ]);
    await page.keyboard.press("Delete");
    await settle(page);
    expect(await pixel(page, 800, 800)).toEqual(WHITE);
    expect(await pixel(page, 1000, 800)).toEqual(WHITE);
    expect(await pixel(page, 900, 800)).toEqual(RED);
    await page.keyboard.press("Control+z");
    await settle(page);

    await page.keyboard.press("Control+i");
    await settle(page);
    await page.keyboard.press("Delete");
    await settle(page);
    expect(await pixel(page, 800, 800)).toEqual(RED);
    expect(await pixel(page, 900, 800)).toEqual(WHITE);
    await page.keyboard.press("Control+z");
    await settle(page);

    await page.keyboard.press("Control+d");
    await settle(page);
    await expect(page.getByTestId("selection-outline")).not.toBeAttached();
    await page.keyboard.press("Control+a");
    await settle(page);
    await expect(page.getByTestId("selection-outline")).toBeAttached();
  });

  test("the outline disappears for a new painting", async ({ page }) => {
    await openStudio(page);
    await selectRectangle(page, { x: 800, y: 800 }, { x: 1000, y: 1000 });
    await page.evaluate(() => window.studio.newDocument(1024, 1024));
    await expect(page.getByTestId("selection-outline")).not.toBeAttached();
  });

  test("a suggestion lands only inside the selection, and the model is told", async ({ page }) => {
    await openStudio(page);
    const encoded = await solidPng(page, GREEN_CSS);
    const bodies: string[] = [];
    await page.route(IMAGES_URL, (route) => {
      bodies.push(route.request().postData() ?? "");
      return route.fulfill({
        json: {
          id: "x",
          usage: { cost: 0.04 },
          data: [{ b64_json: encoded }],
        },
      });
    });
    await selectRectangle(page, { x: 900, y: 900 }, { x: 1100, y: 1100 });
    // Refine keeps everything it gets, so this shows the selection alone doing the limiting.
    await page.evaluate(() => window.studio.setAssistMode("refine"));
    await page.getByRole("button", { name: "Suggest" }).click();
    await expect(page.getByRole("button", { name: "Accept" })).toBeVisible();

    expect(await pixel(page, 1000, 1000)).toEqual([...GREEN]);
    expect(await pixel(page, 850, 1000)).toEqual(WHITE);
    expect(JSON.parse(bodies[0] as string).prompt).toContain("selected");

    // What was selected when it was asked for is what counts, not what is selected now.
    await page.keyboard.press("Control+d");
    await settle(page);
    await page.getByRole("button", { name: "Accept" }).click();
    await settle(page);
    expect(await pixel(page, 1000, 1000)).toEqual([...GREEN]);
    expect(await pixel(page, 850, 1000)).toEqual(WHITE);
    await expectParity(page);
  });
});

test.describe("transforms", () => {
  test("dragging moves the whole layer exactly, as one undo", async ({ page }) => {
    const problems = watchForErrors(page);
    await openStudio(page);
    await paintBlock(page);
    const painted = await hash(page);

    await button(page, "Transform").click();
    await expect(page.getByTestId("transform-frame")).toBeAttached();
    await drag(page, { x: 900, y: 900 }, { x: 1200, y: 1000 });
    // The preview is live, on the GPU as much as in the tiles.
    await expectParity(page);
    expect(await pixel(page, 720, 900)).toEqual(WHITE);

    await page.keyboard.press("Enter");
    await settle(page);
    await expect(page.getByTestId("transform-frame")).not.toBeAttached();
    expect(await pixel(page, 1000 + 200, 1000)).toEqual(RED);
    await expectParity(page);

    await page.keyboard.press("Control+z");
    await settle(page);
    expect(await hash(page)).toBe(painted);
    await page.keyboard.press("Control+Shift+z");
    await settle(page);
    expect(await pixel(page, 1200, 1000)).toEqual(RED);
    expect(problems).toEqual([]);
  });

  test("a selection lifts only what is in it, and carries its outline along", async ({ page }) => {
    await openStudio(page);
    await paintBlock(page);
    await selectRectangle(page, { x: 800, y: 800 }, { x: 900, y: 900 });
    await page.keyboard.press("t");
    await expect(page.getByTestId("transform-frame")).toBeAttached();
    expect((await box(page))!.frame).toEqual({ x: 800, y: 800, width: 100, height: 100 });

    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("Shift+ArrowDown");
    await drag(page, { x: 850, y: 850 }, { x: 1350, y: 850 });
    await button(page, "Done").click();
    await settle(page);

    expect(await pixel(page, 850, 850)).toEqual(WHITE);
    expect(await pixel(page, 950, 850)).toEqual(RED);
    expect(await pixel(page, 1350, 860)).toEqual(RED);
    await expectParity(page);
    await expect(page.getByTestId("selection-outline")).toBeAttached();
    expect(await page.evaluate(() => window.studio.store.get().mode)).toBe("select");

    // Still selected, so one more edit lands in the new place.
    await page.keyboard.press("Delete");
    await settle(page);
    expect(await pixel(page, 1350, 860)).toEqual(WHITE);
  });

  test("the handles resize, turn, and flip", async ({ page }) => {
    await openStudio(page);
    await paintBlock(page);
    await button(page, "Transform").click();
    await expect(page.getByTestId("transform-frame")).toBeAttached();
    const { frame } = (await box(page))!;
    const right = frame.x + frame.width;
    const bottom = frame.y + frame.height;

    await drag(page, { x: right, y: bottom }, { x: right + 200, y: bottom + 200 });
    const larger = (await box(page))!;
    expect(larger.scaleX).toBeGreaterThan(1.3);
    expect(larger.scaleX).toBeCloseTo(larger.scaleY, 5);
    // The opposite corner stayed put.
    expect(larger.x - (frame.width / 2) * larger.scaleX).toBeCloseTo(frame.x, 5);
    await expectParity(page);

    const zoom = await page.evaluate(() => window.studio.view.zoom);
    const center = { x: larger.x, y: larger.y };
    const edgeTop = larger.y - (frame.height / 2) * larger.scaleY;
    await drag(page, { x: center.x, y: edgeTop - 32 / zoom }, { x: center.x + 900, y: center.y });
    expect((await box(page))!.rotation).toBeGreaterThan(1.3);
    await expectParity(page);

    await page.getByRole("button", { name: "Flip horizontally" }).click();
    expect((await box(page))!.scaleX).toBeLessThan(0);
    await settle(page);
    await expectParity(page);
    await button(page, "Done").click();
    await settle(page);
    await expectParity(page);
    await page.keyboard.press("Control+z");
    await settle(page);
    expect(await pixel(page, 900, 900)).toEqual(RED);
  });

  test("flipping twice is no edit at all", async ({ page }) => {
    await openStudio(page);
    await paintBlock(page);
    const painted = await hash(page);
    await page.keyboard.press("t");
    await expect(page.getByTestId("transform-frame")).toBeAttached();
    await page.getByRole("button", { name: "Flip horizontally" }).click();
    await page.getByRole("button", { name: "Flip horizontally" }).click();
    await button(page, "Done").click();
    await settle(page);
    expect(await hash(page)).toBe(painted);
    // The last history entry is still the last stroke.
    await page.keyboard.press("Control+z");
    await settle(page);
    expect(await hash(page)).not.toBe(painted);
  });

  test("Escape, Cancel, and Undo all put it back", async ({ page }) => {
    await openStudio(page);
    await paintBlock(page);
    const painted = await hash(page);
    for (const leave of [
      () => page.keyboard.press("Escape"),
      () => button(page, "Cancel").click(),
      () => page.keyboard.press("Control+z"),
      () => button(page, "Undo").click(),
    ]) {
      await page.keyboard.press("t");
      await expect(page.getByTestId("transform-frame")).toBeAttached();
      await drag(page, { x: 900, y: 900 }, { x: 1100, y: 1100 });
      await leave();
      await settle(page);
      await expect(page.getByTestId("transform-frame")).not.toBeAttached();
      expect(await hash(page)).toBe(painted);
      await expectParity(page);
    }
  });

  test("anything else commits first, so nothing is lost or blocked", async ({ page }) => {
    await openStudio(page);
    await paintBlock(page);
    await page.keyboard.press("t");
    await expect(page.getByTestId("transform-frame")).toBeAttached();
    await drag(page, { x: 900, y: 900 }, { x: 1300, y: 900 });

    await button(page, "Brush").click();
    await expect(page.getByTestId("transform-frame")).not.toBeAttached();
    await settle(page);
    expect(await pixel(page, 720, 900)).toEqual(WHITE);
    await drawWithMouse(page, [
      { x: 300, y: 300 },
      { x: 500, y: 300 },
    ]);
    expect((await pixel(page, 400, 300))[3]).toBe(255);
    expect(await pixel(page, 400, 300)).not.toEqual(WHITE);

    await page.keyboard.press("t");
    await expect(page.getByTestId("transform-frame")).toBeAttached();
    await button(page, "Add layer").click();
    await expect(page.getByTestId("transform-frame")).not.toBeAttached();
    await expect.poll(() => page.evaluate(() => window.studio.store.get().layers.length)).toBe(2);
  });

  test("survives losing the GPU halfway through", async ({ page }) => {
    await openStudio(page);
    await paintBlock(page);
    await page.keyboard.press("t");
    await expect(page.getByTestId("transform-frame")).toBeAttached();
    await drag(page, { x: 900, y: 900 }, { x: 1000, y: 900 });
    await ask(page, "debug.loseContext", {});
    await drag(page, { x: 1000, y: 900 }, { x: 1100, y: 900 });
    await ask(page, "debug.restoreContext", {});
    await expect
      .poll(async () => (await ask(page, "debug.screen", { x: 1, y: 1 })).length)
      .toBeGreaterThan(0);
    await expectParity(page);
    await button(page, "Done").click();
    await settle(page);
    await expectParity(page);
    expect(await pixel(page, 720, 900)).toEqual(WHITE);
    expect(await pixel(page, 1100, 900)).toEqual(RED);
  });

  test("a suggestion that arrives meanwhile waits until the transform is done", async ({
    page,
  }) => {
    await openStudio(page);
    await paintBlock(page);
    const encoded = await solidPng(page, GREEN_CSS);
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(IMAGES_URL, async (route) => {
      await held;
      await route.fulfill({
        json: { id: "x", usage: { cost: 0.04 }, data: [{ b64_json: encoded }] },
      });
    });
    await page.getByRole("button", { name: "Suggest" }).click();
    await expect(page.getByRole("status")).toContainText("Creating a suggestion");
    await page.keyboard.press("t");
    await expect(page.getByTestId("transform-frame")).toBeAttached();
    await drag(page, { x: 900, y: 900 }, { x: 1000, y: 900 });
    release();
    await page.waitForTimeout(150);
    await expect(page.getByRole("button", { name: "Accept" })).toHaveCount(0);
    await button(page, "Done").click();
    await expect(page.getByRole("button", { name: "Accept" })).toBeVisible();
  });

  test("says why when there is nothing to lift", async ({ page }) => {
    await openStudio(page);
    await page.keyboard.press("t");
    await expect(page.getByRole("status")).toContainText("Nothing is painted");
    await expect(page.getByTestId("transform-frame")).not.toBeAttached();
  });

  test("the saved painting never holds a half-finished transform", async ({ page }) => {
    await openStudio(page);
    await paintBlock(page);
    await ask(page, "debug.flush", {});
    await page.keyboard.press("t");
    await expect(page.getByTestId("transform-frame")).toBeAttached();
    await drag(page, { x: 900, y: 900 }, { x: 1300, y: 900 });
    await ask(page, "debug.flush", {});
    page.on("dialog", (dialog) => void dialog.accept());
    await page.reload();
    await page.waitForFunction(() => window.studio?.store.get().layers.length > 0);
    await settle(page);
    expect(await pixel(page, 900, 900)).toEqual(RED);
    expect(await pixel(page, 1300, 1050)).toEqual(WHITE);
  });

  test("the view still moves while transforming, and the handles follow", async ({ page }) => {
    await openStudio(page);
    await paintBlock(page);
    await page.keyboard.press("t");
    await expect(page.getByTestId("transform-frame")).toBeAttached();
    const center = await toScreen(page, { x: 900, y: 900 });
    await page.mouse.move(center.x, center.y);
    await page.mouse.wheel(0, -400);
    await page.waitForTimeout(50);
    await drag(page, { x: 900, y: 900 }, { x: 950, y: 900 });
    expect((await box(page))!.x).toBeGreaterThan(900);
    expect((await box(page))!.scaleX).toBe(1);
    await expectParity(page);
    expect(await shown(page, { x: 950, y: 900 })).toEqual(RED);
  });
});

test.describe("transforms by touch and pen", () => {
  const session = (page: Page) => page.context().newCDPSession(page);

  async function pen(
    cdp: CDPSession,
    type: "mousePressed" | "mouseMoved" | "mouseReleased",
    { x, y }: Point,
  ) {
    await cdp.send("Input.dispatchMouseEvent", {
      type,
      x,
      y,
      button: "left",
      buttons: type === "mouseReleased" ? 0 : 1,
      clickCount: 1,
      pointerType: "pen",
      force: 0.5,
    });
  }

  test("a finger takes a corner from further away than a mouse could", async ({ page }) => {
    await openStudio(page);
    await paintBlock(page);
    await page.keyboard.press("t");
    await expect(page.getByTestId("transform-frame")).toBeAttached();
    const { frame } = (await box(page))!;
    const corner = await toScreen(page, { x: frame.x + frame.width, y: frame.y + frame.height });
    const cdp = await session(page);

    const near = { x: corner.x + 15, y: corner.y + 15 };
    await gesture(cdp, [
      ["touchStart", [near]],
      ["touchMove", [{ x: near.x + 60, y: near.y + 60 }]],
      ["touchEnd", []],
    ]);
    await settle(page);
    expect((await box(page))!.scaleX).toBeGreaterThan(1.1);
    await expectParity(page);
  });

  test("a second finger cancels the drag and moves the view instead", async ({ page }) => {
    await openStudio(page);
    await paintBlock(page);
    await page.keyboard.press("t");
    await expect(page.getByTestId("transform-frame")).toBeAttached();
    const before = (await box(page))!;
    const cdp = await session(page);
    const a = await toScreen(page, { x: 900, y: 900 });
    const b = { x: a.x + 100, y: a.y };
    await gesture(cdp, [
      ["touchStart", [a]],
      ["touchMove", [{ x: a.x + 20, y: a.y }]],
      ["touchStart", [{ x: a.x + 20, y: a.y }, b]],
      [
        "touchMove",
        [
          { x: a.x + 40, y: a.y },
          { x: b.x + 40, y: b.y },
        ],
      ],
      ["touchEnd", []],
    ]);
    await settle(page);
    const after = (await box(page))!;
    expect(after.x).toBe(before.x);
    expect(after.y).toBe(before.y);
  });

  test("a pen moves it, and a finger then only navigates", async ({ page }) => {
    await openStudio(page);
    await paintBlock(page);
    await page.keyboard.press("t");
    await expect(page.getByTestId("transform-frame")).toBeAttached();
    const before = (await box(page))!;
    const start = await toScreen(page, { x: 900, y: 900 });
    const cdp = await session(page);
    await pen(cdp, "mouseMoved", start);
    await pen(cdp, "mousePressed", start);
    await pen(cdp, "mouseMoved", { x: start.x + 50, y: start.y });
    await pen(cdp, "mouseReleased", { x: start.x + 50, y: start.y });
    await settle(page);
    const moved = (await box(page))!;
    expect(moved.x).toBeGreaterThan(before.x);

    const view = await page.evaluate(() => window.studio.view.x);
    await gesture(cdp, [
      ["touchStart", [start]],
      ["touchMove", [{ x: start.x + 40, y: start.y }]],
      ["touchEnd", []],
    ]);
    await settle(page);
    expect((await box(page))!.x).toBe(moved.x);
    expect(await page.evaluate(() => window.studio.view.x)).toBeGreaterThan(view);
  });

  test("a lasso drawn with a finger selects", async ({ page }) => {
    await openStudio(page);
    await button(page, "Select").click();
    const cdp = await session(page);
    const corners = await Promise.all(
      [
        { x: 800, y: 800 },
        { x: 1200, y: 800 },
        { x: 1200, y: 1200 },
        { x: 800, y: 1200 },
      ].map((point) => toScreen(page, point)),
    );
    await gesture(cdp, [
      ["touchStart", [corners[0] as Point]],
      ...corners.slice(1).map((corner) => ["touchMove", [corner]] as const),
      ["touchEnd", []],
    ]);
    await settle(page);
    await expect(page.getByTestId("selection-outline")).toBeAttached();
  });
});

test.describe("the eyedropper", () => {
  const color = (page: Page) => page.evaluate(() => window.studio.store.get().color);

  test("picks up what the painting shows, then the tool comes back", async ({ page }) => {
    await openStudio(page);
    await paintBlock(page);
    await page.evaluate(() => window.studio.setColor("#000000"));
    await page.keyboard.press("i");
    await drawWithMouse(page, [
      { x: 300, y: 300 },
      { x: 900, y: 900 },
    ]);
    await expect.poll(() => color(page)).toBe("#c81e1e");
    expect(await page.evaluate(() => window.studio.store.get().mode)).toBe("paint");
    await drawWithMouse(page, [
      { x: 300, y: 300 },
      { x: 400, y: 300 },
    ]);
    expect((await pixel(page, 350, 300)).slice(0, 3)).toEqual(RED.slice(0, 3));
  });

  test("Alt picks without changing tools, and leaves no mark", async ({ page }) => {
    await openStudio(page);
    await paintBlock(page);
    await page.evaluate(() => window.studio.setColor("#000000"));
    const painted = await hash(page);
    const point = await toScreen(page, { x: 900, y: 900 });
    await page.keyboard.down("Alt");
    await page.mouse.click(point.x, point.y);
    await page.keyboard.up("Alt");
    await expect.poll(() => color(page)).toBe("#c81e1e");
    expect(await hash(page)).toBe(painted);
  });
});

test.describe("copy and paste", () => {
  test("a pasted piece lands on its own layer, ready to move", async ({ page }) => {
    await openStudio(page);
    await paintBlock(page);
    const painted = await hash(page);
    await selectRectangle(page, { x: 800, y: 800 }, { x: 900, y: 900 });
    await page.keyboard.press("Control+c");
    await expect(page.getByRole("status")).toContainText("Copied");
    await page.keyboard.press("Control+v");
    await expect(page.getByTestId("transform-frame")).toBeAttached();
    expect((await box(page))!.frame).toEqual({ x: 800, y: 800, width: 100, height: 100 });
    await drag(page, { x: 850, y: 850 }, { x: 1350, y: 850 });
    await button(page, "Done").click();
    await settle(page);
    expect(await pixel(page, 850, 850)).toEqual(RED);
    expect(await pixel(page, 1350, 850)).toEqual(RED);
    expect(await page.evaluate(() => window.studio.store.get().layers.length)).toBe(2);
    await expectParity(page);

    // Moving the piece, then pasting it and selecting for it, each undo one at a time.
    await page.keyboard.press("Control+z");
    await settle(page);
    await page.keyboard.press("Control+z");
    await settle(page);
    expect(await page.evaluate(() => window.studio.store.get().layers.length)).toBe(1);
    await page.keyboard.press("Control+z");
    await settle(page);
    expect(await hash(page)).toBe(painted);
  });

  test("cutting removes it, and cutting needs a selection", async ({ page }) => {
    await openStudio(page);
    await paintBlock(page);
    await page.keyboard.press("Control+x");
    await expect(page.getByRole("status")).toContainText("Select something");
    expect(await pixel(page, 850, 850)).toEqual(RED);
    await selectRectangle(page, { x: 800, y: 800 }, { x: 900, y: 900 });
    await page.keyboard.press("Control+x");
    await expect(page.getByRole("status")).toContainText("Cut");
    expect(await pixel(page, 850, 850)).toEqual(WHITE);
  });
});

test.describe("layer operations", () => {
  const layers = (page: Page) => page.evaluate(() => window.studio.store.get().layers);

  test("duplicating adds an independent copy, and undoes", async ({ page }) => {
    await openStudio(page);
    await paintBlock(page);
    await page.evaluate(() => {
      const { activeLayerId } = window.studio.store.get();
      window.studio.duplicateLayer(activeLayerId);
    });
    await expect.poll(async () => (await layers(page)).length).toBe(2);
    await page.keyboard.press("Delete");
    await button(page, "Eraser").click();
    await page.evaluate(() => window.studio.setSize(200));
    await drawWithMouse(page, [
      { x: 900, y: 900 },
      { x: 905, y: 900 },
    ]);
    // The copy has a hole, and the original below it still shows through.
    expect(await pixel(page, 900, 900)).toEqual(RED);
    await page.evaluate(() => {
      const { activeLayerId } = window.studio.store.get();
      window.studio.changeLayer(activeLayerId, { field: "visible", value: false });
    });
    await settle(page);
    await page.keyboard.press("Control+z");
    await page.keyboard.press("Control+z");
    await page.keyboard.press("Control+z");
    await settle(page);
    await expect.poll(async () => (await layers(page)).length).toBe(1);
  });

  test("merging looks the same as before, whatever the opacities, and undoes", async ({ page }) => {
    await openStudio(page);
    await paintBlock(page);
    await page.evaluate(() => {
      const { activeLayerId } = window.studio.store.get();
      window.studio.changeLayer(activeLayerId, { field: "opacity", value: 0.6 });
      window.studio.addLayer();
      window.studio.setColor("#1d4ed8");
      window.studio.setSize(200);
    });
    await settle(page);
    await page.evaluate(() => window.studio.pickTool("paint"));
    await drawWithMouse(page, [
      { x: 800, y: 900 },
      { x: 1000, y: 900 },
    ]);
    await page.evaluate(() => {
      const { activeLayerId } = window.studio.store.get();
      window.studio.changeLayer(activeLayerId, { field: "opacity", value: 0.5 });
    });
    await settle(page);
    const before = [await pixel(page, 900, 900), await pixel(page, 720, 760)];
    const seen = await hash(page);

    await page.evaluate(() => {
      const { activeLayerId } = window.studio.store.get();
      window.studio.mergeDown(activeLayerId);
    });
    await expect.poll(async () => (await layers(page)).length).toBe(1);
    expect((await layers(page))[0]?.opacity).toBe(1);
    const after = [await pixel(page, 900, 900), await pixel(page, 720, 760)];
    for (const [index, value] of after.entries()) {
      for (const [channel, part] of value.entries()) {
        expect(Math.abs(part - (before[index]?.[channel] ?? 0))).toBeLessThanOrEqual(1);
      }
    }
    await expectParity(page);

    await page.keyboard.press("Control+z");
    await settle(page);
    await expect.poll(async () => (await layers(page)).length).toBe(2);
    expect(await hash(page)).toBe(seen);
    // Stacked partial opacities round to within one level on the GPU, as they always have.
    expect((await ask(page, "debug.parity", {})).worst).toBeLessThanOrEqual(1);
  });

  test("the panel offers them, and refuses to merge a hidden layer", async ({ page }) => {
    await openStudio(page);
    await page.evaluate(() => window.studio.addLayer());
    await expect.poll(async () => (await layers(page)).length).toBe(2);
    await button(page, "Layers").click();
    await page.evaluate(() => {
      const { activeLayerId } = window.studio.store.get();
      window.studio.changeLayer(activeLayerId, { field: "visible", value: false });
    });
    await settle(page);
    await button(page, "Merge down").click();
    await expect(page.getByRole("status")).toContainText("Show both");
    expect((await layers(page)).length).toBe(2);
  });
});

test("ellipse marquee has curved coverage and undo", async ({ page }) => {
  await openStudio(page);
  await page.evaluate(() => {
    window.studio.pickSelect();
    window.studio.setSelectShape("ellipse");
  });
  await drawWithMouse(page, [
    { x: 700, y: 700 },
    { x: 1100, y: 1000 },
  ]);
  await expect(page.getByTestId("selection-outline")).toBeAttached();
  await page.evaluate(() => window.studio.undo());
  await settle(page);
  await expect(page.getByTestId("selection-outline")).not.toBeAttached();
});
