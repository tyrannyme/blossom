import { resolve } from "node:path";

import { defineConfig } from "@playwright/test";

const PORT = Number(process.env.BENCH_PORT ?? 4320);
const ROOT = resolve(import.meta.dirname, "..");
const DIST = resolve(ROOT, process.env.BENCH_DIST ?? "dist-e2e");

/** One page on a real GPU at a desktop size, with nothing else running beside it. */
export default defineConfig({
  testDir: ".",
  testMatch: process.env.BENCH_SPEC ?? "browser.spec.ts",
  workers: 1,
  reporter: "line",
  use: {
    baseURL: `http://localhost:${PORT}`,
    viewport: { width: 1440, height: 900 },
    launchOptions: { channel: "chrome", args: ["--enable-gpu", "--ignore-gpu-blocklist"] },
  },
  // The second copy answers a tenth of a second late, as a far-off server on a phone network would.
  webServer: [
    { command: `node bench/serve.mjs ${DIST} ${PORT}`, cwd: ROOT, port: PORT },
    {
      command: `node bench/serve.mjs ${DIST} ${PORT + 1}`,
      cwd: ROOT,
      port: PORT + 1,
      env: { BENCH_LATENCY_MS: "100" },
    },
  ].map((server) => ({ ...server, reuseExistingServer: false })),
});
