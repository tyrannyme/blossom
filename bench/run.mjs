import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { build } from "vite";

/**
 * Bundles a benchmark the way the app itself is bundled, then runs it in Node on its own. Constants
 * are inlined and modules joined, so the loops being timed are the loops that ship.
 *
 *   node bench/run.mjs            runs bench/engine.ts
 *   node bench/run.mjs storage    runs bench/storage.ts
 */
const name = process.argv[2] ?? "engine";
const here = fileURLToPath(new URL(".", import.meta.url));

await build({
  configFile: false,
  logLevel: "error",
  publicDir: false,
  build: {
    lib: { entry: `${here}${name}.ts`, formats: ["es"], fileName: () => `${name}.mjs` },
    outDir: `${here}.build`,
    emptyOutDir: false,
    minify: false,
    target: "esnext",
    rolldownOptions: { external: [/^node:/] },
  },
});

const run = spawnSync(process.execPath, [`${here}.build/${name}.mjs`], { stdio: "inherit" });
process.exit(run.status ?? 1);
