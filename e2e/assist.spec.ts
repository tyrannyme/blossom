import { expect, test, type Page, type Route } from "@playwright/test";

import {
  drawWithMouse,
  FAKE_KEY,
  GREEN,
  GREEN_CSS,
  hash,
  IMAGES_URL,
  INSIDE_EDIT,
  MODEL_ID,
  openStudio,
  OUTSIDE_EDIT,
  pixel,
  settle,
  shown,
  solidPng,
  STROKE,
  watchForErrors,
} from "./helpers";

function answer(route: Route, encoded: string): Promise<void> {
  return route.fulfill({ json: { data: [{ b64_json: encoded }], usage: { cost: 0.04 } } });
}

async function answerWith(page: Page, color: string): Promise<string[]> {
  const encoded = await solidPng(page, color);
  const bodies: string[] = [];
  await page.route(IMAGES_URL, (route) => {
    bodies.push(route.request().postData() ?? "");
    return answer(route, encoded);
  });
  return bodies;
}

const suggest = (page: Page) => page.getByRole("button", { name: "Suggest" }).click();
/** Placing a result is real work on the CPU, which a full run on a software renderer has little of. */
const ready = (page: Page) =>
  expect(page.getByRole("button", { name: "Accept" })).toBeVisible({ timeout: 20_000 });

test("a suggestion goes from request to preview to accepted, and undoes in one step", async ({
  page,
}) => {
  const problems = watchForErrors(page);
  await openStudio(page);
  const bodies = await answerWith(page, GREEN_CSS);
  await drawWithMouse(page, STROKE);
  const painted = await hash(page);
  const outside = await pixel(page, OUTSIDE_EDIT.x, OUTSIDE_EDIT.y);

  await suggest(page);
  await ready(page);
  expect(await pixel(page, INSIDE_EDIT.x, INSIDE_EDIT.y)).toEqual([...GREEN]);
  expect(await shown(page, INSIDE_EDIT)).toEqual([...GREEN]);
  expect(await pixel(page, OUTSIDE_EDIT.x, OUTSIDE_EDIT.y)).toEqual(outside);
  await expect(page.getByRole("status")).toContainText("$0.040");

  const preview = await hash(page);
  await page.getByRole("button", { name: "Accept" }).click();
  await settle(page);
  expect(await hash(page)).toBe(preview);
  expect(await pixel(page, OUTSIDE_EDIT.x, OUTSIDE_EDIT.y)).toEqual(outside);

  await page.keyboard.press("Control+z");
  await settle(page);
  expect(await hash(page)).toBe(painted);
  await page.keyboard.press("Control+Shift+z");
  await settle(page);
  expect(await hash(page)).toBe(preview);

  const body = JSON.parse(bodies[0] as string);
  expect(body.model).toBe(MODEL_ID);
  expect(body.aspect_ratio).toBe("1:1");
  expect(body.input_references[0].image_url.url).toMatch(/^data:image\/png;base64,/);
  expect(problems).toEqual([]);
});

test("the crop sent to the model is clean artwork at the model's size", async ({ page }) => {
  await openStudio(page);
  const bodies = await answerWith(page, GREEN_CSS);
  await drawWithMouse(page, STROKE);
  await suggest(page);
  await ready(page);
  await page.getByRole("button", { name: "Another" }).click();
  await ready(page);

  const url = JSON.parse(bodies[1] as string).input_references[0].image_url.url as string;
  const sent = await page.evaluate(async (dataUrl) => {
    const base64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
    const bytes = Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes]));
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext("2d") as OffscreenCanvasRenderingContext2D;
    context.drawImage(bitmap, 0, 0);
    const { data } = context.getImageData(0, 0, bitmap.width, bitmap.height);
    let green = 0;
    let dark = 0;
    let transparent = 0;
    for (let index = 0; index < data.length; index += 4) {
      if ((data[index + 3] as number) !== 255) transparent += 1;
      if ((data[index + 1] as number) > 150 && (data[index] as number) < 50) green += 1;
      if ((data[index] as number) < 60 && (data[index + 1] as number) < 60) dark += 1;
    }
    return { width: bitmap.width, height: bitmap.height, green, dark, transparent };
  }, url);
  expect(sent.width).toBe(1024);
  expect(sent.height).toBe(1024);
  expect(sent.transparent).toBe(0);
  expect(sent.dark).toBeGreaterThan(0);
  // The first suggestion was on screen, and the model must not receive it as artwork.
  expect(sent.green).toBe(0);
});

test("Tab accepts and Escape dismisses while the canvas has focus", async ({ page }) => {
  await openStudio(page);
  await answerWith(page, GREEN_CSS);
  await drawWithMouse(page, STROKE);
  const painted = await hash(page);

  await page.keyboard.press("Control+g");
  await ready(page);
  await page.keyboard.press("Escape");
  await settle(page);
  expect(await hash(page)).toBe(painted);

  await page.keyboard.press("Control+g");
  await ready(page);
  await page.keyboard.press("Tab");
  await settle(page);
  expect(await pixel(page, INSIDE_EDIT.x, INSIDE_EDIT.y)).toEqual([...GREEN]);
  expect(await page.evaluate(() => window.studio.store.get().layers.length)).toBe(3);
});

test("Tab keeps its normal meaning outside the canvas", async ({ page }) => {
  await openStudio(page);
  await answerWith(page, GREEN_CSS);
  await drawWithMouse(page, STROKE);
  await suggest(page);
  await ready(page);
  await page.getByRole("button", { name: "Dismiss" }).focus();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Accept" })).toBeVisible();
  expect(await page.evaluate(() => window.studio.store.get().layers.length)).toBe(1);
});

test("preview strength is the opacity that gets committed", async ({ page }) => {
  await openStudio(page);
  await answerWith(page, GREEN_CSS);
  await drawWithMouse(page, STROKE);
  await suggest(page);
  await ready(page);
  await page.getByLabel("Strength").fill("0.5");
  await settle(page);
  const preview = await hash(page);
  const previewed = await pixel(page, INSIDE_EDIT.x, INSIDE_EDIT.y);
  expect(previewed[1]).toBeGreaterThan(200);
  expect(previewed[1]).toBeLessThan(225);
  await page.getByRole("button", { name: "Accept" }).click();
  await settle(page);
  expect(await hash(page)).toBe(preview);
});

test("painting keeps working while a request runs, and the result waits for the pen", async ({
  page,
}) => {
  await openStudio(page);
  const encoded = await solidPng(page, GREEN_CSS);
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(IMAGES_URL, async (route) => {
    await held;
    await answer(route, encoded);
  });
  await drawWithMouse(page, STROKE);
  await suggest(page);
  await expect(page.getByRole("button", { name: "Cancel" })).toBeVisible();

  const beforeStroke = await hash(page);
  await drawWithMouse(page, [
    { x: 300, y: 1700 },
    { x: 600, y: 1700 },
  ]);
  expect(await hash(page)).not.toBe(beforeStroke);
  expect((await pixel(page, 450, 1700))[0]).toBeLessThan(60);

  // The result arrives mid-stroke. It must not appear under the pen, or end the stroke.
  const { x, y } = await page.evaluate(() => {
    const { x: viewX, y: viewY, zoom } = window.studio.view;
    return { x: viewX + 300 * zoom, y: viewY + 300 * zoom };
  });
  await page.mouse.move(x, y);
  await page.mouse.down();
  release();
  await page.waitForTimeout(250);
  await expect(page.getByRole("button", { name: "Accept" })).toBeHidden();
  expect(await pixel(page, INSIDE_EDIT.x, INSIDE_EDIT.y)).toEqual([255, 255, 255, 255]);
  await page.mouse.move(x + 60, y);
  await page.mouse.up();
  await ready(page);
  expect(await pixel(page, INSIDE_EDIT.x, INSIDE_EDIT.y)).toEqual([...GREEN]);
});

test("a result stays anchored when the view changes during generation", async ({ page }) => {
  await openStudio(page);
  const encoded = await solidPng(page, GREEN_CSS);
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(IMAGES_URL, async (route) => {
    await held;
    await answer(route, encoded);
  });
  await drawWithMouse(page, STROKE);
  await suggest(page);
  await expect(page.getByRole("button", { name: "Cancel" })).toBeVisible();
  await page.evaluate(() => window.studio.setView({ x: 700, y: -400, zoom: 0.7, rotation: 0.9 }));
  await page.setViewportSize({ width: 1000, height: 700 });
  release();
  await ready(page);
  expect(await pixel(page, INSIDE_EDIT.x, INSIDE_EDIT.y)).toEqual([...GREEN]);
  expect(await pixel(page, OUTSIDE_EDIT.x, OUTSIDE_EDIT.y)).toEqual([255, 255, 255, 255]);
  expect((await shown(page, INSIDE_EDIT))[1]).toBeGreaterThan(170);
});

test("generating near a canvas corner stays on the canvas and leaves no border", async ({
  page,
}) => {
  await openStudio(page);
  await answerWith(page, GREEN_CSS);
  await drawWithMouse(page, [
    { x: 10, y: 90 },
    { x: 60, y: 100 },
  ]);
  await suggest(page);
  await ready(page);
  expect(await pixel(page, 0, 0)).toEqual([...GREEN]);
  expect(await pixel(page, 40, 40)).toEqual([...GREEN]);
  expect(await pixel(page, 1500, 1500)).toEqual([255, 255, 255, 255]);
});

test("an older response cannot replace a newer one", async ({ page }) => {
  await openStudio(page);
  const red = await solidPng(page, "rgb(220, 20, 20)");
  const green = await solidPng(page, GREEN_CSS);
  const routes: Route[] = [];
  await page.route(IMAGES_URL, (route) => {
    routes.push(route);
  });
  await drawWithMouse(page, STROKE);
  await suggest(page);
  await expect.poll(() => routes.length).toBe(1);
  await page.keyboard.press("Escape");
  await suggest(page);
  await expect.poll(() => routes.length).toBe(2);

  await answer(routes[1] as Route, green);
  await ready(page);
  await (routes[0] as Route).abort().catch(() => {});
  await answer(routes[0] as Route, red).catch(() => {});
  await page.waitForTimeout(200);
  expect(await pixel(page, INSIDE_EDIT.x, INSIDE_EDIT.y)).toEqual([...GREEN]);
});

test("a late response after dismissal stays off the canvas", async ({ page }) => {
  await openStudio(page);
  const green = await solidPng(page, GREEN_CSS);
  const routes: Route[] = [];
  await page.route(IMAGES_URL, (route) => {
    routes.push(route);
  });
  await drawWithMouse(page, STROKE);
  const painted = await hash(page);
  await suggest(page);
  await expect.poll(() => routes.length).toBe(1);
  await page.getByRole("button", { name: "Cancel" }).click();
  await answer(routes[0] as Route, green).catch(() => {});
  await page.waitForTimeout(200);
  expect(await hash(page)).toBe(painted);
  await expect(page.getByRole("button", { name: "Suggest" })).toBeVisible();
});

for (const [name, status, message] of [
  ["a provider error", 500, "The model failed"],
  ["a rejected key", 401, "rejected your key"],
  ["empty credits", 402, "out of credits"],
] as const) {
  test(`${name} leaves painting and saving available`, async ({ page }) => {
    await openStudio(page);
    let calls = 0;
    await page.route(IMAGES_URL, (route) => {
      calls += 1;
      return route.fulfill({ status, json: { error: { message: "provider secret detail" } } });
    });
    await drawWithMouse(page, STROKE);
    await suggest(page);
    await expect(page.getByRole("status")).toContainText(message);
    await expect(page.getByRole("status")).not.toContainText("secret");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(calls).toBe(1);

    await drawWithMouse(page, [
      { x: 300, y: 1700 },
      { x: 600, y: 1700 },
    ]);
    expect((await pixel(page, 450, 1700))[0]).toBeLessThan(60);
    const download = page.waitForEvent("download");
    await page.getByRole("button", { name: "File" }).click();
    await page.getByRole("button", { name: "Export", exact: true }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Export", exact: true }).click();
    await download;
    await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
    expect(calls).toBe(1);
  });
}

test("a network failure and a malformed reply are survivable", async ({ page }) => {
  await openStudio(page);
  let attempt = 0;
  await page.route(IMAGES_URL, (route) => {
    attempt += 1;
    if (attempt === 1) return route.abort("connectionfailed");
    return route.fulfill({ body: "<html>not json</html>", contentType: "text/html" });
  });
  await drawWithMouse(page, STROKE);
  await suggest(page);
  await expect(page.getByRole("status")).toContainText("Could not reach OpenRouter");
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByRole("status")).toContainText("unreadable");
});

test("a differently framed result is rejected, not stretched", async ({ page }) => {
  await openStudio(page);
  const wide = await solidPng(page, GREEN_CSS, 1536, 1024);
  await page.route(IMAGES_URL, (route) => answer(route, wide));
  await drawWithMouse(page, STROKE);
  const painted = await hash(page);
  await suggest(page);
  await expect(page.getByRole("status")).toContainText("Something went wrong");
  expect(await hash(page)).toBe(painted);
});

test("without a key, it asks for one and spends nothing", async ({ page }) => {
  await openStudio(page, { key: false });
  let calls = 0;
  await page.route(IMAGES_URL, (route) => {
    calls += 1;
    return route.abort();
  });
  await page.getByRole("button", { name: "Assist", exact: true }).click();
  await expect(page.getByRole("region", { name: "Assist settings" })).toBeVisible();
  expect(calls).toBe(0);

  await page.getByLabel("OpenRouter key").fill("sk-or-pasted");
  await page.locator(".key-form button").click();
  await expect(page.getByText("OpenRouter connected")).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem("blossom.openrouter-key"))).toBe(
    "sk-or-pasted",
  );

  await page.getByRole("button", { name: "Forget key" }).click();
  await expect(page.getByLabel("OpenRouter key")).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem("blossom.openrouter-key"))).toBeNull();
});

test("the key goes only to OpenRouter's image endpoint and never into the page", async ({
  page,
}) => {
  const requests: string[] = [];
  page.on("request", (request) => {
    const authorization = request.headers().authorization;
    if (authorization !== undefined) requests.push(`${request.url()} ${authorization}`);
  });
  await openStudio(page);
  await answerWith(page, GREEN_CSS);
  await drawWithMouse(page, STROKE);
  await suggest(page);
  await ready(page);
  expect(requests).toEqual([`${IMAGES_URL} Bearer ${FAKE_KEY}`]);
  expect(await page.content()).not.toContain(FAKE_KEY);
});

test("the security policy blocks other hosts and inline code", async ({ page }) => {
  await openStudio(page);
  const blocked = await page.evaluate(async () => {
    let network = false;
    try {
      await fetch("https://example.com/");
    } catch {
      network = true;
    }
    const script = document.createElement("script");
    script.textContent = "window.inlineRan = true";
    document.body.append(script);
    return { network, inline: (window as unknown as { inlineRan?: boolean }).inlineRan !== true };
  });
  expect(blocked).toEqual({ network: true, inline: true });
});

test.describe("automatic suggestions", () => {
  async function turnOn(page: Page) {
    await page.getByRole("button", { name: "Assist", exact: true }).click();
    await page.getByLabel("Suggest when I pause").check();
    await page.keyboard.press("Escape");
  }

  test("are off by default, and a pause costs nothing", async ({ page }) => {
    let requests = 0;
    await openStudio(page);
    await page.route(IMAGES_URL, (route) => {
      requests += 1;
      return route.abort();
    });
    await drawWithMouse(page, STROKE);
    await page.waitForTimeout(1200);
    expect(requests).toBe(0);
  });

  test("appear after a pause, and accept like any other suggestion", async ({ page }) => {
    const problems = watchForErrors(page);
    let requests = 0;
    await openStudio(page);
    const png = await solidPng(page, GREEN_CSS);
    await page.route(IMAGES_URL, (route) => {
      requests += 1;
      return route.fulfill({ json: { data: [{ b64_json: png }] } });
    });
    await turnOn(page);
    const painted = await drawThenHash(page);

    await expect(page.getByRole("button", { name: "Accept" })).toBeVisible();
    expect(requests).toBe(1);
    expect(await pixel(page, INSIDE_EDIT.x, INSIDE_EDIT.y)).toEqual([...GREEN]);

    await page.getByRole("button", { name: "Accept" }).click();
    await page.keyboard.press("Control+z");
    await settle(page);
    expect(await hash(page)).toBe(painted);
    expect(problems).toEqual([]);
  });

  test("hiding Assist turns them off, so nothing is sent unseen", async ({ page }) => {
    let requests = 0;
    await openStudio(page);
    await page.route(IMAGES_URL, (route) => {
      requests += 1;
      return route.abort();
    });
    await turnOn(page);
    await page.evaluate(() => window.studio.setAssistVisible(false));
    await drawWithMouse(page, STROKE);
    await page.waitForTimeout(2500);
    expect(requests).toBe(0);
    expect(await page.evaluate(() => window.studio.store.get().assist.automatic)).toBe(false);
  });

  test("a failure turns them off instead of spending again", async ({ page }) => {
    let requests = 0;
    await openStudio(page);
    await page.route(IMAGES_URL, (route) => {
      requests += 1;
      return route.fulfill({ status: 402, json: { error: { message: "No credits" } } });
    });
    await turnOn(page);
    await drawWithMouse(page, STROKE);
    await expect(page.getByRole("status")).toBeVisible();
    await drawWithMouse(page, STROKE);
    await page.waitForTimeout(1000);
    expect(requests).toBe(1);
    expect(await page.evaluate(() => window.studio.store.get().assist.automatic)).toBe(false);
  });
});

async function drawThenHash(page: Page): Promise<string> {
  await page.mouse.move(0, 0);
  await drawWithMouse(page, STROKE);
  return hash(page);
}

test("a suggestion right after an import covers the imported image", async ({ page }) => {
  await openStudio(page);
  const png = await solidPng(page, "rgb(200, 60, 60)", 600, 700);
  await page.getByRole("button", { name: "File", exact: true }).click();
  await page.getByLabel("Import image file").setInputFiles({
    name: "picture.png",
    mimeType: "image/png",
    buffer: Buffer.from(png, "base64"),
  });
  await page.waitForFunction(() => window.studio.store.get().layers.length === 2);
  const answer = await solidPng(page, GREEN_CSS);
  await page.route(IMAGES_URL, (route) =>
    route.fulfill({ json: { data: [{ b64_json: answer }] } }),
  );
  await page.getByRole("button", { name: "Suggest" }).click();
  await expect(page.getByRole("button", { name: "Accept" })).toBeVisible();
  const edit = await page.evaluate(() => window.studio.store.get().assist.edit);
  // The document is 2048 square, and the image sits in the middle of it.
  expect(edit?.x).toBeLessThanOrEqual(724);
  expect(edit?.y).toBeLessThanOrEqual(674);
  expect((edit?.x ?? 0) + (edit?.width ?? 0)).toBeGreaterThanOrEqual(1324);
  expect((edit?.y ?? 0) + (edit?.height ?? 0)).toBeGreaterThanOrEqual(1374);
});

/**
 * Answers the way real models do: the whole picture comes back slightly softened, plus one new mark.
 * The answer is built from the image that was actually sent, by drawing it in the page.
 */
async function answerWithRedrawAndMark(page: Page): Promise<void> {
  await page.route(IMAGES_URL, async (route) => {
    const body = JSON.parse(route.request().postData() ?? "{}");
    const encoded = await page.evaluate(async (url: string) => {
      const image = new Image();
      image.src = url;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = image.width;
      canvas.height = image.height;
      const context = canvas.getContext("2d") as CanvasRenderingContext2D;
      context.filter = "blur(1.5px)";
      context.drawImage(image, 0, 0);
      context.filter = "none";
      context.fillStyle = "rgb(0, 200, 0)";
      context.fillRect(image.width / 2 - 40, image.height / 2 - 150, 80, 80);
      return canvas.toDataURL("image/png").split(",")[1] as string;
    }, body.input_references[0].image_url.url);
    return answer(route, encoded);
  });
}

/** Runs across the edges of STROKE, where a softened redraw shows first. */
async function strokeEdges(page: Page): Promise<(readonly number[])[]> {
  const found: (readonly number[])[] = [];
  for (const x of [850, 1000, 1150]) {
    for (let y = 975; y < 1050; y += 1) found.push(await pixel(page, x, y));
  }
  return found;
}

test("Continue keeps only the new mark, while Refine keeps the whole repaint", async ({ page }) => {
  await openStudio(page);
  await answerWithRedrawAndMark(page);
  await page.evaluate(() => window.studio.setSize(40));
  await drawWithMouse(page, STROKE);
  const painted = await strokeEdges(page);

  await suggest(page);
  await ready(page);
  expect(await strokeEdges(page)).toEqual(painted);
  let green = 0;
  for (let y = 800; y < 975; y += 5) {
    const [red, greenness] = await pixel(page, 1000, y);
    if ((greenness as number) > 150 && (red as number) < 80) green += 1;
  }
  expect(green).toBeGreaterThan(3);
  await page.getByRole("button", { name: "Dismiss" }).click();
  await settle(page);

  await page.evaluate(() => window.studio.setAssistMode("refine"));
  await suggest(page);
  await ready(page);
  expect(await strokeEdges(page)).not.toEqual(painted);
});

test("a suggestion can be hidden to compare, and brought back", async ({ page }) => {
  await openStudio(page);
  await answerWith(page, GREEN_CSS);
  await drawWithMouse(page, STROKE);
  const painted = await hash(page);
  await suggest(page);
  await ready(page);
  const preview = await hash(page);

  await page.getByRole("button", { name: "Hide", exact: true }).click();
  await settle(page);
  expect(await hash(page)).toBe(painted);
  expect(await shown(page, INSIDE_EDIT)).not.toEqual([...GREEN]);
  await expect(page.getByRole("status")).toContainText("Suggestion safe");
  // Accept stays where it was, so nothing changes under the pointer.
  await expect(page.getByRole("button", { name: "Accept" })).toBeVisible();

  await page.getByRole("button", { name: "Show" }).click();
  await settle(page);
  expect(await hash(page)).toBe(preview);
  await ready(page);
});

test("painting moves a suggestion out of the way, and it can still be accepted", async ({
  page,
}) => {
  await openStudio(page);
  const bodies = await answerWith(page, GREEN_CSS);
  await drawWithMouse(page, STROKE);
  await suggest(page);
  await ready(page);
  const shownPixel = await pixel(page, INSIDE_EDIT.x, INSIDE_EDIT.y);

  await drawWithMouse(page, [
    { x: 300, y: 300 },
    { x: 500, y: 300 },
  ]);
  await settle(page);
  expect(await pixel(page, INSIDE_EDIT.x, INSIDE_EDIT.y)).not.toEqual(shownPixel);
  await page.getByRole("button", { name: "Show" }).click();
  await page.getByRole("button", { name: "Accept" }).click();
  await settle(page);
  expect(await pixel(page, INSIDE_EDIT.x, INSIDE_EDIT.y)).toEqual(shownPixel);
  expect(bodies).toHaveLength(1);
});

test("Enter in the prompt asks for a suggestion with it, and the panel makes way", async ({
  page,
}) => {
  await openStudio(page);
  const bodies = await answerWith(page, GREEN_CSS);
  await drawWithMouse(page, STROKE);
  await page.getByLabel("Prompt").fill("Give her a cute bow");
  await page.getByLabel("Prompt").press("Enter");
  await ready(page);
  expect(JSON.parse(bodies[0] as string).prompt).toContain("Give her a cute bow");
});

test("the recommended models come first, before the list has loaded and after", async ({
  page,
}) => {
  await openStudio(page);
  await page.getByRole("button", { name: "Assist", exact: true }).click();
  await page.getByRole("combobox", { name: "Model" }).click();
  const list = page.getByRole("listbox", { name: "Model" });
  await expect(list.locator(".popup-heading").first()).toHaveText("Recommended");
  await expect(list.getByRole("option").first()).toContainText("$");
  await expect(list.getByRole("option", { selected: true })).toHaveCount(1);
});

test("a prompt reaches well beyond the last stroke, and only its changes land", async ({
  page,
}) => {
  await openStudio(page);
  await answerWithRedrawAndMark(page);
  await drawWithMouse(page, STROKE);
  await page.evaluate(() => window.studio.setInstruction("Add a sun above"));
  await suggest(page);
  await ready(page);
  const edit = await page.evaluate(() => window.studio.store.get().assist.edit);
  expect(edit).toEqual({ x: 0, y: 0, width: 2048, height: 2048 });
});
