import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Compares this checkout with another one, fairly, on a machine that is doing other things.
 *
 * Whatever else is running moves a timing by half, so one run of each proves nothing. This runs the
 * two turn about, several times, and keeps each one's quietest round. For the engine it also checks
 * that both painted exactly the same pixels, which is what makes the timings comparable at all.
 *
 *   node bench/ab.mjs ../blossom-main            the engine
 *   node bench/ab.mjs ../blossom-main browser    the whole app in Chrome
 *
 * The other checkout needs its own node_modules. Its bench folder is overwritten with this one's, so
 * both run the same jobs. `BENCH_ROUNDS` and `BENCH_ONLY` narrow or widen it.
 */
const here = fileURLToPath(new URL(".", import.meta.url));
const root = resolve(here, "..");
const other = resolve(process.argv[2] ?? "");
const kind = process.argv[3] ?? "engine";
const rounds = Number(process.env.BENCH_ROUNDS ?? 3);
if (process.argv[2] === undefined) throw new Error("Say which checkout to compare with.");

const scratch = mkdtempSync(join(tmpdir(), "blossom-bench-"));
const results = resolve(here, "results");
mkdirSync(results, { recursive: true });

function run(cwd, command, args, env) {
  const done = spawnSync(command, args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: ["ignore", "ignore", "inherit"],
  });
  if (done.status !== 0) throw new Error(`${command} ${args.join(" ")} failed in ${cwd}.`);
}

const read = (label) => JSON.parse(readFileSync(join(scratch, `${kind}-${label}.json`), "utf8"));

/** The quietest round of each job: the lowest median, and the lowest of whatever else was timed. */
function quietest(side, fields) {
  const jobs = new Map();
  let first = null;
  for (let round = 1; round <= rounds; round += 1) {
    const file = read(`${side}${round}`);
    first ??= file;
    for (const result of file.results) {
      const kept = jobs.get(result.name);
      if (kept === undefined) {
        jobs.set(result.name, { ...result });
        continue;
      }
      if (kept.fingerprint !== result.fingerprint) {
        throw new Error(`${result.name} did not paint the same thing twice running.`);
      }
      for (const field of fields) {
        if (typeof result[field] === "number") kept[field] = Math.min(kept[field], result[field]);
      }
    }
  }
  return { ...first, label: side, rounds, results: [...jobs.values()] };
}

function report(before, after, fields) {
  const earlier = new Map(before.results.map((result) => [result.name, result]));
  let different = 0;
  for (const now of after.results) {
    const was = earlier.get(now.name);
    if (was === undefined) continue;
    const same = was.fingerprint === now.fingerprint;
    if (!same) different += 1;
    const times = fields
      .map(
        (field) => `${was[field].toFixed(2).padStart(9)} -> ${now[field].toFixed(2).padStart(8)}`,
      )
      .join("   ");
    const faster = (was[fields[0]] / Math.max(now[fields[0]], 1e-6)).toFixed(1).padStart(7);
    const pixels =
      was.fingerprint === undefined ? "" : same ? "  same pixels" : "  DIFFERENT PIXELS";
    console.log(`${now.name.padEnd(32)} ${times} ms  x${faster}${pixels}`);
  }
  if (different > 0) throw new Error(`${different} jobs painted something different.`);
}

if (kind === "engine") {
  mkdirSync(join(other, "bench"), { recursive: true });
  for (const file of ["engine.ts", "run.mjs"]) {
    copyFileSync(join(here, file), join(other, "bench", file));
  }
  for (let round = 1; round <= rounds; round += 1) {
    console.error(`round ${round} of ${rounds}`);
    for (const [side, cwd] of [
      ["before", other],
      ["after", root],
    ]) {
      run(cwd, process.execPath, ["bench/run.mjs"], {
        BENCH_LABEL: `${side}${round}`,
        BENCH_OUT: scratch,
      });
    }
  }
  const fields = ["medianMs", "bestMs"];
  const before = quietest("before", fields);
  const after = quietest("after", fields);
  for (const result of [...before.results, ...after.results]) {
    if (result.perEventMs !== null) result.perEventMs = result.medianMs / (result.events ?? 1);
  }
  writeFileSync(join(results, "engine-before.json"), `${JSON.stringify(before, null, 2)}\n`);
  writeFileSync(join(results, "engine-after.json"), `${JSON.stringify(after, null, 2)}\n`);
  report(before, after, fields);
} else {
  const vite = ["node_modules/vite/bin/vite.js", "build", "--mode", "e2e", "--outDir", "dist-e2e"];
  run(other, process.execPath, vite, {});
  run(root, process.execPath, vite, {});
  const playwright = ["node_modules/@playwright/test/cli.js", "test", "--config"];
  for (let round = 1; round <= rounds; round += 1) {
    console.error(`round ${round} of ${rounds}`);
    for (const [side, dist] of [
      ["before", join(other, "dist-e2e")],
      ["after", join(root, "dist-e2e")],
    ]) {
      run(root, process.execPath, [...playwright, "bench/playwright.config.ts"], {
        BENCH_LABEL: `${side}${round}`,
        BENCH_OUT: scratch,
        BENCH_DIST: dist,
      });
    }
  }
  const fields = ["medianMs", "worstMs"];
  const before = quietest("before", fields);
  const after = quietest("after", fields);
  writeFileSync(join(results, "browser-before.json"), `${JSON.stringify(before, null, 2)}\n`);
  writeFileSync(join(results, "browser-after.json"), `${JSON.stringify(after, null, 2)}\n`);
  report(before, after, fields);
}
