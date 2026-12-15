import { defineConfig } from "@playwright/test";

const PORT = Number(process.env.E2E_PORT ?? 4319);

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: true,
  timeout: 45_000,
  // Long enough for placing a result on a busy machine, and still far short of a hang.
  expect: { timeout: 15_000 },
  use: {
    baseURL: `http://localhost:${PORT}`,
    viewport: { width: 1000, height: 800 },
    // A real GPU by default, because that is what artists use. SOFTWARE_GL=1 is for machines
    // without one.
    launchOptions:
      process.env.SOFTWARE_GL === "1"
        ? { args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"] }
        : { channel: "chrome", args: ["--enable-gpu", "--ignore-gpu-blocklist"] },
  },
  webServer: {
    command: `node node_modules/vite/bin/vite.js preview --outDir dist-e2e --port ${PORT} --strictPort`,
    port: PORT,
    reuseExistingServer: false,
  },
});
