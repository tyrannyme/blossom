import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";

import react from "@vitejs/plugin-react";
import type { Plugin } from "vite";
import { defineConfig } from "vitest/config";

/** The OpenRouter key lives in this page, so production builds allow only our own code to run. */
const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "worker-src 'self'",
  "style-src 'self'",
  "font-src 'self'",
  "img-src 'self' data: blob:",
  "media-src blob:",
  "connect-src https://openrouter.ai",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

function contentSecurityPolicy(): Plugin {
  return {
    name: "blossom-content-security-policy",
    apply: "build",
    transformIndexHtml: () => [
      {
        tag: "meta",
        attrs: { "http-equiv": "Content-Security-Policy", content: CONTENT_SECURITY_POLICY },
        injectTo: "head-prepend",
      },
    ],
  };
}

/**
 * The page cannot know it needs these until its script has run or its styles have been read, which
 * on a first visit is a wait on the network for each. Asking for them at once means the worker is
 * there when the painting needs it, and the words appear in their own typeface without moving.
 */
function firstPaintPreloads(): Plugin {
  return {
    name: "blossom-first-paint-preloads",
    apply: "build",
    transformIndexHtml: {
      order: "post",
      handler: (_html, { bundle }) =>
        Object.keys(bundle ?? {}).flatMap((file) => {
          if (/\/(geist|fraunces)-latin-wght-normal-[^/]+\.woff2$/.test(`/${file}`)) {
            return [
              {
                tag: "link",
                attrs: {
                  rel: "preload",
                  as: "font",
                  type: "font/woff2",
                  href: `/${file}`,
                  crossorigin: true,
                },
                injectTo: "head" as const,
              },
            ];
          }
          if (/\/painting\.worker-[^/]+\.js$/.test(`/${file}`)) {
            // Chrome has no preload for a worker as such. Fetched as a module it lands in the
            // browser's cache, which is where the worker then finds it.
            return [
              {
                tag: "link",
                attrs: { rel: "modulepreload", href: `/${file}` },
                injectTo: "head" as const,
              },
            ];
          }
          return [];
        }),
    },
  };
}

interface PackageJson {
  readonly name: string;
  readonly version: string;
  readonly license?: string;
  readonly repository?: string | { readonly url: string };
  readonly dependencies?: Readonly<Record<string, string>>;
}

const readPackage = (folder: string): PackageJson =>
  JSON.parse(readFileSync(join(folder, "package.json"), "utf8")) as PackageJson;

/**
 * Serves the license of everything the app ships, which those licenses ask for. Vite can write this
 * file too, but it leaves out what only a worker imports.
 */
function licenses(): Plugin {
  const found = new Map<string, string>();
  const visit = (folder: string): void => {
    const { name, version, license, repository, dependencies } = readPackage(folder);
    const title = `${name} ${version}`;
    if (found.has(title)) return;
    const file = readdirSync(folder).find((entry) => /^licen[cs]e/i.test(entry));
    const source = typeof repository === "string" ? repository : repository?.url;
    found.set(
      title,
      [
        `${title} (${license})`,
        source === undefined ? "" : `Source: ${source.replace(/^git\+/, "")}`,
        file === undefined ? "" : `\n${readFileSync(join(folder, file), "utf8").trim()}`,
      ]
        .filter((line) => line !== "")
        .join("\n"),
    );
    // pnpm puts a package's own dependencies beside it.
    const beside = name.startsWith("@") ? dirname(dirname(folder)) : dirname(folder);
    for (const dependency of Object.keys(dependencies ?? {})) {
      if (dependency.startsWith("@types/")) continue;
      const path = join(beside, dependency);
      if (!existsSync(path)) throw new Error(`Cannot find ${dependency}, which ${name} uses.`);
      visit(realpathSync(path));
    }
  };
  return {
    name: "blossom-licenses",
    apply: "build",
    generateBundle() {
      for (const dependency of Object.keys(readPackage(".").dependencies ?? {})) {
        visit(realpathSync(join("node_modules", dependency)));
      }
      const rule = `\n\n${"-".repeat(80)}\n\n`;
      const text = ["Blossom is built with these packages.", ...found.values()].join(rule);
      this.emitFile({ type: "asset", fileName: "licenses.txt", source: `${text}\n` });
    },
  };
}

export default defineConfig({
  plugins: [react(), contentSecurityPolicy(), firstPaintPreloads(), licenses()],
  worker: { format: "es" },
  // React changes far less often than the app, so returning artists keep it cached across deploys.
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [{ name: "react", test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/ }],
        },
      },
    },
  },
  test: { include: ["src/**/*.test.ts"], environment: "node", testTimeout: 30_000 },
});
