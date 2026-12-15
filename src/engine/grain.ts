export const GRAIN_SIZE = 256;
export const GRAIN_MASK = GRAIN_SIZE - 1;

/** A small deterministic generator, so a saved brush behaves the same everywhere. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state / 4294967296;
  };
}

/** Value noise that wraps at the tile edge, so no seams appear across the document. */
function octave(cells: number, seed: number): Float32Array {
  const next = random(seed);
  const lattice = new Float32Array(cells * cells);
  for (let index = 0; index < lattice.length; index += 1) lattice[index] = next();
  const output = new Float32Array(GRAIN_SIZE * GRAIN_SIZE);
  const fade = (t: number) => t * t * (3 - 2 * t);
  for (let y = 0; y < GRAIN_SIZE; y += 1) {
    const v = (y / GRAIN_SIZE) * cells;
    const row = Math.floor(v);
    const ty = fade(v - row);
    for (let x = 0; x < GRAIN_SIZE; x += 1) {
      const u = (x / GRAIN_SIZE) * cells;
      const column = Math.floor(u);
      const tx = fade(u - column);
      const at = (c: number, r: number) =>
        lattice[((r + cells) % cells) * cells + ((c + cells) % cells)] as number;
      const top = at(column, row) + (at(column + 1, row) - at(column, row)) * tx;
      const bottom = at(column, row + 1) + (at(column + 1, row + 1) - at(column, row + 1)) * tx;
      output[y * GRAIN_SIZE + x] = top + (bottom - top) * ty;
    }
  }
  return output;
}

function buildGrain(): Float32Array {
  const coarse = octave(64, 0x9e3779b9);
  const fine = octave(128, 0x85ebca6b);
  const grain = new Float32Array(GRAIN_SIZE * GRAIN_SIZE);
  for (let index = 0; index < grain.length; index += 1) {
    const value = (coarse[index] as number) * 0.55 + (fine[index] as number) * 0.45;
    // Steepen the noise so paint catches the high points and misses the valleys.
    const t = Math.min(1, Math.max(0, (value - 0.36) / 0.28));
    grain[index] = t * t * (3 - 2 * t);
  }
  return grain;
}

/** Coverage from 0 to 1 for each document pixel, wrapped every GRAIN_SIZE pixels. */
export const GRAIN: Float32Array = buildGrain();

/** Large bumps with room between them, which a press of chalk only catches the tops of. */
function buildRough(): Float32Array {
  const broad = octave(32, 0x7f4a7c15);
  const coarse = octave(64, 0x2f6e2b1d);
  const fine = octave(128, 0xc2b2ae35);
  const rough = new Float32Array(GRAIN_SIZE * GRAIN_SIZE);
  for (let index = 0; index < rough.length; index += 1) {
    const value =
      (broad[index] as number) * 0.25 +
      (coarse[index] as number) * 0.45 +
      (fine[index] as number) * 0.3;
    const t = Math.min(1, Math.max(0, (value - 0.4) / 0.24));
    rough[index] = t * t * (3 - 2 * t);
  }
  return rough;
}

const WEAVE_PIXELS = 8;

/** Threads passing over and under each other. Whole numbers, so it tiles without a seam. */
function buildCanvas(): Float32Array {
  const noise = octave(128, 0x165667b1);
  const canvas = new Float32Array(GRAIN_SIZE * GRAIN_SIZE);
  for (let y = 0; y < GRAIN_SIZE; y += 1) {
    for (let x = 0; x < GRAIN_SIZE; x += 1) {
      const across = ((x >> 3) + (y >> 3)) % 2 === 0;
      const within = ((across ? y : x) % WEAVE_PIXELS) / (WEAVE_PIXELS - 1);
      const crown = 1 - Math.abs(within * 2 - 1);
      const index = y * GRAIN_SIZE + x;
      canvas[index] = Math.min(1, crown * 1.35 * (0.75 + (noise[index] as number) * 0.5));
    }
  }
  return canvas;
}

/** Nearly every pixel takes some graphite, and how much changes from one to the next. */
function buildFine(): Float32Array {
  const small = octave(128, 0x5bd1e995);
  const smallest = octave(256, 0x1b873593);
  const fine = new Float32Array(GRAIN_SIZE * GRAIN_SIZE);
  for (let index = 0; index < fine.length; index += 1) {
    const value = (small[index] as number) * 0.4 + (smallest[index] as number) * 0.6;
    fine[index] = Math.min(1, Math.max(0, (value - 0.3) / 0.4));
  }
  return fine;
}

const built = new Map<string, Float32Array>([["paper", GRAIN]]);

/** Textures take a moment to make, so each waits until something first paints with it. */
export function textureMap(id: string): Float32Array | null {
  if (id === "none") return null;
  let map = built.get(id);
  if (map === undefined) {
    map = id === "fine" ? buildFine() : id === "rough" ? buildRough() : buildCanvas();
    built.set(id, map);
  }
  return map;
}

export const BRISTLE_COUNT = 256;
export const BRISTLE_MASK = BRISTLE_COUNT - 1;

/** How much paint each hair of a dry brush carries. Most carry some, and a few almost none. */
export const BRISTLES: Float32Array = (() => {
  const next = random(0x4cf5ad43);
  const hairs = new Float32Array(BRISTLE_COUNT);
  let drift = 0.5;
  for (let index = 0; index < BRISTLE_COUNT; index += 1) {
    drift += (next() - 0.5) * 0.55;
    drift = Math.min(1, Math.max(0, drift));
    const t = Math.min(1, Math.max(0, (drift + (next() - 0.5) * 0.9 + 0.02) / 0.42));
    hairs[index] = t * t * (3 - 2 * t);
  }
  return hairs;
})();
