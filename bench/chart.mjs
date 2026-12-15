import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Draws what `bench/ab.mjs` measured: one row for each thing an artist does, with how long it took
 * before and after on a scale where every step is ten times the last. It also writes the same
 * numbers as a table, since a picture alone cannot be read exactly.
 *
 *   node bench/chart.mjs          writes bench/results/*.svg and bench/results/summary.md
 *   node bench/chart.mjs --png    also writes PNGs, for places that will not show an SVG
 */
const results = fileURLToPath(new URL("results/", import.meta.url));
const read = (name) => JSON.parse(readFileSync(`${results}${name}.json`, "utf8"));

const THEMES = {
  light: {
    surface: "#fcfcfb",
    ink: "#0b0b0b",
    secondary: "#52514e",
    muted: "#898781",
    grid: "#e1e0d9",
    axis: "#c3c2b7",
    before: "#86b6ef",
    after: "#2a78d6",
    link: "#cde2fb",
  },
  dark: {
    surface: "#1a1a19",
    ink: "#f0efec",
    secondary: "#c3c2b7",
    muted: "#898781",
    grid: "#2c2c2a",
    axis: "#383835",
    before: "#1c5cab",
    after: "#3987e5",
    link: "#0d366b",
  },
};

const FONT = 'system-ui, -apple-system, "Segoe UI", sans-serif';
const escape = (text) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function times(ratio) {
  if (ratio > 0.93 && ratio < 1.07) return "the same";
  if (ratio >= 100) return `${Math.round(ratio)}× faster`;
  if (ratio >= 10) return `${ratio.toFixed(0)}× faster`;
  if (ratio >= 1) return `${ratio.toFixed(1)}× faster`;
  return `${(1 / ratio).toFixed(1)}× slower`;
}

function milliseconds(value) {
  if (value >= 1000) return `${(value / 1000).toFixed(value >= 10000 ? 0 : 2)} s`;
  if (value >= 100) return `${value.toFixed(0)} ms`;
  if (value >= 10) return `${value.toFixed(1)} ms`;
  return `${value.toFixed(2)} ms`;
}

/** Rows in the order they are read, under the heading each belongs to. */
function rows(before, after, sections, value) {
  const earlier = new Map(before.results.map((result) => [result.name, result]));
  const out = [];
  for (const [heading, prefixes] of sections) {
    const group = [];
    for (const now of after.results) {
      if (!prefixes.some((prefix) => now.name.startsWith(prefix))) continue;
      const was = earlier.get(now.name);
      if (was === undefined) continue;
      const from = value(was);
      const to = value(now);
      // Too quick to time means too quick to matter.
      if (from < 0.05 && to < 0.05) continue;
      group.push({
        name: now.name,
        what: now.what,
        from,
        to,
        same: was.fingerprint === now.fingerprint,
      });
    }
    if (group.length > 0) out.push({ heading, group });
  }
  return out;
}

function chart({ title, subtitle, sections, theme, marks }) {
  const color = THEMES[theme];
  const width = 1120;
  const labelWidth = 430;
  const noteWidth = 118;
  const plotLeft = labelWidth + 24;
  const plotRight = width - noteWidth - 24;
  const rowHeight = 26;
  const headingHeight = 34;
  const top = 132;
  const count = sections.reduce((sum, { group }) => sum + group.length, 0);
  const height = top + count * rowHeight + sections.length * headingHeight + 56;
  // The scale starts a little under the quickest thing on it, at a round number.
  const quickest = Math.min(
    ...sections.flatMap(({ group }) => group.flatMap((row) => [row.from, row.to])),
  );
  const floor = 10 ** Math.floor(Math.log10(Math.max(quickest, 0.001)) - 0.3);
  const low = Math.log10(floor * 2);
  const high = Math.log10(5000);
  const x = (value) =>
    plotLeft +
    ((Math.log10(Math.max(value, floor * 2)) - low) / (high - low)) * (plotRight - plotLeft);

  const out = [];
  out.push(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family='${FONT}' role="img" aria-label="${escape(title)}">`,
    `<rect width="${width}" height="${height}" rx="12" fill="${color.surface}"/>`,
    `<text x="24" y="40" font-size="20" font-weight="600" fill="${color.ink}">${escape(title)}</text>`,
    `<text x="24" y="64" font-size="13" fill="${color.secondary}">${escape(subtitle)}</text>`,
  );
  // The legend: two dots, named.
  out.push(
    `<circle cx="${plotLeft + 6}" cy="92" r="5" fill="${color.before}"/>`,
    `<text x="${plotLeft + 18}" y="96" font-size="12" fill="${color.secondary}">before</text>`,
    `<circle cx="${plotLeft + 80}" cy="92" r="5" fill="${color.after}"/>`,
    `<text x="${plotLeft + 92}" y="96" font-size="12" fill="${color.secondary}">after</text>`,
  );
  const bottom = height - 40;
  for (const [value, label] of [
    [0.01, "0.01 ms"],
    [0.1, "0.1 ms"],
    [1, "1 ms"],
    [10, "10 ms"],
    [100, "100 ms"],
    [1000, "1 s"],
  ]) {
    if (Math.log10(value) < low) continue;
    out.push(
      `<line x1="${x(value)}" x2="${x(value)}" y1="${top - 12}" y2="${bottom}" stroke="${color.grid}" stroke-width="1"/>`,
      `<text x="${x(value)}" y="${bottom + 18}" font-size="11" text-anchor="middle" fill="${color.muted}" font-variant-numeric="tabular-nums">${label}</text>`,
    );
  }
  for (const [value, label] of marks) {
    out.push(
      `<line x1="${x(value)}" x2="${x(value)}" y1="${top - 12}" y2="${bottom}" stroke="${color.axis}" stroke-width="1"/>`,
      `<text x="${x(value)}" y="${top - 18}" font-size="11" text-anchor="middle" fill="${color.secondary}">${label}</text>`,
    );
  }

  let y = top;
  for (const { heading, group } of sections) {
    out.push(
      `<text x="24" y="${y + 21}" font-size="12" font-weight="600" fill="${color.ink}" letter-spacing="0.02em">${escape(heading)}</text>`,
    );
    y += headingHeight;
    for (const row of group) {
      const middle = y + rowHeight / 2;
      const from = x(row.from);
      const to = x(row.to);
      out.push(
        `<text x="${labelWidth}" y="${middle + 4}" font-size="12.5" text-anchor="end" fill="${color.secondary}">${escape(row.what)}</text>`,
        `<line x1="${Math.min(from, to)}" x2="${Math.max(from, to)}" y1="${middle}" y2="${middle}" stroke="${color.link}" stroke-width="2" stroke-linecap="round"/>`,
        `<circle cx="${from}" cy="${middle}" r="5" fill="${color.before}" stroke="${color.surface}" stroke-width="2"/>`,
        `<circle cx="${to}" cy="${middle}" r="5" fill="${color.after}" stroke="${color.surface}" stroke-width="2"/>`,
        `<text x="${width - 24}" y="${middle + 4}" font-size="12" text-anchor="end" fill="${color.ink}" font-variant-numeric="tabular-nums">${times(row.from / Math.max(row.to, 1e-6))}</text>`,
      );
      y += rowHeight;
    }
  }
  out.push("</svg>");
  return out.join("\n");
}

function table(sections) {
  const lines = [];
  for (const { heading, group } of sections) {
    lines.push(`| **${heading}** | | | |`);
    for (const row of group) {
      lines.push(
        `| ${row.what} | ${milliseconds(row.from)} | ${milliseconds(row.to)} | ${times(row.from / Math.max(row.to, 1e-6))} |`,
      );
    }
  }
  return ["| | before | after | |", "| --- | ---: | ---: | ---: |", ...lines].join("\n");
}

const written = [];
const summary = [];

if (existsSync(`${results}browser-after.json`)) {
  const before = read("browser-before");
  const after = read("browser-after");
  const sections = rows(
    before,
    after,
    [
      ["Painting and zoom", ["paint/", "canvas/"]],
      ["Bucket and wand", ["bucket/", "select/"]],
      ["Layers, transforms, and adjustments", ["layers/", "transform/", "adjust/", "history/"]],
      ["Saving and exporting", ["file/", "save/"]],
      ["Opening", ["open/"]],
    ],
    (result) => result.medianMs,
  );
  const gpu = /ANGLE \([^,]+, ([^,/]+)/.exec(after.renderer)?.[1]?.trim() ?? after.renderer;
  for (const theme of ["light", "dark"]) {
    writeFileSync(
      `${results}browser-${theme}.svg`,
      chart({
        title: "How long an artist waits, in the real app",
        subtitle: `Chrome on ${gpu}. Eight layers at 2048 px or two at 4096 px. Median time until the result is on screen. Each step along is ten times longer.`,
        sections,
        theme,
        marks: [[1000 / 60, "one frame"]],
      }),
    );
    written.push(`browser-${theme}`);
  }
  summary.push("## The whole app in Chrome", "", table(sections), "");
}

if (existsSync(`${results}engine-after.json`)) {
  const before = read("engine-before");
  const after = read("engine-after");
  const sections = rows(
    before,
    after,
    [
      ["Brushes, for each pen sample", ["stroke/"]],
      ["Reading the painting", ["composite/", "assist/"]],
      ["Bucket and selections", ["fill/", "selection/"]],
      ["Layers, transforms, and adjustments", ["transform/", "canvas/", "adjust/", "layers/"]],
      ["Saving and opening", ["thumbnails/", "file/", "history/"]],
    ],
    (result) => (result.events ? result.medianMs / result.events : result.medianMs),
  );
  const changed = sections.flatMap(({ group }) => group).filter((row) => !row.same);
  if (changed.length > 0)
    throw new Error(`These painted something different: ${changed.map((row) => row.name)}`);
  for (const theme of ["light", "dark"]) {
    writeFileSync(
      `${results}engine-${theme}.svg`,
      chart({
        title: "The engine alone, painting exactly the same pixels",
        subtitle: `Node ${after.node}, one thread, 2048 × 2048. Median time for each job. Every job's pixels hash the same before and after.`,
        sections,
        theme,
        marks: [[1000 / 60, "one frame"]],
      }),
    );
    written.push(`engine-${theme}`);
  }
  summary.push("## The engine alone", "", table(sections), "");
}

writeFileSync(`${results}summary.md`, `${summary.join("\n")}\n`);

if (process.argv.includes("--png")) {
  const { chromium } = await import("@playwright/test");
  const browser = await chromium.launch();
  const page = await browser.newPage({ deviceScaleFactor: 2 });
  for (const name of written) {
    const svg = readFileSync(`${results}${name}.svg`, "utf8");
    await page.setContent(`<body style="margin:0;background:transparent">${svg}</body>`);
    await page.locator("svg").screenshot({ path: `${results}${name}.png`, omitBackground: true });
  }
  await browser.close();
}
console.log(`wrote ${written.join(", ")} and summary.md`);
