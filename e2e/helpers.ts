import { expect, type CDPSession, type Page } from "@playwright/test";

import type { Studio } from "../src/app/studio";
import type { RequestName, Requests } from "../src/worker/protocol";

declare global {
  interface Window {
    studio: Studio;
  }
}

export const IMAGES_URL = "https://openrouter.ai/api/v1/images";
export const MODELS_URL = "https://openrouter.ai/api/v1/images/models";
export const FAKE_KEY = "sk-or-test-key";
export const MODEL_ID = "openai/gpt-image-2.5-sunburst";

export interface Point {
  readonly x: number;
  readonly y: number;
}

export type TouchStep = readonly ["touchStart" | "touchMove" | "touchEnd", readonly Point[]];

/**
 * Plays one touch gesture, all at once. The app times gestures (a tap, a long press, a second
 * finger), and waiting on a round trip after each step can outlast those on a slow machine.
 */
export async function gesture(cdp: CDPSession, steps: readonly TouchStep[]): Promise<void> {
  await Promise.all(
    steps.map(([type, points]) =>
      cdp.send("Input.dispatchTouchEvent", {
        type,
        touchPoints: points.map((point, id) => ({ ...point, id })),
      }),
    ),
  );
}

/** Fails the test on any page error or security policy violation, wherever it happens. */
export function watchForErrors(page: Page): string[] {
  const problems: string[] = [];
  page.on("pageerror", (error) => problems.push(`pageerror: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error" && !message.text().includes("AssistError")) {
      problems.push(`console: ${message.text()}`);
    }
  });
  return problems;
}

export async function openStudio(
  page: Page,
  options: { key?: boolean; welcomed?: boolean } = {},
): Promise<void> {
  await page.route(MODELS_URL, (route) =>
    route.fulfill({
      json: {
        data: [
          {
            id: MODEL_ID,
            name: "Sunburst",
            architecture: { input_modalities: ["text", "image"], output_modalities: ["image"] },
            supported_parameters: {
              aspect_ratio: { values: ["1:1"] },
              resolution: { values: ["1K"] },
              output_format: { values: ["png"] },
            },
          },
        ],
      },
    }),
  );
  if (options.key !== false) {
    await page.addInitScript((key) => {
      localStorage.setItem("blossom.openrouter-key", key);
      if (localStorage.getItem("blossom.assist") === null) {
        localStorage.setItem("blossom.assist", "1");
      }
    }, FAKE_KEY);
  }
  if (options.welcomed !== false) {
    await page.addInitScript(() => localStorage.setItem("blossom.welcomed", "1"));
  }
  await page.goto("/");
  if (options.key !== false)
    await expect(page.getByRole("button", { name: "Suggest" })).toBeVisible();
  await page.waitForFunction(
    () => (window.studio as Studio | undefined)?.store.get().layers.length,
  );
  await page.waitForFunction(() => window.studio.view.zoom !== 1);
}

export function ask<Name extends RequestName>(
  page: Page,
  name: Name,
  input: Requests[Name]["input"],
): Promise<Requests[Name]["output"]> {
  return page.evaluate(
    ([requestName, requestInput]) =>
      window.studio.client.request(requestName as RequestName, requestInput as never),
    [name, input] as const,
  ) as Promise<Requests[Name]["output"]>;
}

export function pixel(page: Page, x: number, y: number): Promise<readonly number[]> {
  return ask(page, "debug.pixel", { x, y });
}

export function hash(page: Page): Promise<string> {
  return ask(page, "debug.hash", {});
}

/** What the GPU actually shows at a document point, under the current view. */
export async function shown(page: Page, point: Point): Promise<readonly number[]> {
  const screen = await toScreen(page, point);
  return ask(page, "debug.screen", screen);
}

export function toScreen(page: Page, point: Point): Promise<Point> {
  return page.evaluate(({ x, y }) => {
    const { x: viewX, y: viewY, zoom, rotation, mirrored } = window.studio.view;
    const cos = Math.cos(rotation) * zoom;
    const sin = Math.sin(rotation) * zoom;
    const across = mirrored === true ? -x : x;
    return { x: viewX + across * cos - y * sin, y: viewY + across * sin + y * cos };
  }, point);
}

/** Where a document point is in the page, since the canvas may not start at the corner. */
export async function toPage(page: Page, point: Point): Promise<Point> {
  const screen = await toScreen(page, point);
  const box = await page.locator("canvas.surface").boundingBox();
  return { x: screen.x + (box?.x ?? 0), y: screen.y + (box?.y ?? 0) };
}

export async function drawWithMouse(page: Page, points: readonly Point[]): Promise<void> {
  const [first, ...rest] = points;
  if (first === undefined) return;
  const start = await toPage(page, first);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  for (const point of rest) {
    const screen = await toPage(page, point);
    await page.mouse.move(screen.x, screen.y, { steps: 2 });
  }
  await page.mouse.up();
  await settle(page);
}

/** Waits for every message sent so far to reach the worker. */
export async function settle(page: Page): Promise<void> {
  await ask(page, "debug.timing", {});
}

export async function solidPng(
  page: Page,
  color: string,
  width = 1024,
  height = width,
): Promise<string> {
  return page.evaluate(
    async ([fill, w, h]) => {
      const canvas = new OffscreenCanvas(w as number, h as number);
      const context = canvas.getContext("2d") as OffscreenCanvasRenderingContext2D;
      context.fillStyle = fill as string;
      context.fillRect(0, 0, w as number, h as number);
      const blob = await canvas.convertToBlob({ type: "image/png" });
      const bytes = new Uint8Array(await blob.arrayBuffer());
      return btoa(String.fromCharCode(...bytes));
    },
    [color, width, height] as const,
  );
}

/** The spec's example: a rough leaf with two veins. */
export async function paintLeaf(page: Page): Promise<void> {
  await page.evaluate(() => {
    window.studio.setColor("#2f7d32");
    window.studio.setSize(14);
  });
  await drawWithMouse(page, [
    { x: 760, y: 1240 },
    { x: 840, y: 960 },
    { x: 1080, y: 800 },
    { x: 1300, y: 780 },
    { x: 1260, y: 1020 },
    { x: 1040, y: 1200 },
    { x: 760, y: 1240 },
  ]);
  await drawWithMouse(page, [
    { x: 760, y: 1240 },
    { x: 1020, y: 1020 },
    { x: 1240, y: 830 },
  ]);
  await page.evaluate(() => window.studio.setSize(6));
  await drawWithMouse(page, [
    { x: 960, y: 1070 },
    { x: 930, y: 930 },
  ]);
  await drawWithMouse(page, [
    { x: 1040, y: 1000 },
    { x: 1150, y: 1040 },
  ]);
}

export const STROKE = [
  { x: 800, y: 1000 },
  { x: 1000, y: 1020 },
  { x: 1200, y: 1000 },
] as const;
/** Inside the edit area planned for STROKE, and clear of the feathered edge. */
export const INSIDE_EDIT = { x: 1000, y: 960 };
export const OUTSIDE_EDIT = { x: 200, y: 200 };
export const GREEN = [0, 180, 40, 255] as const;
export const GREEN_CSS = "rgb(0, 180, 40)";
