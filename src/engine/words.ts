/**
 * Pixels read four bytes at a time. A whole pixel can then be compared, tested, or copied in one
 * go, which is most of what the fast paths in transforming and resampling come down to.
 *
 * Nothing here assumes which way round the machine stores a number: where each channel sits is
 * worked out once, by looking.
 */

/** A pixel's alpha, as it appears when all four bytes are read as one number. */
export const ALPHA = new Int32Array(new Uint8Array([0, 0, 0, 255]).buffer)[0] as number;

/** How far to shift such a number down to bring each channel to the bottom. */
export const ALPHA_SHIFT = ALPHA === -16777216 ? 24 : 0;
export const BLUE_SHIFT = ALPHA_SHIFT === 24 ? 16 : 8;
export const GREEN_SHIFT = ALPHA_SHIFT === 24 ? 8 : 16;
export const RED_SHIFT = ALPHA_SHIFT === 24 ? 0 : 24;

/**
 * The bits of `pixel ^ (pixel >>> 8)` that are all clear when red, green, and blue are the same
 * number, which they are for black, white, and every grey between.
 */
export const GREY = ALPHA_SHIFT === 24 ? 0x0000ffff : 0x00ffff00;

/** The same bytes as `pixels`, four at a time. They must start on a multiple of four. */
export function wordsOf(pixels: Uint8ClampedArray): Int32Array {
  return new Int32Array(pixels.buffer, pixels.byteOffset, pixels.length >> 2);
}

/** Pixels that can be read four bytes at a time, copying only if they start partway into a number. */
export function wordAligned<Pixels extends Uint8ClampedArray>(pixels: Pixels): Pixels {
  return (pixels.byteOffset & 3) === 0 ? pixels : (pixels.slice() as Pixels);
}
