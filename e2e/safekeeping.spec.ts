import { readFileSync } from "node:fs";

import { expect, test, type Page } from "@playwright/test";
import { unzipSync } from "fflate";

import {
  ask,
  drawWithMouse,
  GREEN_CSS,
  hash,
  IMAGES_URL,
  openStudio,
  settle,
  solidPng,
  STROKE,
} from "./helpers";

const SECOND = [
  { x: 300, y: 300 },
  { x: 700, y: 400 },
];

/** Lets a test decide which parts of storage refuse to write, as a full disk would. */
async function breakableStorage(page: Page): Promise<(stores: readonly string[]) => Promise<void>> {
  await page.context().route("**/assets/painting.worker-*.js", async (route) => {
    const response = await route.fetch();
    const patch = `
      let broken = [];
      new BroadcastChannel("break-storage").onmessage = ({ data }) => { broken = data; };
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (...given) {
        if (broken.includes(this.name)) throw new DOMException("Full", "QuotaExceededError");
        return put.apply(this, given);
      };
    `;
    await route.fulfill({ response, body: patch + (await response.text()) });
  });
  return async (stores) => {
    await page.evaluate(
      (names) => new BroadcastChannel("break-storage").postMessage(names),
      [...stores],
    );
    await settle(page);
  };
}

const reload = async (page: Page) => {
  await page.reload();
  await page.waitForFunction(() => window.studio.store.get().layers.length > 0);
};

const width = (page: Page) => page.evaluate(() => window.studio.store.get().width);

test("leaving a painting that could not be saved asks first", async ({ page }) => {
  const breakStores = await breakableStorage(page);
  await openStudio(page);
  await drawWithMouse(page, STROKE);
  await ask(page, "debug.flush", {});
  const first = await page.evaluate(() => window.studio.store.get().paintingId);
  await page.evaluate(() => window.studio.newDocument(1000, 1000));
  await expect.poll(() => width(page)).toBe(1000);

  await breakStores(["documents"]);
  await drawWithMouse(page, SECOND);
  const painted = await hash(page);
  const dialog = page.getByRole("dialog", { name: /isn.t saved/ });

  await page.evaluate((id) => window.studio.openPainting(id), first);
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Stay" }).click();
  expect(await hash(page)).toBe(painted);

  await page.evaluate(() => void window.studio.newDocument(600, 600));
  await expect(dialog).toBeVisible();
  const download = page.waitForEvent("download");
  await dialog.getByRole("button", { name: "Save a file" }).click();
  const saved = readFileSync(await (await download).path());
  const after = page.getByRole("dialog", { name: "Leave this painting?" });
  await after.getByRole("button", { name: "Stay" }).click();
  expect(await hash(page)).toBe(painted);

  await page.evaluate((id) => window.studio.openPainting(id), first);
  await dialog.getByRole("button", { name: "Leave anyway" }).click();
  await expect.poll(() => width(page)).toBe(2048);

  // The file it offered holds the painting that was left.
  await breakStores([]);
  await page.evaluate(
    (bytes) => window.studio.openFile(new File([new Uint8Array(bytes)], "kept.blossom")),
    [...saved],
  );
  await expect.poll(() => width(page)).toBe(1000);
  expect(await hash(page)).toBe(painted);
});

test("a painting that will not open leaves the one on screen alone", async ({ page }) => {
  await openStudio(page);
  await drawWithMouse(page, STROKE);
  await ask(page, "debug.flush", {});
  const first = await page.evaluate(() => window.studio.store.get().paintingId);
  await page.evaluate(() => window.studio.newDocument(1000, 1000));
  await expect.poll(() => width(page)).toBe(1000);
  await drawWithMouse(page, SECOND);
  await ask(page, "debug.flush", {});
  const painted = await hash(page);
  await page.evaluate(
    (id) =>
      new Promise<void>((resolve) => {
        const request = indexedDB.open("blossom");
        request.onsuccess = () => {
          const transaction = request.result.transaction(["documents", "tiles"], "readwrite");
          const wanted = transaction.objectStore("documents").get(id);
          wanted.onsuccess = () => {
            for (const layer of wanted.result.layers) {
              for (const [, tile] of layer.tiles) transaction.objectStore("tiles").delete(tile);
            }
          };
          transaction.oncomplete = () => {
            request.result.close();
            resolve();
          };
        };
      }),
    first,
  );
  await page.evaluate((id) => window.studio.openPainting(id), first);
  await expect(page.getByText("That painting could not be opened.")).toBeVisible();
  expect(await hash(page)).toBe(painted);
  await reload(page);
  expect(await hash(page)).toBe(painted);
});

test("a file can be saved while the recording cannot be written", async ({ page }) => {
  const breakStores = await breakableStorage(page);
  await openStudio(page);
  await drawWithMouse(page, STROKE);
  await ask(page, "history.flush", {});
  await breakStores(["history"]);
  await drawWithMouse(page, SECOND);
  const painted = await hash(page);
  const download = page.waitForEvent("download");
  await page.evaluate(() => window.studio.exportProjectAs("Kept", true));
  const saved = readFileSync(await (await download).path());
  await breakStores([]);
  await page.evaluate(
    (bytes) => window.studio.openFile(new File([new Uint8Array(bytes)], "kept.blossom")),
    [...saved],
  );
  await expect.poll(() => page.evaluate(() => window.studio.store.get().paintingName)).toBe("kept");
  expect(await hash(page)).toBe(painted);
  expect((await ask(page, "debug.replay", {})).match).toBe(true);
});

test("a replay stays exact across reloads, a lost selection, and undo past a pause", async ({
  page,
}) => {
  await openStudio(page);
  await drawWithMouse(page, STROKE);
  await page.evaluate(() => {
    window.studio.pickSelect();
    window.studio.setSelectShape("rectangle");
  });
  await drawWithMouse(page, [
    { x: 300, y: 300 },
    { x: 900, y: 900 },
  ]);
  await settle(page);
  await ask(page, "history.flush", {});
  // A selection is not saved, so after this the same stroke lands everywhere.
  await reload(page);
  await page.evaluate(() => window.studio.selectTool("paint"));
  await page.keyboard.press("Control+z");
  await drawWithMouse(page, [
    { x: 100, y: 600 },
    { x: 1500, y: 700 },
  ]);
  await settle(page);
  expect((await ask(page, "debug.replay", {})).match).toBe(true);

  await page.evaluate(() => window.studio.setHistoryPaused(true));
  await drawWithMouse(page, SECOND);
  await page.evaluate(() => window.studio.setHistoryPaused(false));
  await drawWithMouse(page, [
    { x: 900, y: 1500 },
    { x: 1500, y: 1500 },
  ]);
  for (let step = 0; step < 4; step += 1) await page.keyboard.press("Control+z");
  await settle(page);
  expect((await ask(page, "debug.replay", {})).match).toBe(true);
  for (let step = 0; step < 2; step += 1) await page.keyboard.press("Control+y");
  await drawWithMouse(page, SECOND);
  await settle(page);
  expect((await ask(page, "debug.replay", {})).match).toBe(true);
});

test("a painting an earlier version hid comes back to the Sketchbook", async ({ page }) => {
  await openStudio(page);
  await drawWithMouse(page, STROKE);
  await ask(page, "debug.flush", {});
  const painted = await hash(page);
  const id = await page.evaluate(() => window.studio.store.get().paintingId);
  await page.evaluate(
    (hidden) =>
      new Promise<void>((resolve) => {
        const request = indexedDB.open("blossom");
        request.onsuccess = () => {
          const transaction = request.result.transaction(["documents", "paintings"], "readwrite");
          const documents = transaction.objectStore("documents");
          const record = documents.get(hidden);
          record.onsuccess = () => {
            documents.put(record.result, `damaged:${hidden}`);
            documents.delete(hidden);
            transaction.objectStore("paintings").delete(hidden);
          };
          transaction.oncomplete = () => {
            request.result.close();
            resolve();
          };
        };
      }),
    id,
  );
  await reload(page);
  const entries = await page.evaluate(() => window.studio.listPaintings());
  expect(entries.map(({ name }) => name)).toContain("Recovered painting");
  await page.evaluate((hidden) => window.studio.openPainting(hidden), id);
  expect(await hash(page)).toBe(painted);
});

test("a backup carries the artist's brushes, and restoring adds only missing ones", async ({
  page,
}) => {
  await openStudio(page);
  await drawWithMouse(page, STROKE);
  await page.evaluate(() => window.studio.duplicateBrush("ink"));
  const brushes = () =>
    page.evaluate(() => window.studio.store.get().customBrushes.map(({ name }) => name));
  expect(await brushes()).toHaveLength(1);
  const download = page.waitForEvent("download");
  await page.evaluate(() => window.studio.backUpAll());
  const saved = readFileSync(await (await download).path());
  const restore = () =>
    page.evaluate(
      (bytes) => window.studio.openFile(new File([new Uint8Array(bytes)], "backup.zip")),
      [...saved],
    );
  const before = await brushes();
  await restore();
  expect(await brushes()).toEqual(before);
  await page.evaluate(() => {
    const [mine] = window.studio.store.get().customBrushes;
    window.studio.deleteBrush(mine!.id);
  });
  await restore();
  expect(await brushes()).toEqual(before);
});

test.describe("History says only what was recorded", () => {
  const said = async (page: Page) => {
    await settle(page);
    await page.evaluate(() => window.studio.openHistory());
    const line = page.locator(".authorship");
    await expect(line).toBeVisible();
    return (await line.textContent()) ?? "";
  };
  const suggestion = async (page: Page) => {
    const png = await solidPng(page, GREEN_CSS);
    await page.route(IMAGES_URL, (route) =>
      route.fulfill({ json: { data: [{ b64_json: png }], usage: { cost: 0.04 } } }),
    );
    await page.getByRole("button", { name: "Suggest" }).click();
    await page.getByRole("button", { name: "Accept" }).click({ timeout: 20_000 });
    await settle(page);
  };

  test("for an imported image", async ({ page }) => {
    await openStudio(page);
    const png = await solidPng(page, GREEN_CSS);
    await page.evaluate(async (encoded) => {
      const bytes = Uint8Array.from(atob(encoded), (character) => character.charCodeAt(0));
      await window.studio.importImage(new File([bytes], "found.png", { type: "image/png" }));
    }, png);
    await drawWithMouse(page, STROKE);
    expect(await said(page)).toBe(
      "Recorded: 1 stroke over 1 sitting, 1 image imported, no AI suggestions accepted.",
    );
  });

  test("for a piece of another painting", async ({ page }) => {
    await openStudio(page);
    await drawWithMouse(page, STROKE);
    await page.evaluate(() => {
      window.studio.selectAll();
      return window.studio.copy();
    });
    await page.evaluate(() => window.studio.newDocument(1000, 1000));
    await expect.poll(() => width(page)).toBe(1000);
    await page.evaluate(() => window.studio.paste());
    expect(await said(page)).toContain("1 piece pasted from another painting");
  });

  test("for work done while paused", async ({ page }) => {
    await openStudio(page);
    await drawWithMouse(page, STROKE);
    await page.evaluate(() => window.studio.setHistoryPaused(true));
    await suggestion(page);
    await page.evaluate(() => window.studio.setHistoryPaused(false));
    await drawWithMouse(page, SECOND);
    expect(await said(page)).toContain("Part of this painting was not recorded.");
  });

  test("for a recording deleted and begun again", async ({ page }) => {
    await openStudio(page);
    await drawWithMouse(page, STROKE);
    await suggestion(page);
    await page.evaluate(() => window.studio.setHistoryEnabled(false));
    await page.evaluate(() => window.studio.setHistoryEnabled(true));
    await drawWithMouse(page, SECOND);
    expect(await said(page)).toContain("Part of this painting was not recorded.");
  });

  test("for a suggestion undone, and brought back", async ({ page }) => {
    await openStudio(page);
    await drawWithMouse(page, STROKE);
    await suggestion(page);
    await page.keyboard.press("Control+z");
    expect(await said(page)).toContain("no AI suggestions accepted.");
    await page.evaluate(() => window.studio.closeDialog());
    await page.keyboard.press("Control+y");
    expect(await said(page)).toContain("1 AI suggestion accepted.");
  });
});

for (const size of [390, 360]) {
  test(`the first words on a ${size} pixel phone keep clear of the sliders`, async ({ page }) => {
    await page.setViewportSize({ width: size, height: size === 390 ? 844 : 740 });
    await openStudio(page, { key: false, welcomed: false });
    const welcome = await page.locator(".welcome").boundingBox();
    const sliders = await page.locator(".edge-slider").all();
    expect(sliders.length).toBeGreaterThan(0);
    for (const slider of sliders) {
      const box = await slider.boundingBox();
      if (welcome === null || box === null) continue;
      const apart =
        welcome.x >= box.x + box.width ||
        welcome.x + welcome.width <= box.x ||
        welcome.y >= box.y + box.height ||
        welcome.y + welcome.height <= box.y;
      expect(apart).toBe(true);
    }
    await page.screenshot({ path: `test-results/welcome-${size}.png` });
  });
}

/** Runs before the painting worker's own code. */
async function inWorker(page: Page, patch: string): Promise<void> {
  await page.context().route("**/assets/painting.worker-*.js", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, body: `${patch};${await response.text()}` });
  });
}

test("a full disk on the first visit still lets you paint, and says so", async ({ page }) => {
  await inWorker(
    page,
    `IDBObjectStore.prototype.put = () => { throw new DOMException("Full", "QuotaExceededError"); }`,
  );
  await openStudio(page);
  const blank = await hash(page);
  await drawWithMouse(page, STROKE);
  expect(await hash(page)).not.toBe(blank);
  await expect(page.getByText("This browser is not keeping your painting")).toBeVisible();
});

test("with site data blocked, it opens instead of blaming another tab", async ({ page }) => {
  await page.addInitScript(() => {
    const refuse = () => Promise.reject(new DOMException("Blocked", "SecurityError"));
    Object.defineProperty(navigator, "locks", { value: { request: refuse } });
  });
  await openStudio(page);
  await expect(page.getByText("open in another tab")).toHaveCount(0);
});

test("without WebGL2, saved paintings can still be backed up", async ({ page }) => {
  await openStudio(page);
  await drawWithMouse(page, STROKE);
  await ask(page, "debug.flush", {});
  await inWorker(page, "OffscreenCanvas.prototype.getContext = () => null");
  await page.reload();
  await expect(page.getByText("Turn on hardware acceleration")).toBeVisible();
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Back up everything" }).click();
  expect(readFileSync(await (await download).path()).length).toBeGreaterThan(1000);
});

test("shortcuts work on a keyboard without Latin letters", async ({ page }) => {
  await openStudio(page);
  await drawWithMouse(page, STROKE);
  const press = (init: { key: string; code: string; ctrlKey?: boolean }) =>
    page.evaluate((given) => window.dispatchEvent(new KeyboardEvent("keydown", given)), init);
  await press({ key: "у", code: "KeyE" });
  expect(await page.evaluate(() => window.studio.store.get().tool)).toBe("erase");
  await press({ key: "я", code: "KeyZ", ctrlKey: true });
  await settle(page);
  expect(await page.evaluate(() => window.studio.store.get().canUndo)).toBe(false);
  const size = () => page.evaluate(() => window.studio.store.get().size);
  const before = await size();
  await press({ key: "ъ", code: "BracketRight" });
  expect(await size()).toBeGreaterThan(before);
  // A German keyboard types z with the key an American one has for y.
  await press({ key: "z", code: "KeyY", ctrlKey: true });
});

test("Tab stays inside a dialog, and closing gives focus back", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openStudio(page);
  await page.getByRole("button", { name: "Help", exact: true }).focus();
  await page.keyboard.press("Enter");
  await page.getByRole("menuitem", { name: /Keyboard shortcuts/ }).focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  const inside = () => dialog.evaluate((element) => element.contains(document.activeElement));
  for (const key of ["Tab", "Tab", "Shift+Tab", "Shift+Tab", "Shift+Tab"]) {
    await page.keyboard.press(key);
    expect(await inside()).toBe(true);
  }
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Help", exact: true })).toBeFocused();
});

const stored = (page: Page, name: string) =>
  page.evaluate(
    (store) =>
      new Promise<number>((resolve) => {
        const request = indexedDB.open("blossom");
        request.onsuccess = () => {
          const count = request.result.transaction(store).objectStore(store).count();
          count.onsuccess = () => {
            request.result.close();
            resolve(count.result);
          };
        };
      }),
    name,
  );

test("a sheet with only a painted mask is kept", async ({ page }) => {
  await openStudio(page);
  await page.evaluate(() => {
    window.studio.addMask(window.studio.store.get().activeLayerId);
  });
  await settle(page);
  await drawWithMouse(page, STROKE);
  await ask(page, "debug.flush", {});
  await page.evaluate(() => void window.studio.newDocument(600, 600));
  await expect.poll(() => width(page)).toBe(600);
  expect(await page.evaluate(() => window.studio.listPaintings())).toHaveLength(2);
});

test("opening and editing a painting again and again leaves no tiles behind", async ({ page }) => {
  await openStudio(page);
  await drawWithMouse(page, STROKE);
  await ask(page, "debug.flush", {});
  const first = await page.evaluate(() => window.studio.store.get().paintingId);
  await page.evaluate(() => window.studio.newDocument(600, 600));
  await expect.poll(() => width(page)).toBe(600);
  await drawWithMouse(page, SECOND);
  await ask(page, "debug.flush", {});
  const second = await page.evaluate(() => window.studio.store.get().paintingId);
  const before = await stored(page, "tiles");
  for (let round = 0; round < 3; round += 1) {
    for (const id of [first, second]) {
      await page.evaluate((wanted) => window.studio.openPainting(wanted), id);
      await drawWithMouse(page, STROKE);
      await ask(page, "debug.flush", {});
    }
  }
  // Both strokes go over the same tiles, or ones that were already there.
  expect(await stored(page, "tiles")).toBeLessThanOrEqual(before + 4);
});

test("edits left behind are gone from the recording too", async ({ page }) => {
  const breakStores = await breakableStorage(page);
  await openStudio(page);
  await drawWithMouse(page, STROKE);
  await ask(page, "debug.flush", {});
  const first = await page.evaluate(() => window.studio.store.get().paintingId);
  const painted = await hash(page);
  await breakStores(["documents"]);
  await drawWithMouse(page, SECOND);
  await ask(page, "history.flush", {});
  await page.evaluate(() => void window.studio.newDocument(600, 600));
  await page.getByRole("button", { name: "Leave anyway" }).click();
  await expect.poll(() => width(page)).toBe(600);
  await breakStores([]);
  await page.evaluate((id) => window.studio.openPainting(id), first);
  await expect.poll(() => width(page)).toBe(2048);
  expect(await hash(page)).toBe(painted);
  expect((await ask(page, "history.info", {}))?.strokes).toBe(1);
  expect((await ask(page, "debug.replay", {})).match).toBe(true);
});

test("with no room for a new painting, the next one still saves once there is", async ({
  page,
}) => {
  const breakStores = await breakableStorage(page);
  await openStudio(page);
  await breakStores(["paintings"]);
  await page.evaluate(() => window.studio.newDocument(600, 600));
  await expect.poll(() => width(page)).toBe(600);
  await expect(page.getByText("This browser is not keeping your painting")).toBeVisible();
  await drawWithMouse(page, SECOND);
  const painted = await hash(page);
  await breakStores([]);
  // It notices by itself, and nothing has to be done again.
  await expect.poll(() => page.evaluate(() => window.studio.store.get().storageFailed)).toBe(false);
  await reload(page);
  expect(await hash(page)).toBe(painted);
});

test("choosing not to record holds when a full disk gets room again", async ({ page }) => {
  const breakStores = await breakableStorage(page);
  await openStudio(page);
  await breakStores(["paintings"]);
  await page.evaluate(() => window.studio.newDocument(600, 600, [255, 255, 255], false));
  await expect.poll(() => width(page)).toBe(600);
  await drawWithMouse(page, SECOND);
  await breakStores([]);
  await expect.poll(() => page.evaluate(() => window.studio.store.get().storageFailed)).toBe(false);
  await drawWithMouse(page, STROKE);
  await ask(page, "debug.flush", {});
  expect((await ask(page, "history.info", {}))?.enabled).toBe(false);
  expect(await ask(page, "journal.get", {})).toEqual([]);
});

test("a recording stays exact when the save after resuming it fails", async ({ page }) => {
  const breakStores = await breakableStorage(page);
  await openStudio(page);
  await drawWithMouse(page, STROKE);
  await page.evaluate(() => window.studio.setHistoryPaused(true));
  await drawWithMouse(page, SECOND);
  await ask(page, "debug.flush", {});
  await breakStores(["documents"]);
  await page.evaluate(() => window.studio.setHistoryPaused(false));
  await ask(page, "history.flush", {});
  await reload(page);
  await drawWithMouse(page, STROKE);
  await ask(page, "debug.flush", {});
  expect((await ask(page, "history.info", {}))?.paused).toBe(false);
  expect((await ask(page, "debug.replay", {})).match).toBe(true);
});

test("paint copied and pasted after reopening is still this painting's own", async ({ page }) => {
  await openStudio(page);
  await drawWithMouse(page, STROKE);
  const first = await page.evaluate(() => window.studio.store.get().paintingId);
  await page.evaluate(() => {
    window.studio.selectAll();
    return window.studio.copy();
  });
  await page.evaluate(() => window.studio.newDocument(600, 600));
  await expect.poll(() => width(page)).toBe(600);
  await page.evaluate((id) => window.studio.openPainting(id), first);
  await expect.poll(() => width(page)).toBe(2048);
  await page.evaluate(() => window.studio.paste());
  const kinds = (await ask(page, "journal.get", {})).map(({ kind }) => kind);
  expect(kinds).toContain("paste");
  expect(kinds).not.toContain("paste.foreign");
});

test("without storage, a trace still holds only its own painting's images", async ({ page }) => {
  await inWorker(
    page,
    `IDBObjectStore.prototype.put = () => { throw new DOMException("Full", "QuotaExceededError"); }`,
  );
  await openStudio(page);
  const png = await solidPng(page, GREEN_CSS);
  await page.route(IMAGES_URL, (route) =>
    route.fulfill({ json: { data: [{ b64_json: png }], usage: { cost: 0.04 } } }),
  );
  await drawWithMouse(page, STROKE);
  await page.getByRole("button", { name: "Suggest" }).click();
  await page.getByRole("button", { name: "Accept" }).click({ timeout: 20_000 });
  await page.evaluate(() => void window.studio.newDocument(600, 600));
  await page.getByRole("button", { name: "Leave anyway" }).click();
  await expect.poll(() => width(page)).toBe(600);
  const download = page.waitForEvent("download");
  await page.evaluate(() => window.studio.exportTrace());
  const files = unzipSync(readFileSync(await (await download).path()));
  expect(Object.keys(files)).toEqual(["trace.json"]);
});

test("Escape closes an adjustment opened from the keyboard", async ({ page }) => {
  await openStudio(page);
  await drawWithMouse(page, STROKE);
  for (const kind of [
    "adjustLevels",
    "adjustHsl",
    "adjustBlur",
    "canvasSize",
    "canvasScale",
  ] as const) {
    await page.evaluate((dialog) => window.studio.openDialog(dialog), kind);
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
  }
});
