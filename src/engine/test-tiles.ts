import { TILE_BYTES, TILE_SIZE, type Tile } from "./tiles";

/** The same numbers every run, so a failure can be found again. */
export function random(seed: number): () => number {
  let state = seed >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 4294967296;
  };
}

/** Tiles of every kind a painting holds: empty, flat, edged, soft, textured, noise, and mixtures. */
export function tileOf(kind: number, seed: number): Tile {
  const next = random(seed * 7919 + kind);
  const tile = new Uint8ClampedArray(TILE_BYTES);
  const put = (x: number, y: number, r: number, g: number, b: number, a: number) => {
    const at = (y * TILE_SIZE + x) * 4;
    tile[at] = (r * a) / 255;
    tile[at + 1] = (g * a) / 255;
    tile[at + 2] = (b * a) / 255;
    tile[at + 3] = a;
  };
  const color = () => Math.floor(next() * 256);
  switch (kind % 8) {
    case 0:
      break;
    case 1: {
      const [r, g, b, a] = [color(), color(), color(), color()];
      for (let y = 0; y < TILE_SIZE; y += 1)
        for (let x = 0; x < TILE_SIZE; x += 1) put(x, y, r, g, b, a);
      break;
    }
    case 2: {
      // Flat bands with antialiased slanted edges.
      const slope = next() * 2 - 1;
      const colors = [0, 1, 2].map(() => [color(), color(), color()] as const);
      for (let y = 0; y < TILE_SIZE; y += 1) {
        for (let x = 0; x < TILE_SIZE; x += 1) {
          const edge = (x + y * slope + 512) / 97;
          const band = Math.floor(edge) % 3;
          const [r, g, b] = colors[band] as readonly [number, number, number];
          const cover = Math.min(1, (edge - Math.floor(edge)) * 30);
          put(x, y, r, g, b, Math.round(255 * cover));
        }
      }
      break;
    }
    case 3: {
      // A soft round brush mark.
      const [r, g, b] = [color(), color(), color()];
      const cx = next() * TILE_SIZE;
      const cy = next() * TILE_SIZE;
      const radius = 40 + next() * 200;
      for (let y = 0; y < TILE_SIZE; y += 1) {
        for (let x = 0; x < TILE_SIZE; x += 1) {
          const far = Math.hypot(x - cx, y - cy) / radius;
          put(x, y, r, g, b, far >= 1 ? 0 : Math.round(255 * (1 - far) ** 2));
        }
      }
      break;
    }
    case 4:
      for (let at = 0; at < TILE_BYTES; at += 1) tile[at] = color();
      break;
    case 5: {
      // Grain: a few levels of noise over a gradient.
      for (let y = 0; y < TILE_SIZE; y += 1) {
        for (let x = 0; x < TILE_SIZE; x += 1) {
          const noise = Math.floor(next() * 12);
          put(x, y, 100 + noise + (x >> 2), 80 + noise, 200 - (y >> 1), 255);
        }
      }
      break;
    }
    case 6: {
      // A repeating pattern that is not aligned to pixels or rows.
      const period = 3 + Math.floor(next() * 61);
      for (let at = 0; at < TILE_BYTES; at += 1) tile[at] = (at % period) * 4 + (at >> 14);
      break;
    }
    default: {
      // Sparse marks on nothing, which is what most tiles of a line drawing are.
      for (let mark = 0; mark < 40; mark += 1) {
        const x0 = Math.floor(next() * TILE_SIZE);
        const y = Math.floor(next() * TILE_SIZE);
        const length = Math.floor(next() * 60);
        const [r, g, b, a] = [color(), color(), color(), color()];
        for (let x = x0; x < Math.min(TILE_SIZE, x0 + length); x += 1) put(x, y, r, g, b, a);
      }
    }
  }
  return tile;
}
