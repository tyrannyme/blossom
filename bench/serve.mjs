import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize, resolve } from "node:path";

/**
 * Serves a build the way production does: hashed files under /assets can be kept forever, and
 * everything else is checked each time. `BENCH_LATENCY_MS` holds every response back by that long,
 * which stands in for a network's round trip when measuring how a first visit loads.
 *
 *   node bench/serve.mjs dist-e2e 4320
 */
const root = resolve(process.argv[2] ?? "dist-e2e");
const port = Number(process.argv[3] ?? 4320);
const latency = Number(process.env.BENCH_LATENCY_MS ?? 0);

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".png": "image/png",
  ".json": "application/json",
  ".wasm": "application/wasm",
};

createServer((request, response) => {
  const path = normalize(decodeURIComponent(new URL(request.url ?? "/", "http://x").pathname));
  let file = join(root, path);
  if (!file.startsWith(root) || !existsSync(file) || statSync(file).isDirectory()) {
    file = join(root, "index.html");
  }
  const send = () => {
    response.writeHead(200, {
      "Content-Type": TYPES[extname(file)] ?? "application/octet-stream",
      "Content-Length": statSync(file).size,
      "Cache-Control": path.startsWith("/assets/")
        ? "public, max-age=31536000, immutable"
        : "no-cache",
    });
    createReadStream(file).pipe(response);
  };
  if (latency > 0) setTimeout(send, latency);
  else send();
}).listen(port, () => console.log(`serving ${root} on ${port}`));
