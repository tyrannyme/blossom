import { expect, test, type CDPSession } from "@playwright/test";

import {
  ask,
  drawWithMouse,
  gesture,
  hash,
  openStudio,
  pixel,
  settle,
  shown,
  solidPng,
  STROKE,
  toScreen,
  watchForErrors,
} from "./helpers";

const WHITE = [255, 255, 255, 255];

test("a mouse stroke reaches the document and the screen", async ({ page }) => {
  const problems = watchForErrors(page);
  await openStudio(page);
  expect(await pixel(page, 1000, 1010)).toEqual(WHITE);
  await drawWithMouse(page, STROKE);
  expect((await pixel(page, 1000, 1020))[0]).toBeLessThan(60);
  expect((await shown(page, { x: 1000, y: 1020 }))[0]).toBeLessThan(90);
  expect(await shown(page, { x: 300, y: 300 })).toEqual(WHITE);
  expect(problems).toEqual([]);
});

test("the paper is visibly on the screen", async ({ page }) => {
  await openStudio(page);
  await drawWithMouse(page, STROKE);
  await page.screenshot({ path: "test-results/studio.png" });
  const outside = await ask(page, "debug.screen", { x: 200, y: 8 });
  expect(outside[0]).toBeLessThan(250);
});

test("strokes land correctly under zoom and rotation", async ({ page }) => {
  await openStudio(page);
  for (const { zoom, rotation } of [
    { zoom: 0.8, rotation: 0.6 },
    { zoom: 0.5, rotation: 2.4 },
    { zoom: 1.5, rotation: -1.1 },
  ]) {
    // Keep the point under test in the middle of the viewport.
    const cos = Math.cos(rotation) * zoom;
    const sin = Math.sin(rotation) * zoom;
    const view = {
      x: 640 - 1000 * cos + 1000 * sin,
      y: 400 - 1000 * sin - 1000 * cos,
      zoom,
      rotation,
    };
    await page.evaluate((next) => window.studio.setView(next), view);
    await drawWithMouse(page, [
      { x: 900, y: 1000 },
      { x: 1100, y: 1000 },
    ]);
    expect((await pixel(page, 1000, 1000))[0]).toBeLessThan(60);
    expect((await shown(page, { x: 1000, y: 1000 }))[0]).toBeLessThan(120);
    await page.evaluate(() => window.studio.undo());
    await settle(page);
    expect(await pixel(page, 1000, 1000)).toEqual(WHITE);
  }
});

test("undo and redo work from buttons and keyboard, exactly", async ({ page }) => {
  await openStudio(page);
  const clean = await hash(page);
  await drawWithMouse(page, STROKE);
  const painted = await hash(page);
  expect(painted).not.toBe(clean);

  await page.getByRole("button", { name: "Undo" }).click();
  await settle(page);
  expect(await hash(page)).toBe(clean);

  await page.getByRole("button", { name: "Redo" }).click();
  await settle(page);
  expect(await hash(page)).toBe(painted);

  await page.keyboard.press("Control+z");
  await settle(page);
  expect(await hash(page)).toBe(clean);
  await page.keyboard.press("Control+Shift+z");
  await settle(page);
  expect(await hash(page)).toBe(painted);
});

test("the eraser removes paint", async ({ page }) => {
  await openStudio(page);
  await drawWithMouse(page, STROKE);
  await page.getByRole("button", { name: "Eraser" }).click();
  await page.evaluate(() => window.studio.setSize(120));
  await drawWithMouse(page, STROKE);
  expect(await pixel(page, 1000, 1020)).toEqual(WHITE);
});

test("a hidden layer refuses paint and says why", async ({ page }) => {
  await openStudio(page);
  const clean = await hash(page);
  await page.getByRole("button", { name: "Layers" }).click();
  await page.getByRole("button", { name: "Hide Layer 1" }).click();
  await settle(page);
  await drawWithMouse(page, STROKE);
  expect(await hash(page)).toBe(clean);
  await expect(page.getByRole("status")).toHaveText("This layer is hidden.");
});

test("layers can be added, reordered, renamed, and deleted", async ({ page }) => {
  await openStudio(page);
  await page.getByRole("button", { name: "Layers" }).click();
  await page.getByRole("button", { name: "Add layer" }).click();
  await expect(page.getByRole("button", { name: "Select Layer 2" })).toBeVisible();
  await page.getByLabel("Name").fill("Sky");
  await page.getByLabel("Name").blur();
  await expect(page.getByRole("button", { name: "Select Sky" })).toBeVisible();
  await page.getByRole("button", { name: "Move layer down" }).click();
  await settle(page);
  const order = await page.evaluate(() => window.studio.store.get().layers.map(({ name }) => name));
  expect(order).toEqual(["Sky", "Layer 1"]);
  await page.getByRole("button", { name: "Delete layer" }).click();
  await expect(page.getByRole("button", { name: "Select Sky" })).toBeHidden();
  await expect(page.getByRole("button", { name: "Delete layer" })).toBeDisabled();
});

test("export writes the painting without any proposal", async ({ page }) => {
  await openStudio(page);
  await drawWithMouse(page, STROKE);
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "File" }).click();
  await page.getByRole("button", { name: "Export", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Export", exact: true }).click();
  const file = await download;
  expect(file.suggestedFilename()).toBe("Untitled.png");
  const decoded = await page.evaluate(async () => {
    const bytes = await window.studio.client.request("file.export", {});
    const bitmap = await createImageBitmap(new Blob([bytes]));
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext("2d") as OffscreenCanvasRenderingContext2D;
    context.drawImage(bitmap, 0, 0);
    return {
      size: [bitmap.width, bitmap.height],
      painted: context.getImageData(1000, 1020, 1, 1).data[0],
    };
  });
  expect(decoded.size).toEqual([2048, 2048]);
  expect(decoded.painted).toBeLessThan(60);
});

test("importing an image adds it as a layer that undoes", async ({ page }) => {
  await openStudio(page);
  const clean = await hash(page);
  const encoded = await solidPng(page, "rgb(200, 40, 40)", 400, 400);
  await page.getByRole("button", { name: "File" }).click();
  await page.getByLabel("Import image file").setInputFiles({
    name: "reference.png",
    mimeType: "image/png",
    buffer: Buffer.from(encoded, "base64"),
  });
  await expect
    .poll(() => page.evaluate(() => window.studio.store.get().layers.map(({ name }) => name)))
    .toEqual(["Layer 1", "reference.png"]);
  expect(await pixel(page, 1024, 1024)).toEqual([200, 40, 40, 255]);
  await page.keyboard.press("Control+z");
  await settle(page);
  expect(await hash(page)).toBe(clean);
});

test("the view comes back from a lost GPU context", async ({ page }) => {
  await openStudio(page);
  await drawWithMouse(page, STROKE);
  await ask(page, "debug.loseContext", {});
  expect(await ask(page, "debug.screen", { x: 200, y: 8 })).toEqual([]);
  await ask(page, "debug.restoreContext", {});
  // While the context is lost there is nothing to read, so this also proves it was restored.
  await expect.poll(() => shown(page, { x: 300, y: 300 }), { timeout: 8000 }).toEqual(WHITE);
  expect((await shown(page, { x: 1000, y: 1020 }))[0]).toBeLessThan(90);
  await drawWithMouse(page, [
    { x: 300, y: 1000 },
    { x: 500, y: 1000 },
  ]);
  expect((await shown(page, { x: 400, y: 1000 }))[0]).toBeLessThan(90);
});

test.describe("pen and touch", () => {
  async function session(page: import("@playwright/test").Page): Promise<CDPSession> {
    return page.context().newCDPSession(page);
  }

  async function penStroke(
    cdp: CDPSession,
    from: { x: number; y: number },
    to: { x: number; y: number },
    force: number,
  ) {
    const event = (type: string, x: number, y: number, extra: object) =>
      cdp.send("Input.dispatchMouseEvent", {
        type,
        x,
        y,
        pointerType: "pen",
        ...extra,
      } as never);
    await event("mouseMoved", from.x, from.y, { force: 0 });
    await event("mousePressed", from.x, from.y, {
      button: "left",
      clickCount: 1,
      buttons: 1,
      force,
    });
    for (let step = 1; step <= 12; step += 1) {
      const t = step / 12;
      await event("mouseMoved", from.x + (to.x - from.x) * t, from.y + (to.y - from.y) * t, {
        button: "left",
        buttons: 1,
        force,
      });
    }
    await event("mouseReleased", to.x, to.y, { button: "left", clickCount: 1, force: 0 });
  }

  test("pen pressure changes the width of a stroke", async ({ page }) => {
    await openStudio(page);
    await page.evaluate(() => window.studio.setSize(120));
    const cdp = await session(page);
    const start = await toScreen(page, { x: 600, y: 600 });
    const end = await toScreen(page, { x: 1400, y: 600 });
    await penStroke(cdp, start, end, 1);
    await settle(page);
    // Fifty document pixels off-center is inside a full-pressure 120 px stroke.
    expect((await pixel(page, 1000, 650))[0]).toBeLessThan(60);

    const startLight = await toScreen(page, { x: 600, y: 1400 });
    const endLight = await toScreen(page, { x: 1400, y: 1400 });
    await penStroke(cdp, startLight, endLight, 0.1);
    await settle(page);
    expect((await pixel(page, 1000, 1400))[0]).toBeLessThan(60);
    expect(await pixel(page, 1000, 1450)).toEqual(WHITE);
  });

  test("a two-finger tap undoes, and a three-finger tap redoes", async ({ page }) => {
    await openStudio(page);
    const clean = await hash(page);
    await drawWithMouse(page, STROKE);
    const painted = await hash(page);
    const cdp = await session(page);
    const a = await toScreen(page, { x: 400, y: 400 });
    const b = await toScreen(page, { x: 600, y: 400 });
    const c = await toScreen(page, { x: 800, y: 400 });

    await gesture(cdp, [
      ["touchStart", [a, b]],
      ["touchEnd", []],
    ]);
    await settle(page);
    expect(await hash(page)).toBe(clean);

    await gesture(cdp, [
      ["touchStart", [a, b, c]],
      ["touchEnd", []],
    ]);
    await settle(page);
    expect(await hash(page)).toBe(painted);
  });

  test("a pinch is not a tap, so it undoes nothing", async ({ page }) => {
    await openStudio(page);
    await drawWithMouse(page, STROKE);
    const painted = await hash(page);
    const cdp = await session(page);
    const a = await toScreen(page, { x: 400, y: 400 });
    const b = await toScreen(page, { x: 600, y: 400 });
    await gesture(cdp, [
      ["touchStart", [a, b]],
      ["touchMove", [a, { x: b.x + 60, y: b.y }]],
      ["touchEnd", []],
    ]);
    await settle(page);
    expect(await hash(page)).toBe(painted);
  });

  test("one finger paints, and two fingers navigate without leaving a mark", async ({ page }) => {
    await openStudio(page);
    const cdp = await session(page);
    const a = await toScreen(page, { x: 800, y: 800 });
    const b = await toScreen(page, { x: 1200, y: 800 });
    await gesture(cdp, [
      ["touchStart", [a]],
      ["touchMove", [{ x: (a.x + b.x) / 2, y: a.y }]],
      ["touchMove", [b]],
      ["touchEnd", []],
    ]);
    await settle(page);
    expect((await pixel(page, 1000, 800))[0]).toBeLessThan(60);
    const painted = await hash(page);
    const before = await page.evaluate(() => window.studio.view);

    const left = { x: 500, y: 400 };
    const right = { x: 700, y: 400 };
    await gesture(cdp, [
      ["touchStart", [left]],
      ["touchStart", [left, right]],
      [
        "touchMove",
        [
          { x: 480, y: 380 },
          { x: 740, y: 430 },
        ],
      ],
      [
        "touchMove",
        [
          { x: 460, y: 360 },
          { x: 780, y: 460 },
        ],
      ],
      ["touchEnd", []],
    ]);
    await settle(page);

    const after = await page.evaluate(() => window.studio.view);
    expect(after.zoom).toBeGreaterThan(before.zoom * 1.2);
    expect(Math.abs(after.rotation - before.rotation)).toBeGreaterThan(0.1);
    expect(await hash(page)).toBe(painted);
  });

  test("a pen stops fingers from painting", async ({ page }) => {
    await openStudio(page);
    const cdp = await session(page);
    const start = await toScreen(page, { x: 600, y: 600 });
    const end = await toScreen(page, { x: 700, y: 600 });
    await penStroke(cdp, start, end, 0.8);
    await settle(page);
    const painted = await hash(page);
    const before = await page.evaluate(() => window.studio.view);

    const finger = await toScreen(page, { x: 1000, y: 1400 });
    await gesture(cdp, [
      ["touchStart", [finger]],
      ["touchMove", [{ x: finger.x + 90, y: finger.y }]],
      ["touchEnd", []],
    ]);
    await settle(page);
    expect(await hash(page)).toBe(painted);
    const after = await page.evaluate(() => window.studio.view);
    expect(after.x).toBeCloseTo(before.x + 90, 0);
  });
});

test("the grain brush leaves texture, and exports what is shown", async ({ page }) => {
  await openStudio(page);
  await page.getByRole("button", { name: "Brush", exact: true }).click();
  await page.getByRole("button", { name: "Chalk", exact: true }).click();
  await page.keyboard.press("Escape");
  await page.evaluate(() => window.studio.setSize(160));
  await drawWithMouse(page, [
    { x: 500, y: 1000 },
    { x: 1500, y: 1000 },
  ]);
  const values = new Set<number>();
  for (let x = 900; x < 1100; x += 7) values.add(((await pixel(page, x, 1000))[0] as number) >> 4);
  expect(values.size).toBeGreaterThan(3);
  expect(await ask(page, "debug.parity", {})).toEqual({ worst: 0, differing: 0 });
});

test("stabilization ignores shake, and the line still ends at the pen", async ({ page }) => {
  await openStudio(page);
  await page.getByRole("button", { name: "Brush", exact: true }).click();
  await page.getByRole("slider", { name: "Stabilization", exact: true }).fill("1");
  await page.keyboard.press("Escape");
  await page.evaluate(() => window.studio.setSize(6));

  // Lines run down the middle, and the shake runs off to the side of them.
  const shake = 18 / (await page.evaluate(() => window.studio.view.zoom));
  const points = [];
  for (let step = 0; step <= 40; step += 1) {
    points.push({ x: 600 + step * 20, y: 1000 + (step % 2 === 0 ? -shake : shake) });
  }
  await drawWithMouse(page, points);

  let reached = 0;
  for (let y = 900; y < 1100; y += 1) {
    if (((await pixel(page, 1000, y))[0] as number) < 200) reached += 1;
  }
  expect(reached).toBeLessThan(30);
  const last = points.at(-1) as { x: number; y: number };
  expect((await pixel(page, Math.round(last.x), Math.round(last.y)))[0]).toBeLessThan(100);
});

test("a tool's first click selects it, and the next opens its settings", async ({ page }) => {
  await openStudio(page);
  const eraser = page.getByRole("button", { name: "Eraser", exact: true });
  const panel = page.locator(".panel");
  await eraser.click();
  await expect(eraser).toHaveAttribute("aria-pressed", "true");
  await expect(panel).toBeHidden();
  await eraser.click();
  await expect(panel).toBeVisible();
  await eraser.click();
  await expect(panel).toBeHidden();
});

test("painting closes a panel, and the stroke still lands", async ({ page }) => {
  await openStudio(page);
  const clean = await hash(page);
  await page.getByRole("button", { name: "Brush", exact: true }).click();
  await expect(page.locator(".panel")).toBeVisible();
  // Off to the right, since the panel covers the left of a window this size.
  await drawWithMouse(page, [
    { x: 1500, y: 900 },
    { x: 1800, y: 1000 },
  ]);
  await expect(page.locator(".panel")).toBeHidden();
  expect(await hash(page)).not.toBe(clean);
});

test("the size stepper moves from the smallest size", async ({ page }) => {
  await openStudio(page);
  await page.evaluate(() => window.studio.setSize(1));
  await page.getByRole("button", { name: "Brush", exact: true }).click();
  await page.getByRole("button", { name: "Increase Size" }).click();
  expect(await page.evaluate(() => window.studio.store.get().size)).toBe(2);
  await page.getByRole("button", { name: "Decrease Size" }).click();
  expect(await page.evaluate(() => window.studio.store.get().size)).toBe(1);
});

test("the edge sliders change the brush by keyboard and by pointer", async ({ page }) => {
  await openStudio(page);
  await page.evaluate(() => window.studio.setSize(1));
  await page.getByRole("slider", { name: "Size", exact: true }).first().focus();
  await page.keyboard.press("ArrowUp");
  expect(await page.evaluate(() => window.studio.store.get().size)).toBe(2);

  const track = page.locator(".edge-track").nth(1);
  const box = (await track.boundingBox()) as { x: number; y: number; height: number };
  await page.mouse.move(box.x + 20, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.up();
  const opacity = await page.evaluate(() => window.studio.store.get().opacity.paint);
  expect(opacity).toBeGreaterThan(0.4);
  expect(opacity).toBeLessThan(0.6);
});

test("the color swatch shows the color that paints, from the start and after a pick", async ({
  page,
}) => {
  await openStudio(page);
  const swatch = () =>
    page.evaluate(() => {
      const core = document.querySelector(".bcp-trigger-btn") as HTMLElement;
      const [r, g, b] = (getComputedStyle(core).backgroundColor.match(/\d+/g) ?? []).map(Number);
      return [r, g, b];
    });
  const closeTo = (actual: (number | undefined)[], expected: number[]) => {
    for (const [index, value] of expected.entries()) {
      expect(Math.abs((actual[index] as number) - value)).toBeLessThanOrEqual(2);
    }
  };
  const hexToRgb = (hex: string) => [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16));
  const color = () => page.evaluate(() => window.studio.store.get().color);
  closeTo(await swatch(), hexToRgb(await color()));

  await page.locator(".bcp-trigger-btn").click();
  const white = page.getByRole("button", { name: /hsla\(\d+, 0%, 100%/ });
  await white.click();
  expect(await color()).toBe("#ffffff");
  // The flower closes itself once a color is chosen.
  await expect(page.locator(".bcp-trigger-btn")).toHaveAttribute("aria-expanded", "false");
  closeTo(await swatch(), [255, 255, 255]);

  await page.locator(".bcp-trigger-btn").click();
  await page.getByRole("button", { name: /hsla\(\d+, 0%, 0%/ }).click();
  expect(await color()).toBe("#000000");
  await drawWithMouse(page, STROKE);
  expect(await pixel(page, 1000, 1020)).toEqual([0, 0, 0, 255]);
});

test("a layer's thumbnail shows its paint", async ({ page }) => {
  await openStudio(page);
  await page.evaluate(() => window.studio.setSize(120));
  await drawWithMouse(page, STROKE);
  await expect
    .poll(() =>
      page.evaluate(() => {
        const canvas = document.querySelector(".thumbnail canvas") as HTMLCanvasElement;
        const { data } = (canvas.getContext("2d") as CanvasRenderingContext2D).getImageData(
          0,
          0,
          canvas.width,
          canvas.height,
        );
        let painted = 0;
        for (let index = 3; index < data.length; index += 4) {
          if ((data[index] as number) > 200) painted += 1;
        }
        return painted;
      }),
    )
    .toBeGreaterThan(5);
});

test("the left-handed layout mirrors the tools, and is remembered", async ({ page }) => {
  await openStudio(page);
  const pen = page.getByRole("button", { name: "Brush", exact: true });
  const leftOfCenter = async () => ((await pen.boundingBox())?.x ?? 0) < 640;
  expect(await leftOfCenter()).toBe(true);
  await page.getByRole("button", { name: "More", exact: true }).click();
  await page.getByRole("button", { name: "Left-handed layout" }).click();
  await page.keyboard.press("Escape");
  expect(await leftOfCenter()).toBe(false);
  await page.reload();
  await expect(pen).toBeVisible();
  expect(await leftOfCenter()).toBe(false);
});

test("the brush ring is the size the brush paints", async ({ page }) => {
  await openStudio(page);
  await page.evaluate(() => window.studio.setSize(100));
  const zoom = await page.evaluate(() => window.studio.view.zoom);
  await page.mouse.move(640, 400);
  const circle = await page.locator(".cursor-ring").boundingBox();
  expect(circle?.width).toBeCloseTo(100 * zoom, 0);
  expect(Math.abs((circle?.x ?? 0) + (circle?.width ?? 0) / 2 - 640)).toBeLessThan(2);
  expect(Math.abs((circle?.y ?? 0) + (circle?.height ?? 0) / 2 - 400)).toBeLessThan(2);
});
