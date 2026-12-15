import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

import { expect, test, type Page } from "@playwright/test";

import { drawWithMouse, IMAGES_URL, MODELS_URL, paintLeaf, solidPng } from "./helpers";

/**
 * Compares models on the question that matters: which one continues a painting without disturbing
 * it. It goes through the whole app, and every model and fixture is one real, billed request.
 *
 *   OPENROUTER_KEY_FILE=path COMPARE_BUDGET=5 COMPARE_MODELS=vendor/a,vendor/b pnpm test:compare
 *
 * Results land in compare-results/, including a contact sheet to judge by eye. A run stops before
 * the next request could pass the budget, measured by the account's own usage. Running it again
 * resumes without paying twice, and deleting that folder starts afresh. COMPARE_FAKE=1 tests this
 * harness with made-up answers instead, and spends nothing.
 */
const KEY_FILE = process.env.OPENROUTER_KEY_FILE;
const FAKE = process.env.COMPARE_FAKE === "1";
const MODELS = (process.env.COMPARE_MODELS ?? "")
  .split(",")
  .map((model) => model.trim())
  .filter((model) => model !== "");
const OUTPUT = "compare-results";
const RESULTS = `${OUTPUT}/results.jsonl`;
const USAGE_START = `${OUTPUT}/usage-start.json`;
const GRID = 96;
const BUDGET = Number(process.env.COMPARE_BUDGET);
/** Never start a request with less than this left, since its price is unknown until it answers. */
const MINIMUM_RESERVE = 0.5;

interface Result {
  readonly model: string;
  readonly fixture: string;
  readonly ok: boolean;
  readonly status: string;
  readonly requests: number;
  /** Share of the edit area that changed visibly. */
  readonly changed: number | null;
  /** Average change to what was already painted, out of 255. Low means marks were kept. */
  readonly marksDrift: number | null;
  /** Average leftover tint on paper the model did not paint on, out of 255. */
  readonly paperTint: number | null;
}

const FIXTURES: Readonly<Record<string, (page: Page) => Promise<void>>> = {
  leaf: paintLeaf,
  flowerpot: async (page) => {
    await page.getByRole("button", { name: "File", exact: true }).click();
    await page.getByLabel("Import image file").setInputFiles("e2e/fixtures/flowerpot.png");
    await page.waitForFunction(() => window.studio.store.get().layers.length === 2);
    await page.evaluate(() => window.studio.setInstruction("Tie a bow around the pot"));
  },
  "flowerpot-remove": async (page) => {
    await page.getByRole("button", { name: "File", exact: true }).click();
    await page.getByLabel("Import image file").setInputFiles("e2e/fixtures/flowerpot.png");
    await page.waitForFunction(() => window.studio.store.get().layers.length === 2);
    await page.evaluate(() => window.studio.setInstruction("Remove the label from the pot"));
  },
  landscape: async (page) => {
    await page.evaluate(() => {
      window.studio.selectTool("paint", "soft");
      window.studio.setColor("#7fb2d9");
      window.studio.setSize(260);
    });
    await drawWithMouse(page, [
      { x: 500, y: 760 },
      { x: 1500, y: 720 },
    ]);
    await page.evaluate(() => {
      window.studio.selectTool("paint", "ink");
      window.studio.setColor("#3b4a3f");
      window.studio.setSize(22);
    });
    await drawWithMouse(page, [
      { x: 460, y: 1120 },
      { x: 760, y: 900 },
      { x: 980, y: 1060 },
      { x: 1240, y: 860 },
      { x: 1560, y: 1100 },
    ]);
    await page.evaluate(() => {
      window.studio.selectTool("paint", "grain");
      window.studio.setColor("#6d8f3c");
      window.studio.setSize(140);
    });
    await drawWithMouse(page, [
      { x: 520, y: 1260 },
      { x: 1000, y: 1300 },
      { x: 1500, y: 1250 },
    ]);
  },
  cup: async (page) => {
    await page.evaluate(() => {
      window.studio.setColor("#40444c");
      window.studio.setSize(10);
    });
    const ellipse = [];
    for (let step = 0; step <= 24; step += 1) {
      const angle = (step / 24) * Math.PI * 2;
      ellipse.push({ x: 1000 + Math.cos(angle) * 220, y: 800 + Math.sin(angle) * 60 });
    }
    await drawWithMouse(page, ellipse);
    await drawWithMouse(page, [
      { x: 780, y: 800 },
      { x: 820, y: 1160 },
      { x: 1000, y: 1220 },
      { x: 1180, y: 1160 },
      { x: 1220, y: 800 },
    ]);
    await drawWithMouse(page, [
      { x: 1210, y: 880 },
      { x: 1340, y: 900 },
      { x: 1340, y: 1040 },
      { x: 1190, y: 1080 },
    ]);
  },
};

function sampleEdit(page: Page): Promise<number[][]> {
  return page.evaluate(async (grid) => {
    const { edit } = window.studio.store.get().assist;
    if (edit === null) throw new Error("There is no suggestion to measure.");
    const asks = [];
    for (let row = 0; row < grid; row += 1) {
      for (let column = 0; column < grid; column += 1) {
        asks.push(
          window.studio.client.request("debug.pixel", {
            x: Math.floor(edit.x + ((column + 0.5) / grid) * edit.width),
            y: Math.floor(edit.y + ((row + 0.5) / grid) * edit.height),
          }),
        );
      }
    }
    return (await Promise.all(asks)) as number[][];
  }, GRID);
}

function measure(before: number[][], after: number[][]) {
  const mean = (values: number[]) =>
    values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0) / values.length;
  const drift: number[] = [];
  const tint: number[] = [];
  let changed = 0;
  before.forEach((pixel, index) => {
    const result = after[index] as number[];
    const difference = Math.max(
      ...[0, 1, 2].map((channel) => Math.abs((pixel[channel] ?? 0) - (result[channel] ?? 0))),
    );
    if (difference > 16) changed += 1;
    const paper = [0, 1, 2].every((channel) => (pixel[channel] ?? 0) >= 254);
    if (!paper) drift.push(difference);
    else if (difference <= 24) tint.push(difference);
  });
  return { changed: changed / before.length, marksDrift: mean(drift), paperTint: mean(tint) };
}

function readResults(): Result[] {
  if (!existsSync(RESULTS)) return [];
  return readFileSync(RESULTS, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Result);
}

function reportedCost(result: Result): number {
  return Number(/\$([\d.]+)/.exec(result.status)?.[1] ?? 0);
}

async function accountUsage(key: string): Promise<number> {
  const response = await fetch("https://openrouter.ai/api/v1/key", {
    headers: { Authorization: `Bearer ${key}` },
  });
  if (!response.ok) throw new Error(`Could not read account usage: ${response.status}`);
  const { data } = (await response.json()) as { data: { usage: number } };
  return data.usage;
}

/** What is spent so far, and what the next request must leave room for. */
async function budgetCheck(key: string): Promise<{ spent: number; reserve: number }> {
  const usage = await accountUsage(key);
  if (!existsSync(USAGE_START)) writeFileSync(USAGE_START, JSON.stringify(usage));
  const start = JSON.parse(readFileSync(USAGE_START, "utf8")) as number;
  const costs = readResults().map(reportedCost);
  // Usage can lag behind a request, so the larger of the two figures counts.
  const spent = Math.max(
    usage - start,
    costs.reduce((sum, cost) => sum + cost, 0),
  );
  return { spent, reserve: Math.max(MINIMUM_RESERVE, Math.max(0, ...costs) * 1.5) };
}

function format(value: number | null, digits = 1): string {
  return value === null ? "–" : value.toFixed(digits);
}

function writeContactSheet(): void {
  const results = readResults();
  const rows = results.map(
    (result) => `<tr>
      <td>${result.model}<br>${result.fixture}</td>
      <td>${result.ok ? "ok" : "failed"}: ${result.status}</td>
      <td>${format(result.changed === null ? null : result.changed * 100)}%</td>
      <td>${format(result.marksDrift)}</td>
      <td>${format(result.paperTint)}</td>
      <td><img src="${name(result, "before")}"></td>
      <td><img src="${name(result, "after")}"></td>
    </tr>`,
  );
  writeFileSync(
    `${OUTPUT}/index.html`,
    `<!doctype html><meta charset="utf-8"><title>Model comparison</title>
<style>body{font:14px system-ui}img{width:420px}td{vertical-align:top;padding:6px}</style>
<table><tr><th>Model</th><th>Result</th><th>Changed</th><th>Marks drift</th><th>Paper tint</th>
<th>Before</th><th>After</th></tr>${rows.join("")}</table>`,
  );
}

function name(result: Pick<Result, "model" | "fixture">, stage: string): string {
  return `${result.model.replaceAll("/", "_")}-${result.fixture}-${stage}.png`;
}

test.describe("model comparison", () => {
  test.skip(MODELS.length === 0, "Set COMPARE_MODELS to compare models.");
  test.skip(!FAKE && KEY_FILE === undefined, "Set OPENROUTER_KEY_FILE, or COMPARE_FAKE=1.");
  test.skip(!FAKE && !(BUDGET > 0), "Set COMPARE_BUDGET to the most this run may spend.");

  test.beforeAll(() => {
    mkdirSync(OUTPUT, { recursive: true });
  });
  test.afterAll(writeContactSheet);

  // Every model sees the first painting before any sees the second, so a budget that runs out still
  // leaves a fair comparison.
  for (const [fixture, paint] of Object.entries(FIXTURES)) {
    for (const model of MODELS) {
      test(`${model} on ${fixture}`, async ({ page }) => {
        test.setTimeout(260_000);
        const key = FAKE ? "sk-or-fake" : readFileSync(KEY_FILE as string, "utf8").trim();
        const done = readResults().some(
          (result) => result.model === model && result.fixture === fixture,
        );
        test.skip(done, "Already measured.");
        if (!FAKE) {
          const { spent, reserve } = await budgetCheck(key);
          console.log(`spent so far: $${spent.toFixed(4)} of $${BUDGET}`);
          test.skip(spent + reserve > BUDGET, "The next request could pass the budget.");
        }
        await page.addInitScript(
          ([secret, chosen]) => {
            localStorage.setItem("blossom.openrouter-key", secret as string);
            localStorage.setItem("blossom.model", chosen as string);
          },
          [key, model] as const,
        );
        if (FAKE) {
          await page.route(MODELS_URL, (route) =>
            route.fulfill({
              json: {
                data: MODELS.map((id) => ({
                  id,
                  name: id,
                  architecture: {
                    input_modalities: ["text", "image"],
                    output_modalities: ["image"],
                  },
                  supported_parameters: { aspect_ratio: { values: ["1:1"] } },
                })),
              },
            }),
          );
        }
        let requests = 0;
        page.on("request", (request) => {
          if (request.url() === IMAGES_URL && request.method() === "POST") requests += 1;
        });

        await page.goto("/");
        await expect(page.getByRole("button", { name: "Suggest" })).toBeVisible();
        await page.waitForFunction(() => window.studio.store.get().layers.length > 0);
        await page.waitForFunction(() => window.studio.view.zoom !== 1);
        if (FAKE) {
          const answer = await solidPng(page, "rgb(250, 250, 248)");
          await page.route(IMAGES_URL, (route) =>
            model.includes("fails")
              ? route.fulfill({ status: 402, json: { error: { message: "No credits" } } })
              : route.fulfill({ json: { data: [{ b64_json: answer }], usage: { cost: 0 } } }),
          );
        }

        await paint(page);
        await page.screenshot({ path: `${OUTPUT}/${name({ model, fixture }, "before")}` });
        await page.getByRole("button", { name: "Suggest" }).click();
        const accept = page.getByRole("button", { name: "Accept" });
        const failed = page.getByRole("button", { name: "Try again" });
        await expect(accept.or(failed)).toBeVisible({ timeout: 240_000 });
        const status = (await page.getByRole("status").textContent()) ?? "";
        await page.screenshot({ path: `${OUTPUT}/${name({ model, fixture }, "after")}` });
        await page.evaluate(() => {
          // Frames the result as large as it goes, to judge it at the size it will be painted on.
          const { edit } = window.studio.store.get().assist;
          if (edit === null) return;
          const zoom =
            (Math.min(innerWidth, innerHeight) / Math.max(edit.width, edit.height)) * 0.9;
          window.studio.setView({
            x: innerWidth / 2 - (edit.x + edit.width / 2) * zoom,
            y: innerHeight / 2 - (edit.y + edit.height / 2) * zoom,
            zoom,
            rotation: 0,
          });
        });
        await page.waitForTimeout(100);
        await page.screenshot({ path: `${OUTPUT}/${name({ model, fixture }, "closeup")}` });

        const ok = await accept.isVisible();
        let metrics: Pick<Result, "changed" | "marksDrift" | "paperTint"> = {
          changed: null,
          marksDrift: null,
          paperTint: null,
        };
        if (ok) {
          const after = await sampleEdit(page);
          await page.evaluate(() => window.studio.setStrength(0.05));
          const faint = await sampleEdit(page);
          // Nearly no strength shows the painting underneath, in the same place.
          metrics = measure(faint, after);
        }
        const result: Result = { model, fixture, ok, status, requests, ...metrics };
        appendFileSync(RESULTS, `${JSON.stringify(result)}\n`);
        console.log(
          `${model} ${fixture}: ${status} | changed ${format((metrics.changed ?? 0) * 100)}% | ` +
            `marks drift ${format(metrics.marksDrift)} | paper tint ${format(metrics.paperTint)}`,
        );
        // One suggestion is one request. A model's failure is a result, not a broken test.
        expect(requests).toBe(1);
      });
    }
  }
});
