/**
 * Reads raw DEFLATE straight into a buffer of known size, which is what every tile is. A general
 * inflater has to guess how much is coming and copy as it grows. This one also fills a run of one
 * color a whole pixel at a time, where most of a flat-shaded tile's bytes come from.
 *
 * It reads any valid stream, whoever wrote it, and refuses anything else: a stream that is cut
 * short, that would overrun the buffer, or that points back before its own start.
 */

const LENGTH_BASE = new Uint16Array([
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131,
  163, 195, 227, 258,
]);
const LENGTH_EXTRA = new Uint8Array([
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
]);
const DISTANCE_BASE = new Uint16Array([
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049,
  3073, 4097, 6145, 8193, 12289, 16385, 24577,
]);
const DISTANCE_EXTRA = new Uint8Array([
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
]);
const CODE_LENGTH_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
const MAXIMUM_BITS = 15;
/** Copies shorter than this are quicker done a byte at a time than handed to the engine. */
const SHORT_COPY = 24;

/** A stream that is not valid DEFLATE, or does not fit where it was meant to go. */
export class InflateError extends Error {
  override name = "InflateError";
}

// Scratch space. Decoding never overlaps with itself, so one set is enough.
/** Each entry is a symbol times sixteen plus its code length, found by the next bits read. */
const literalTable = new Uint16Array(1 << MAXIMUM_BITS);
const distanceTable = new Uint16Array(1 << MAXIMUM_BITS);
const codeLengthTable = new Uint16Array(1 << 7);
const lengths = new Uint8Array(288 + 32);
const counts = new Uint16Array(MAXIMUM_BITS + 1);
const offsets = new Uint16Array(MAXIMUM_BITS + 1);
/** The input, copied so that reading a little past its end finds zeros and not nothing. */
let input = new Uint8Array(64 * 1024);
let joinable = -1;

/**
 * How much of the stream last inflated can be laid end to end with other streams, or -1 if none of
 * it can. That is everything before its final block, when that block starts on a whole byte and
 * holds nothing, so that what comes before it is whole blocks that inflate to all of the data. The
 * encoder here always writes streams that way. Others do so only by chance, and this is found by
 * reading the stream, not by trusting where it came from.
 */
export function joinableBytes(): number {
  return joinable;
}

/**
 * Builds the lookup table for one code and returns how many bits index it. A code has to use all
 * of its space, except that a lone one-bit symbol is allowed where DEFLATE allows it, which is how
 * a block with a single distance is written. This is the rule zlib holds streams to.
 */
function buildTable(
  from: number,
  count: number,
  table: Uint16Array,
  limit: number,
  loneAllowed: boolean,
): number {
  counts.fill(0);
  let longest = 0;
  for (let symbol = 0; symbol < count; symbol += 1) {
    const length = lengths[from + symbol] as number;
    if (length > limit) throw new InflateError("A code is too long.");
    counts[length] += 1;
    if (length > longest) longest = length;
  }
  if (longest === 0) return 0;
  counts[0] = 0;
  let code = 0;
  let space = 1 << longest;
  for (let bits = 1; bits <= longest; bits += 1) {
    code = (code + (counts[bits - 1] as number)) << 1;
    offsets[bits] = code;
    space -= (counts[bits] as number) << (longest - bits);
  }
  if (space < 0) throw new InflateError("A code has too many symbols.");
  const size = 1 << longest;
  if (space > 0) {
    if (!loneAllowed || longest !== 1) throw new InflateError("A code has gaps.");
    table.fill(0, 0, size);
  }
  for (let symbol = 0; symbol < count; symbol += 1) {
    const length = lengths[from + symbol] as number;
    if (length === 0) continue;
    let forward = offsets[length] as number;
    offsets[length] = forward + 1;
    let reversed = 0;
    for (let bit = 0; bit < length; bit += 1) {
      reversed = (reversed << 1) | (forward & 1);
      forward >>= 1;
    }
    const entry = (symbol << 4) | length;
    for (let at = reversed; at < size; at += 1 << length) table[at] = entry;
  }
  return longest;
}

/**
 * Inflates `source` into `target` and returns how many bytes it wrote. Anything after the final
 * block is ignored, as other inflaters ignore it. With `start` set, a stream longer than `target`
 * is not an error: reading stops when `target` is full, which is how a header is read on its own.
 */
export function inflateInto(source: Uint8Array, target: Uint8Array, start = false): number {
  const sourceSize = source.length;
  if (input.length < sourceSize + 8) input = new Uint8Array(sourceSize + 8 + (sourceSize >> 2));
  input.set(source);
  input.fill(0, sourceSize, sourceSize + 8);
  const from = input;
  const limit = target.length;
  // Runs are filled a pixel at a time when the buffer is laid out so that pixels are whole words.
  const words =
    target.byteOffset % 4 === 0 && limit % 4 === 0
      ? new Uint32Array(target.buffer, target.byteOffset, limit >>> 2)
      : null;
  let at = 0;
  let bits = 0;
  let held = 0;
  let written = 0;
  let final = false;
  let finalFrom = 0;
  let finalAt = -1;
  joinable = -1;

  while (!final) {
    if (held < 16) {
      bits |= ((from[at] as number) | ((from[at + 1] as number) << 8)) << held;
      at += 2;
      held += 16;
    }
    final = (bits & 1) === 1;
    if (final) {
      finalFrom = written;
      finalAt = at * 8 - held;
    }
    const type = (bits >>> 1) & 3;
    bits >>>= 3;
    held -= 3;

    if (type === 0) {
      // A stored block starts on the next whole byte. Whole bytes already taken are given back.
      at -= held >>> 3;
      bits = 0;
      held = 0;
      const size = (from[at] as number) | ((from[at + 1] as number) << 8);
      const check = (from[at + 2] as number) | ((from[at + 3] as number) << 8);
      at += 4;
      if ((size ^ check) !== 0xffff) throw new InflateError("A stored block is damaged.");
      if (at + size > sourceSize) throw new InflateError("The data ends early.");
      if (written + size > limit) {
        if (!start) throw new InflateError("The data is longer than expected.");
        target.set(from.subarray(at, at + limit - written), written);
        return limit;
      }
      target.set(from.subarray(at, at + size), written);
      at += size;
      written += size;
      continue;
    }
    if (type === 3) throw new InflateError("A block has an unknown type.");

    let literalBits = 0;
    let distanceBits = 0;
    if (type === 1) {
      lengths.fill(8, 0, 144);
      lengths.fill(9, 144, 256);
      lengths.fill(7, 256, 280);
      lengths.fill(8, 280, 288);
      lengths.fill(5, 288, 320);
      literalBits = buildTable(0, 288, literalTable, MAXIMUM_BITS, true);
      distanceBits = buildTable(288, 32, distanceTable, MAXIMUM_BITS, true);
    } else {
      if (held < 16) {
        bits |= ((from[at] as number) | ((from[at + 1] as number) << 8)) << held;
        at += 2;
        held += 16;
      }
      const literalCount = (bits & 31) + 257;
      const distanceCount = ((bits >>> 5) & 31) + 1;
      const codeLengthCount = ((bits >>> 10) & 15) + 4;
      bits >>>= 14;
      held -= 14;
      if (literalCount > 286 || distanceCount > 30) {
        throw new InflateError("A block names too many symbols.");
      }
      lengths.fill(0, 0, 19);
      for (let index = 0; index < codeLengthCount; index += 1) {
        if (held < 3) {
          bits |= ((from[at] as number) | ((from[at + 1] as number) << 8)) << held;
          at += 2;
          held += 16;
        }
        lengths[CODE_LENGTH_ORDER[index] as number] = bits & 7;
        bits >>>= 3;
        held -= 3;
      }
      const codeBits = buildTable(0, 19, codeLengthTable, 7, false);
      if (codeBits === 0) throw new InflateError("A block has no code lengths.");
      const codeMask = (1 << codeBits) - 1;
      const total = literalCount + distanceCount;
      let filled = 0;
      let last = 0;
      while (filled < total) {
        if (held < 16) {
          bits |= ((from[at] as number) | ((from[at + 1] as number) << 8)) << held;
          at += 2;
          held += 16;
        }
        const entry = codeLengthTable[bits & codeMask] as number;
        const used = entry & 15;
        if (used === 0) throw new InflateError("A code length is not in its code.");
        bits >>>= used;
        held -= used;
        const symbol = entry >>> 4;
        if (symbol < 16) {
          last = symbol;
          lengths[filled] = symbol;
          filled += 1;
          continue;
        }
        let repeat = 0;
        let value = 0;
        if (symbol === 16) {
          if (filled === 0) throw new InflateError("A repeat has nothing to repeat.");
          repeat = 3 + (bits & 3);
          bits >>>= 2;
          held -= 2;
          value = last;
        } else if (symbol === 17) {
          repeat = 3 + (bits & 7);
          bits >>>= 3;
          held -= 3;
          last = 0;
        } else {
          repeat = 11 + (bits & 127);
          bits >>>= 7;
          held -= 7;
          last = 0;
        }
        if (filled + repeat > total) throw new InflateError("A block has too many code lengths.");
        lengths.fill(value, filled, filled + repeat);
        filled += repeat;
      }
      // The distance lengths move clear of the literal ones, which may be fewer than their space.
      lengths.copyWithin(288, literalCount, total);
      lengths.fill(0, literalCount, 288);
      lengths.fill(0, 288 + distanceCount, 320);
      if (lengths[256] === 0) throw new InflateError("A block has no way to end.");
      literalBits = buildTable(0, 288, literalTable, MAXIMUM_BITS, true);
      distanceBits = buildTable(288, 32, distanceTable, MAXIMUM_BITS, true);
    }
    if (at - (held >>> 3) > sourceSize) throw new InflateError("The data ends early.");

    const literalMask = (1 << literalBits) - 1;
    const distanceMask = (1 << distanceBits) - 1;
    for (;;) {
      if (held < 16) {
        bits |= ((from[at] as number) | ((from[at + 1] as number) << 8)) << held;
        at += 2;
        held += 16;
      }
      const entry = literalTable[bits & literalMask] as number;
      const used = entry & 15;
      if (used === 0) throw new InflateError("A symbol is not in its code.");
      bits >>>= used;
      held -= used;
      const symbol = entry >>> 4;
      if (symbol < 256) {
        if (written >= limit) {
          if (!start) throw new InflateError("The data is longer than expected.");
          return limit;
        }
        target[written] = symbol;
        written += 1;
        continue;
      }
      if (symbol === 256) break;
      const lengthSymbol = symbol - 257;
      if (lengthSymbol > 28) throw new InflateError("A match has an unknown length.");
      if (held < 16) {
        bits |= ((from[at] as number) | ((from[at + 1] as number) << 8)) << held;
        at += 2;
        held += 16;
      }
      const lengthExtra = LENGTH_EXTRA[lengthSymbol] as number;
      const length = (LENGTH_BASE[lengthSymbol] as number) + (bits & ((1 << lengthExtra) - 1));
      bits >>>= lengthExtra;
      held -= lengthExtra;
      if (held < 16) {
        bits |= ((from[at] as number) | ((from[at + 1] as number) << 8)) << held;
        at += 2;
        held += 16;
      }
      const distanceEntry = distanceBits === 0 ? 0 : (distanceTable[bits & distanceMask] as number);
      const distanceUsed = distanceEntry & 15;
      if (distanceUsed === 0) throw new InflateError("A distance is not in its code.");
      bits >>>= distanceUsed;
      held -= distanceUsed;
      const distanceSymbol = distanceEntry >>> 4;
      if (distanceSymbol > 29) throw new InflateError("A match has an unknown distance.");
      if (held < 16) {
        bits |= ((from[at] as number) | ((from[at + 1] as number) << 8)) << held;
        at += 2;
        held += 16;
      }
      const distanceExtra = DISTANCE_EXTRA[distanceSymbol] as number;
      const distance =
        (DISTANCE_BASE[distanceSymbol] as number) + (bits & ((1 << distanceExtra) - 1));
      bits >>>= distanceExtra;
      held -= distanceExtra;
      if (distance > written) throw new InflateError("A match reaches before the start.");
      const end = written + length;
      if (end > limit) {
        if (!start) throw new InflateError("The data is longer than expected.");
        for (; written < limit; written += 1)
          target[written] = target[written - distance] as number;
        return limit;
      }

      if (distance >= length) {
        if (length < SHORT_COPY) {
          for (let source = written - distance; written < end; written += 1, source += 1) {
            target[written] = target[source] as number;
          }
        } else {
          target.copyWithin(written, written - distance, written - distance + length);
          written = end;
        }
      } else if (distance === 4 && words !== null && length >= SHORT_COPY) {
        // One pixel repeated. Bytes up to the next whole pixel, then whole pixels, then the rest.
        while ((written & 3) !== 0) {
          target[written] = target[written - 4] as number;
          written += 1;
        }
        const first = written >>> 2;
        const whole = (end - written) >>> 2;
        words.fill(words[first - 1] as number, first, first + whole);
        written += whole * 4;
        for (; written < end; written += 1) target[written] = target[written - 4] as number;
      } else if (distance === 1 && length >= SHORT_COPY) {
        target.fill(target[written - 1] as number, written, end);
        written = end;
      } else {
        for (let source = written - distance; written < end; written += 1, source += 1) {
          target[written] = target[source] as number;
        }
      }
    }
    if (at - (held >>> 3) > sourceSize) throw new InflateError("The data ends early.");
  }
  if (finalFrom === written && finalAt % 8 === 0) joinable = finalAt >>> 3;
  return written;
}
