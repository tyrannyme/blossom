import { readFileSync } from "node:fs";

import { expect, test } from "@playwright/test";

import { ask, hash, IMAGES_URL, paintLeaf, settle } from "./helpers";

const KEY_FILE = process.env.OPENROUTER_KEY_FILE;
const MODEL = process.env.OPENROUTER_MODEL;

/**
 * Spends real money, so it runs only when given a key: one request, through the production build,
 * from a real browser to OpenRouter. It paints the spec's example, a rough leaf with two veins.
 */
test("a real model answers a real browser request", async ({ page }) => {
  test.skip(KEY_FILE === undefined, "Set OPENROUTER_KEY_FILE to spend a real request.");
  test.setTimeout(240_000);

  const key = readFileSync(KEY_FILE as string, "utf8").trim();
  await page.addInitScript(
    ([secret, model]) => {
      localStorage.setItem("blossom.openrouter-key", secret as string);
      if (typeof model === "string") localStorage.setItem("blossom.model", model);
    },
    [key, MODEL] as const,
  );
  let requests = 0;
  page.on("request", (request) => {
    if (request.url() === IMAGES_URL && request.method() === "POST") requests += 1;
  });

  await page.goto("/");
  await expect(page.getByRole("button", { name: "Suggest" })).toBeVisible();
  await page.waitForFunction(() => window.studio.store.get().layers.length > 0);
  await page.waitForFunction(() => window.studio.view.zoom !== 1);

  await paintLeaf(page);
  const painted = await hash(page);
  await page.screenshot({ path: "test-results/real-before.png" });

  const started = Date.now();
  await page.getByRole("button", { name: "Suggest" }).click();
  const accept = page.getByRole("button", { name: "Accept" });
  const failed = page.getByRole("button", { name: "Try again" });
  await expect(accept.or(failed)).toBeVisible({ timeout: 200_000 });
  const status = await page.getByRole("status").textContent();
  console.log(`status after ${Date.now() - started} ms: ${status}`);
  await page.screenshot({ path: "test-results/real-preview.png" });
  expect(requests).toBe(1);
  await expect(failed).toBeHidden();

  const preview = await hash(page);
  expect(preview).not.toBe(painted);
  await accept.click();
  await settle(page);
  expect(await hash(page)).toBe(preview);
  await page.screenshot({ path: "test-results/real-accepted.png" });

  await page.keyboard.press("Control+z");
  await settle(page);
  expect(await hash(page)).toBe(painted);
  expect(await ask(page, "debug.pixel", { x: 200, y: 200 })).toEqual([255, 255, 255, 255]);
});
