import { TILE_SIZE, tileKey, type Tile, type TileMap } from "./tiles";

export interface Thumbnail {
  readonly width: number;
  readonly height: number;
  /** Straight alpha, ready for `ImageData`. */
  readonly pixels: Uint8ClampedArray<ArrayBuffer>;
}

const SAMPLES = 3;

/**
 * Where a thumbnail's samples fall along one side of the document, `samples` of them to each of its
 * `size` pixels. Every row uses the same columns and every column the same rows, so they are worked
 * out once per side instead of once per sample.
 */
function samplePlaces(size: number, documentSize: number, samples: number): Int32Array {
  const places = new Int32Array(size * samples);
  for (let index = 0; index < size; index += 1) {
    for (let sample = 0; sample < samples; sample += 1) {
      places[index * samples + sample] = Math.floor(
        ((index + (sample + 0.5) / samples) / size) * documentSize,
      );
    }
  }
  return places;
}

/**
 * Adds one line of samples across the document, at `inTile` within the tiles of `tileRow`, onto the
 * running totals of the thumbnail row they belong to. `columns` and `offsets` say which tile each
 * sample is in and where along its row. Samples next to each other mostly land in the same tile, so
 * a tile is only looked up when the column changes.
 */
function addSamples(
  tiles: TileMap,
  tileRow: number,
  inTile: number,
  columns: Int32Array,
  offsets: Int32Array,
  totals: Int32Array,
): void {
  let tileColumn = -1;
  let tile: Tile | undefined;
  let sample = 0;
  for (let to = 0; to < totals.length; to += 4) {
    let red = 0;
    let green = 0;
    let blue = 0;
    let alpha = 0;
    for (let index = 0; index < SAMPLES; index += 1, sample += 1) {
      const column = columns[sample] as number;
      if (column !== tileColumn) {
        tileColumn = column;
        tile = tiles.get(tileKey(column, tileRow));
      }
      if (tile === undefined) continue;
      const at = inTile + (offsets[sample] as number);
      red += tile[at] as number;
      green += tile[at + 1] as number;
      blue += tile[at + 2] as number;
      alpha += tile[at + 3] as number;
    }
    totals[to] = (totals[to] as number) + red;
    totals[to + 1] = (totals[to + 1] as number) + green;
    totals[to + 2] = (totals[to + 2] as number) + blue;
    totals[to + 3] = (totals[to + 3] as number) + alpha;
  }
}

/** A small grey picture of a mask, where an unpainted tile shows as the mask's fill. */
export function buildMaskThumbnail(
  tiles: TileMap,
  fill: number,
  documentWidth: number,
  documentHeight: number,
  box: number,
): Thumbnail {
  const scale = Math.min(box / documentWidth, box / documentHeight);
  const width = Math.max(1, Math.round(documentWidth * scale));
  const height = Math.max(1, Math.round(documentHeight * scale));
  const pixels = new Uint8ClampedArray(width * height * 4);
  const across = samplePlaces(width, documentWidth, 1);
  const down = samplePlaces(height, documentHeight, 1);
  for (let y = 0; y < height; y += 1) {
    const documentY = down[y] as number;
    const tileRow = Math.floor(documentY / TILE_SIZE);
    const inTile = (documentY % TILE_SIZE) * TILE_SIZE * 4;
    let tileColumn = -1;
    let tile: Tile | undefined;
    for (let x = 0; x < width; x += 1) {
      const documentX = across[x] as number;
      const column = Math.floor(documentX / TILE_SIZE);
      if (column !== tileColumn) {
        tileColumn = column;
        tile = tiles.get(tileKey(column, tileRow));
      }
      const value =
        tile === undefined ? fill : (tile[inTile + (documentX % TILE_SIZE) * 4] as number);
      const out = (y * width + x) * 4;
      pixels[out] = value;
      pixels[out + 1] = value;
      pixels[out + 2] = value;
      pixels[out + 3] = 255;
    }
  }
  return { width, height, pixels };
}

/** A small preview of one layer. It samples tiles directly, so it costs the same at any size. */
export function buildThumbnail(
  tiles: TileMap,
  documentWidth: number,
  documentHeight: number,
  box: number,
): Thumbnail {
  const scale = Math.min(box / documentWidth, box / documentHeight);
  const width = Math.max(1, Math.round(documentWidth * scale));
  const height = Math.max(1, Math.round(documentHeight * scale));
  const pixels = new Uint8ClampedArray(width * height * 4);
  // An empty layer is the usual case on a new painting, and has nothing to sample.
  if (tiles.size === 0) return { width, height, pixels };
  const count = SAMPLES * SAMPLES;
  const across = samplePlaces(width, documentWidth, SAMPLES);
  const down = samplePlaces(height, documentHeight, SAMPLES);
  const columns = new Int32Array(across.length);
  const offsets = new Int32Array(across.length);
  for (let sample = 0; sample < across.length; sample += 1) {
    const documentX = across[sample] as number;
    const column = Math.floor(documentX / TILE_SIZE);
    columns[sample] = column;
    offsets[sample] = (documentX - column * TILE_SIZE) * 4;
  }
  // Whole numbers, so the order they are added in cannot change them.
  const totals = new Int32Array(width * 4);
  for (let y = 0; y < height; y += 1) {
    totals.fill(0);
    for (let row = 0; row < SAMPLES; row += 1) {
      const documentY = down[y * SAMPLES + row] as number;
      const tileRow = Math.floor(documentY / TILE_SIZE);
      addSamples(
        tiles,
        tileRow,
        (documentY - tileRow * TILE_SIZE) * TILE_SIZE * 4,
        columns,
        offsets,
        totals,
      );
    }
    for (let x = 0; x < width; x += 1) {
      const alpha = totals[x * 4 + 3] as number;
      if (alpha === 0) continue;
      const at = (y * width + x) * 4;
      pixels[at] = ((totals[x * 4] as number) * 255) / alpha;
      pixels[at + 1] = ((totals[x * 4 + 1] as number) * 255) / alpha;
      pixels[at + 2] = ((totals[x * 4 + 2] as number) * 255) / alpha;
      pixels[at + 3] = alpha / count;
    }
  }
  return { width, height, pixels };
}
