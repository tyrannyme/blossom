import { expect, test, type Page } from "@playwright/test";

import { ask, drawWithMouse, hash, openStudio, pixel, settle, watchForErrors } from "./helpers";

test.use({ viewport: { width: 1440, height: 900 } });

const SIDE = 400;

async function replay(page: Page): Promise<unknown> {
  await settle(page);
  return ask(page, "debug.replay", {});
}

/** A square painting: a violet stroke with a mask stroked through its middle, in a blended group. */
async function maskedInGroup(page: Page): Promise<{ id: number; group: number }> {
  await openStudio(page);
  await page.evaluate((side) => window.studio.newDocument(side, side, [255, 255, 255]), SIDE);
  await page.waitForFunction((side) => window.studio.store.get().width === side, SIDE);
  await page.evaluate(() => {
    window.studio.setColor("#5a20c0");
    window.studio.setSize(80);
  });
  await drawWithMouse(page, [
    { x: 40, y: 200 },
    { x: 360, y: 200 },
  ]);
  const id = await page.evaluate(() => window.studio.store.get().activeLayerId);
  await page.evaluate(
    (layer) => window.studio.client.send({ type: "group.create", ids: [layer] }),
    id,
  );
  await page.waitForFunction(() => window.studio.store.get().groups.length === 1);
  const group = await page.evaluate(() => window.studio.store.get().groups[0]?.id ?? 0);
  await page.evaluate((target) => window.studio.addMask(target), id);
  await page.waitForFunction(() => window.studio.store.get().editingMask);
  await page.evaluate(() => {
    window.studio.setColor("#000000");
    window.studio.setSize(60);
  });
  await drawWithMouse(page, [
    { x: 200, y: 150 },
    { x: 200, y: 250 },
  ]);
  await page.evaluate((target) => window.studio.selectLayer(target), id);
  await page.waitForFunction(() => !window.studio.store.get().editingMask);
  await settle(page);
  return { id, group };
}

test("a preview on a masked layer inside blended groups matches Apply, and undo is one step", async ({
  page,
}) => {
  test.setTimeout(90_000);
  const problems = watchForErrors(page);
  const { id, group } = await maskedInGroup(page);
  await page.evaluate(
    (target) => window.studio.changeGroup(target, { field: "blend", value: "multiply" }),
    group,
  );
  await page.evaluate(
    (target) => window.studio.changeGroup(target, { field: "opacity", value: 0.7 }),
    group,
  );
  await page.evaluate(
    (target) => window.studio.client.send({ type: "group.create", ids: [target] }),
    group,
  );
  await page.waitForFunction(() => window.studio.store.get().groups.length === 2);
  await page.evaluate(() =>
    window.studio.client.send({
      type: "selection.set",
      polygon: [20, 150, 320, 150, 320, 250, 20, 250],
      mode: "new",
    }),
  );
  await settle(page);
  const before = await hash(page);
  for (const adjustment of [
    { kind: "hsl", hue: 75, saturation: 0.4, lightness: -0.2 },
    { kind: "levels", black: 30, gamma: 1.4, white: 220, outputBlack: 10, outputWhite: 240 },
  ] as const) {
    const parity = await ask(page, "debug.adjustParity", { id, adjustment });
    expect(parity.worst).toBeLessThanOrEqual(3);
  }
  const blur = await ask(page, "debug.adjustParity", {
    id,
    adjustment: { kind: "blur", radius: 6 },
  });
  expect(blur.worst).toBeLessThanOrEqual(3);
  expect(await hash(page)).toBe(before);
  await page.evaluate((adjustment) => window.studio.applyAdjustment(adjustment), {
    kind: "hsl",
    hue: 90,
    saturation: 0,
    lightness: 0,
  } as const);
  await settle(page);
  expect(await hash(page)).not.toBe(before);
  await page.evaluate(() => window.studio.undo());
  await settle(page);
  expect(await hash(page)).toBe(before);
  await expect(replay(page)).resolves.toMatchObject({ match: true });
  expect(problems).toEqual([]);
});

test("adjustments refuse on the mask, and on hidden or locked groups, with a notice", async ({
  page,
}) => {
  const { id, group } = await maskedInGroup(page);
  const open = () => page.evaluate(() => window.studio.openAdjust("adjustHsl"));
  await page.evaluate((target) => window.studio.selectLayer(target, true), id);
  await page.waitForFunction(() => window.studio.store.get().editingMask);
  await open();
  await expect(page.getByText(/not its mask/)).toBeVisible();
  await expect(page.getByRole("dialog", { name: "Hue and saturation" })).toHaveCount(0);

  await page.evaluate((target) => window.studio.selectLayer(target), id);
  await page.evaluate(
    (target) => window.studio.changeGroup(target, { field: "locked", value: true }),
    group,
  );
  await settle(page);
  await open();
  await expect(page.getByText("This layer is in a locked group.")).toBeVisible();
  await expect(page.getByRole("dialog", { name: "Hue and saturation" })).toHaveCount(0);

  await page.evaluate(
    (target) => window.studio.changeGroup(target, { field: "locked", value: false }),
    group,
  );
  await page.evaluate(
    (target) => window.studio.changeGroup(target, { field: "visible", value: false }),
    group,
  );
  await settle(page);
  await open();
  await expect(page.getByText("This layer is in a hidden group.")).toBeVisible();
  await expect(page.getByRole("dialog", { name: "Hue and saturation" })).toHaveCount(0);
});

test("a resize carries a mask inside a group on screen, undoes, and replays", async ({ page }) => {
  test.setTimeout(90_000);
  const problems = watchForErrors(page);
  const { id } = await maskedInGroup(page);
  const hidden = await pixel(page, 200, 200);
  const shownBefore = await pixel(page, 330, 200);
  expect(hidden.slice(0, 3)).toEqual([255, 255, 255]);
  const before = await hash(page);

  await page.evaluate(() => window.studio.applyCanvasSize(500, 460, 37, 11));
  await page.waitForFunction(() => window.studio.store.get().width === 500);
  await settle(page);
  expect(await pixel(page, 237, 211)).toEqual(hidden);
  expect(await pixel(page, 367, 211)).toEqual(shownBefore);
  // A mask reveals everywhere new, and the new canvas has no paint yet.
  expect(await pixel(page, 490, 450)).toEqual([255, 255, 255, 255]);
  expect((await ask(page, "debug.parity", {})).worst).toBeLessThanOrEqual(1);

  await page.evaluate(() => window.studio.applyScale(250, 230, true));
  await page.waitForFunction(() => window.studio.store.get().width === 250);
  await settle(page);
  expect((await ask(page, "debug.parity", {})).worst).toBeLessThanOrEqual(1);
  await expect(replay(page)).resolves.toMatchObject({ match: true });

  await page.evaluate(() => window.studio.undo());
  await page.evaluate(() => window.studio.undo());
  await page.waitForFunction((side) => window.studio.store.get().width === side, SIDE);
  await settle(page);
  expect(await hash(page)).toBe(before);
  expect(await page.evaluate(() => window.studio.store.get().layers[0]?.mask !== null)).toBe(true);
  expect((await ask(page, "debug.parity", {})).worst).toBeLessThanOrEqual(1);

  await page.evaluate(() => window.studio.redo());
  await page.waitForFunction(() => window.studio.store.get().width === 500);
  await settle(page);
  expect(await pixel(page, 237, 211)).toEqual(hidden);
  await page.evaluate((target) => window.studio.selectLayer(target), id);
  expect(problems).toEqual([]);
});

test("the Sketchbook cover and export preview follow a change of size", async ({ page }) => {
  test.setTimeout(60_000);
  await maskedInGroup(page);
  await page.evaluate(() => window.studio.applyCanvasSize(800, 200, 0, 0));
  await page.waitForFunction(() => window.studio.store.get().width === 800);
  await settle(page);
  const exported = await page.evaluate(async () => {
    const bytes = await window.studio.exportPreview(undefined);
    return Array.from(new Uint8Array(bytes));
  });
  const size = await page.evaluate(async (buffer) => {
    const bitmap = await createImageBitmap(
      new Blob([new Uint8Array(buffer)], { type: "image/png" }),
    );
    return [bitmap.width, bitmap.height];
  }, exported);
  expect((size[0] as number) / (size[1] as number)).toBeCloseTo(4, 1);

  await ask(page, "debug.flush", {});
  await expect
    .poll(async () => {
      const entry = await page.evaluate(async () => {
        const list = await window.studio.client.request("library.list", {});
        const current = list[0];
        if (current === undefined || current.thumbnail === null) return null;
        const bitmap = await createImageBitmap(
          new Blob([current.thumbnail], { type: "image/png" }),
        );
        return {
          width: current.width,
          height: current.height,
          thumb: [bitmap.width, bitmap.height],
        };
      });
      if (entry === null) return null;
      const [width, height] = entry.thumb as [number, number];
      return { size: [entry.width, entry.height], shape: Math.round((width / height) * 10) / 10 };
    })
    .toEqual({ size: [800, 200], shape: 4 });
});

test("a timelapse and filmstrip run across a pause, a mask, and a change of size", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const problems = watchForErrors(page);
  const { id } = await maskedInGroup(page);
  await ask(page, "history.setPaused", { paused: true });
  // Work done while paused is only in the picture taken on resume.
  await page.evaluate((target) => window.studio.selectLayer(target, true), id);
  await page.evaluate(() => {
    window.studio.setColor("#000000");
    window.studio.setSize(40);
  });
  await drawWithMouse(page, [
    { x: 80, y: 180 },
    { x: 120, y: 220 },
  ]);
  await ask(page, "history.setPaused", { paused: false });
  // Still on the mask, which the picture has to carry, or this lands as paint in the replay.
  await drawWithMouse(page, [
    { x: 300, y: 180 },
    { x: 330, y: 220 },
  ]);
  await page.evaluate((target) => window.studio.selectLayer(target), id);
  await page.evaluate(() => window.studio.applyCanvasSize(520, 300, 40, -30));
  await page.waitForFunction(() => window.studio.store.get().width === 520);
  await settle(page);
  await expect(replay(page)).resolves.toMatchObject({ match: true });

  await page.evaluate(() => void window.studio.exportTimelapse(null));
  const ready = page.getByRole("dialog", { name: "Your timelapse" });
  await expect(ready.locator("video")).toBeVisible({ timeout: 60_000 });
  await page.waitForFunction(() => {
    const video = document.querySelector("video") as HTMLVideoElement | null;
    return video !== null && video.videoWidth > 0;
  });
  expect(
    await page.evaluate(() => {
      const video = document.querySelector("video") as HTMLVideoElement;
      return [video.videoWidth, video.videoHeight];
    }),
  ).toEqual([520, 300]);
  await ready.getByRole("button", { name: "Close" }).click();
  await page.evaluate(() => window.studio.openHistory());
  const history = page.getByRole("dialog", { name: "How this was made" });
  await expect(history.locator(".film-frame img")).toBeVisible({ timeout: 45_000 });
  expect(problems).toEqual([]);
});
