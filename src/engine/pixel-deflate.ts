/**
 * A DEFLATE encoder for pixels. What it writes is ordinary raw DEFLATE that any inflater reads, so
 * nothing about a saved painting or a file changes except how long it took to write.
 *
 * A general encoder looks at every byte. This one looks at whole pixels: a run of one color is found
 * by comparing 32-bit words and costs nothing per byte, which is most of a flat-shaded tile, and
 * repeats are looked up one pixel at a time rather than one byte at a time.
 *
 * Everything written here ends on a byte boundary with no final block, so pieces compressed apart
 * can be laid end to end as one stream (`joinDeflate`). No piece ever refers back past its own
 * start, which is what makes that sound.
 */

const LENGTH_BASE = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131,
  163, 195, 227, 258,
];
const LENGTH_EXTRA = [
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
];
const DISTANCE_BASE = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049,
  3073, 4097, 6145, 8193, 12289, 16385, 24577,
];
const DISTANCE_EXTRA = [
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
];
/** The order DEFLATE sends the lengths of its code-length code in. */
const CODE_LENGTH_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

const MAXIMUM_MATCH = 258;
const MAXIMUM_DISTANCE = 32768;
const END_OF_BLOCK = 256;
const LITERAL_SYMBOLS = 286;
const DISTANCE_SYMBOLS = 30;
const STORED_LIMIT = 65535;
/**
 * The longest codes written. DEFLATE allows fifteen bits, but an inflater's lookup table doubles
 * with each one, and stopping here costs a hundredth of a percent in size.
 */
const LITERAL_BITS = 11;
const DISTANCE_BITS = 9;

/** The length symbol, counted from 257, for each match length. */
const LENGTH_SYMBOL = new Uint8Array(MAXIMUM_MATCH + 1);
for (let symbol = 0; symbol < 28; symbol += 1) {
  const base = LENGTH_BASE[symbol] as number;
  const span = 1 << (LENGTH_EXTRA[symbol] as number);
  for (let length = base; length < base + span && length < MAXIMUM_MATCH; length += 1) {
    LENGTH_SYMBOL[length] = symbol;
  }
}
LENGTH_SYMBOL[MAXIMUM_MATCH] = 28;

const DISTANCE_SYMBOL = new Uint8Array(MAXIMUM_DISTANCE + 1);
for (let symbol = 0; symbol < DISTANCE_SYMBOLS; symbol += 1) {
  const base = DISTANCE_BASE[symbol] as number;
  const span = 1 << (DISTANCE_EXTRA[symbol] as number);
  for (let distance = base; distance < base + span; distance += 1) {
    DISTANCE_SYMBOL[distance] = symbol;
  }
}

/** A block ends once it holds this many matches or loose bytes, so its code fits what it covers. */
const BLOCK_TOKENS = 8192;
const BLOCK_LITERALS = 24576;
const HASH_BITS = 15;
const HASH_SHIFT = 32 - HASH_BITS;
const WINDOW_MASK = MAXIMUM_DISTANCE - 1;
/** How many earlier places are tried for a match, and the length that ends the search early. */
const CHAIN = 4;
const NICE = 32;
/** Every byte of a match is remembered up to this length, so later matches can begin inside it. */
const INSERT_LIMIT = 16;
// Scratch space. Encoding never overlaps with itself, so one set is enough.
/** Where each hash was last seen, and where the one before that was, as positions plus `epoch`. */
const head = new Int32Array(1 << HASH_BITS);
const previous = new Int32Array(MAXIMUM_DISTANCE);
/** Added to every stored position, so what an earlier call left behind reads as empty. */
let epoch = 1;
/** Triples of literal bytes, match bytes, and match distance. */
const tokens = new Int32Array((BLOCK_TOKENS + 2) * 3);
const literalCounts = new Uint32Array(LITERAL_SYMBOLS);
const distanceCounts = new Uint32Array(DISTANCE_SYMBOLS);
const codeLengthCounts = new Uint32Array(19);
const literalLengths = new Uint8Array(LITERAL_SYMBOLS);
const distanceLengths = new Uint8Array(DISTANCE_SYMBOLS);
const codeLengthLengths = new Uint8Array(19);
const literalCodes = new Uint16Array(LITERAL_SYMBOLS);
const distanceCodes = new Uint16Array(DISTANCE_SYMBOLS);
const codeLengthCodes = new Uint16Array(19);
/** The lengths of both codes as DEFLATE sends them: a symbol, then its extra bits. */
const packedLengths = new Uint8Array((LITERAL_SYMBOLS + DISTANCE_SYMBOLS) * 2);
const sorted = new Float64Array(LITERAL_SYMBOLS);
const weights = new Float64Array(LITERAL_SYMBOLS * 2);
const parents = new Int32Array(LITERAL_SYMBOLS * 2);
const depths = new Int32Array(LITERAL_SYMBOLS * 2);
const lengthCounts = new Int32Array(64);
const nextCode = new Int32Array(17);

let output = new Uint8Array(512 * 1024);
let outputAt = 0;
let bitBuffer = 0;
let bitCount = 0;

function writeBits(value: number, count: number): void {
  bitBuffer |= value << bitCount;
  bitCount += count;
  if (bitCount >= 16) {
    output[outputAt] = bitBuffer;
    output[outputAt + 1] = bitBuffer >>> 8;
    outputAt += 2;
    bitBuffer >>>= 16;
    bitCount -= 16;
  }
}

/** Finishes the byte being written. The padding is zero bits. */
function alignToByte(): void {
  while (bitCount > 0) {
    output[outputAt] = bitBuffer;
    outputAt += 1;
    bitBuffer >>>= 8;
    bitCount -= 8;
  }
  bitBuffer = 0;
  bitCount = 0;
}

/**
 * Gives each symbol in use a code length no longer than `limit`, shortest for the most frequent.
 * Returns how many symbols are in use. One symbol alone gets a one-bit code.
 */
function buildLengths(
  counts: Uint32Array,
  symbols: number,
  limit: number,
  lengths: Uint8Array,
): number {
  let used = 0;
  for (let symbol = 0; symbol < symbols; symbol += 1) {
    lengths[symbol] = 0;
    const count = counts[symbol] as number;
    // Sorting by count and then symbol makes the result the same on every engine.
    if (count > 0) sorted[used++] = count * 512 + symbol;
  }
  if (used === 0) return 0;
  if (used === 1) {
    lengths[(sorted[0] as number) % 512] = 1;
    return 1;
  }
  const order = sorted.subarray(0, used).sort();
  for (let index = 0; index < used; index += 1) {
    weights[index] = Math.floor((order[index] as number) / 512);
  }
  // Leaves are already in order, and so are the nodes made from them, so the two lightest are
  // always at the front of one of those two lines.
  let leaf = 0;
  let node = used;
  let made = used;
  for (let step = 1; step < used; step += 1) {
    let weight = 0;
    for (let pick = 0; pick < 2; pick += 1) {
      const takeLeaf =
        leaf < used && (node >= made || (weights[leaf] as number) <= (weights[node] as number));
      const chosen = takeLeaf ? leaf++ : node++;
      weight += weights[chosen] as number;
      parents[chosen] = made;
    }
    weights[made] = weight;
    made += 1;
  }
  lengthCounts.fill(0);
  depths[made - 1] = 0;
  for (let index = made - 2; index >= 0; index -= 1) {
    const depth = (depths[parents[index] as number] as number) + 1;
    depths[index] = depth;
    if (index < used) lengthCounts[Math.min(depth, limit)] += 1;
  }
  // Codes cut short at the limit overfill the code space. Each pass frees one slot's worth, by
  // dropping a longest code and splitting the next shortest in two, until it fits exactly.
  let space = 0;
  for (let bits = 1; bits <= limit; bits += 1) {
    space += (lengthCounts[bits] as number) << (limit - bits);
  }
  while (space > 1 << limit) {
    lengthCounts[limit] -= 1;
    for (let bits = limit - 1; bits > 0; bits -= 1) {
      if ((lengthCounts[bits] as number) > 0) {
        lengthCounts[bits] -= 1;
        lengthCounts[bits + 1] += 2;
        break;
      }
    }
    space -= 1;
  }
  let index = 0;
  for (let bits = limit; bits >= 1; bits -= 1) {
    for (let count = lengthCounts[bits] as number; count > 0; count -= 1) {
      lengths[(order[index] as number) % 512] = bits;
      index += 1;
    }
  }
  return used;
}

/** Turns code lengths into the codes themselves, bit-reversed, since DEFLATE sends them that way. */
function buildCodes(lengths: Uint8Array, symbols: number, codes: Uint16Array): void {
  lengthCounts.fill(0, 0, 17);
  for (let symbol = 0; symbol < symbols; symbol += 1) {
    lengthCounts[lengths[symbol] as number] += 1;
  }
  lengthCounts[0] = 0;
  let code = 0;
  for (let bits = 1; bits <= 15; bits += 1) {
    code = (code + (lengthCounts[bits - 1] as number)) << 1;
    nextCode[bits] = code;
  }
  for (let symbol = 0; symbol < symbols; symbol += 1) {
    const length = lengths[symbol] as number;
    if (length === 0) continue;
    let forward = nextCode[length] as number;
    nextCode[length] = forward + 1;
    let reversed = 0;
    for (let bit = 0; bit < length; bit += 1) {
      reversed = (reversed << 1) | (forward & 1);
      forward >>= 1;
    }
    codes[symbol] = reversed;
  }
}

/** Run-length codes a list of code lengths, counting the symbols it uses. Returns the new end. */
function packLengths(lengths: Uint8Array, count: number, at: number): number {
  let index = 0;
  while (index < count) {
    const value = lengths[index] as number;
    let run = 1;
    while (index + run < count && lengths[index + run] === value) run += 1;
    index += run;
    if (value === 0) {
      while (run >= 11) {
        const taken = Math.min(run, 138);
        packedLengths[at++] = 18;
        packedLengths[at++] = taken - 11;
        codeLengthCounts[18] += 1;
        run -= taken;
      }
      if (run >= 3) {
        packedLengths[at++] = 17;
        packedLengths[at++] = run - 3;
        codeLengthCounts[17] += 1;
        run = 0;
      }
    } else {
      packedLengths[at++] = value;
      packedLengths[at++] = 0;
      codeLengthCounts[value] += 1;
      run -= 1;
      while (run >= 3) {
        const taken = Math.min(run, 6);
        packedLengths[at++] = 16;
        packedLengths[at++] = taken - 3;
        codeLengthCounts[16] += 1;
        run -= taken;
      }
    }
    for (; run > 0; run -= 1) {
      packedLengths[at++] = value;
      packedLengths[at++] = 0;
      codeLengthCounts[value] += 1;
    }
  }
  return at;
}

/** Counts a match as the symbols it will be written as, and returns their extra bits. */
function countMatch(bytes: number, distance: number): number {
  const distanceSymbol = DISTANCE_SYMBOL[distance] as number;
  let extra = 0;
  let pieces = 0;
  let rest = bytes;
  // One or two bytes cannot be a match, so the piece before them gives up three.
  while (rest > MAXIMUM_MATCH) {
    const piece = rest - MAXIMUM_MATCH < 3 ? rest - 3 : MAXIMUM_MATCH;
    const symbol = LENGTH_SYMBOL[piece] as number;
    literalCounts[257 + symbol] += 1;
    extra += LENGTH_EXTRA[symbol] as number;
    rest -= piece;
    pieces += 1;
  }
  const symbol = LENGTH_SYMBOL[rest] as number;
  literalCounts[257 + symbol] += 1;
  extra += LENGTH_EXTRA[symbol] as number;
  pieces += 1;
  distanceCounts[distanceSymbol] += pieces;
  return extra + pieces * (DISTANCE_EXTRA[distanceSymbol] as number);
}

/** Where the last stored block's length is written and where its bytes end, so it can be added to. */
let storedLengthAt = -1;
let storedEnd = -1;

function writeStored(bytes: Uint8Array, start: number, end: number): void {
  let at = start;
  // Stretches of noise arrive a block at a time. Each joins the stored block before it while there
  // is room, since every new one costs five bytes.
  if (storedEnd === outputAt && bitCount === 0 && storedLengthAt >= 0) {
    const held = (output[storedLengthAt] as number) | ((output[storedLengthAt + 1] as number) << 8);
    const added = Math.min(STORED_LIMIT - held, end - at);
    const size = held + added;
    output[storedLengthAt] = size;
    output[storedLengthAt + 1] = size >>> 8;
    output[storedLengthAt + 2] = ~size;
    output[storedLengthAt + 3] = ~size >>> 8;
    output.set(bytes.subarray(at, at + added), outputAt);
    outputAt += added;
    at += added;
  }
  for (; at < end; at += STORED_LIMIT) {
    const size = Math.min(STORED_LIMIT, end - at);
    writeBits(0, 3);
    alignToByte();
    storedLengthAt = outputAt;
    output[outputAt] = size;
    output[outputAt + 1] = size >>> 8;
    output[outputAt + 2] = ~size;
    output[outputAt + 3] = ~size >>> 8;
    output.set(bytes.subarray(at, at + size), outputAt + 4);
    outputAt += 4 + size;
  }
  storedEnd = outputAt;
}

/** Writes one block from the tokens gathered for `bytes[start, end)`. */
function writeBlock(
  bytes: Uint8Array,
  start: number,
  end: number,
  tokenCount: number,
  extraBits: number,
): void {
  literalCounts[END_OF_BLOCK] = 1;
  buildLengths(literalCounts, LITERAL_SYMBOLS, LITERAL_BITS, literalLengths);
  buildLengths(distanceCounts, DISTANCE_SYMBOLS, DISTANCE_BITS, distanceLengths);
  let literalCount = LITERAL_SYMBOLS;
  while (literalCount > 257 && literalLengths[literalCount - 1] === 0) literalCount -= 1;
  let distanceCount = DISTANCE_SYMBOLS;
  while (distanceCount > 1 && distanceLengths[distanceCount - 1] === 0) distanceCount -= 1;

  codeLengthCounts.fill(0);
  // The two lists are packed apart, as every other encoder does, though a run could span them.
  const packedEnd = packLengths(
    distanceLengths,
    distanceCount,
    packLengths(literalLengths, literalCount, 0),
  );
  if (buildLengths(codeLengthCounts, 19, 7, codeLengthLengths) === 1) {
    // A code with a single one-bit symbol is incomplete, which strict inflaters refuse here.
    codeLengthLengths[codeLengthLengths[0] === 0 ? 0 : 18] = 1;
  }
  let codeLengthCount = 19;
  while (
    codeLengthCount > 4 &&
    codeLengthLengths[CODE_LENGTH_ORDER[codeLengthCount - 1] as number] === 0
  ) {
    codeLengthCount -= 1;
  }

  let size = 3 + 14 + 3 * codeLengthCount + extraBits;
  for (let symbol = 0; symbol < 19; symbol += 1) {
    size += (codeLengthCounts[symbol] as number) * (codeLengthLengths[symbol] as number);
  }
  size +=
    2 * (codeLengthCounts[16] as number) +
    3 * (codeLengthCounts[17] as number) +
    7 * (codeLengthCounts[18] as number);
  for (let symbol = 0; symbol < LITERAL_SYMBOLS; symbol += 1) {
    size += (literalCounts[symbol] as number) * (literalLengths[symbol] as number);
  }
  for (let symbol = 0; symbol < DISTANCE_SYMBOLS; symbol += 1) {
    size += (distanceCounts[symbol] as number) * (distanceLengths[symbol] as number);
  }
  // Noise does not compress, and stored as it is, it also reads back fastest.
  const storedBlocks = Math.ceil((end - start) / STORED_LIMIT);
  if (size >= (end - start + storedBlocks * 5) * 8) {
    writeStored(bytes, start, end);
    return;
  }

  buildCodes(literalLengths, LITERAL_SYMBOLS, literalCodes);
  buildCodes(distanceLengths, DISTANCE_SYMBOLS, distanceCodes);
  buildCodes(codeLengthLengths, 19, codeLengthCodes);
  writeBits(0b100, 3);
  writeBits(literalCount - 257, 5);
  writeBits(distanceCount - 1, 5);
  writeBits(codeLengthCount - 4, 4);
  for (let index = 0; index < codeLengthCount; index += 1) {
    writeBits(codeLengthLengths[CODE_LENGTH_ORDER[index] as number] as number, 3);
  }
  for (let at = 0; at < packedEnd; at += 2) {
    const symbol = packedLengths[at] as number;
    writeBits(codeLengthCodes[symbol] as number, codeLengthLengths[symbol] as number);
    if (symbol === 16) writeBits(packedLengths[at + 1] as number, 2);
    else if (symbol === 17) writeBits(packedLengths[at + 1] as number, 3);
    else if (symbol === 18) writeBits(packedLengths[at + 1] as number, 7);
  }

  // The bit writer is kept in locals here, because this loop is where the time goes.
  const out = output;
  let at = outputAt;
  let buffer = bitBuffer;
  let held = bitCount;
  let position = start;
  for (let token = 0; token < tokenCount; token += 3) {
    const literalEnd = position + (tokens[token] as number);
    for (; position < literalEnd; position += 1) {
      const symbol = bytes[position] as number;
      buffer |= (literalCodes[symbol] as number) << held;
      held += literalLengths[symbol] as number;
      if (held >= 16) {
        out[at] = buffer;
        out[at + 1] = buffer >>> 8;
        at += 2;
        buffer >>>= 16;
        held -= 16;
      }
    }
    let rest = tokens[token + 1] as number;
    if (rest === 0) continue;
    position += rest;
    const distance = tokens[token + 2] as number;
    const distanceSymbol = DISTANCE_SYMBOL[distance] as number;
    const distanceCode = distanceCodes[distanceSymbol] as number;
    const distanceLength = distanceLengths[distanceSymbol] as number;
    const distanceExtra = DISTANCE_EXTRA[distanceSymbol] as number;
    const distanceRest = distance - (DISTANCE_BASE[distanceSymbol] as number);
    while (rest > 0) {
      const piece =
        rest <= MAXIMUM_MATCH ? rest : rest - MAXIMUM_MATCH < 3 ? rest - 3 : MAXIMUM_MATCH;
      rest -= piece;
      const symbol = LENGTH_SYMBOL[piece] as number;
      buffer |= (literalCodes[257 + symbol] as number) << held;
      held += literalLengths[257 + symbol] as number;
      if (held >= 16) {
        out[at] = buffer;
        out[at + 1] = buffer >>> 8;
        at += 2;
        buffer >>>= 16;
        held -= 16;
      }
      const lengthExtra = LENGTH_EXTRA[symbol] as number;
      if (lengthExtra > 0) {
        buffer |= (piece - (LENGTH_BASE[symbol] as number)) << held;
        held += lengthExtra;
        if (held >= 16) {
          out[at] = buffer;
          out[at + 1] = buffer >>> 8;
          at += 2;
          buffer >>>= 16;
          held -= 16;
        }
      }
      buffer |= distanceCode << held;
      held += distanceLength;
      if (held >= 16) {
        out[at] = buffer;
        out[at + 1] = buffer >>> 8;
        at += 2;
        buffer >>>= 16;
        held -= 16;
      }
      if (distanceExtra > 0) {
        buffer |= distanceRest << held;
        held += distanceExtra;
        if (held >= 16) {
          out[at] = buffer;
          out[at + 1] = buffer >>> 8;
          at += 2;
          buffer >>>= 16;
          held -= 16;
        }
      }
    }
  }
  outputAt = at;
  bitBuffer = buffer;
  bitCount = held;
  writeBits(literalCodes[END_OF_BLOCK] as number, literalLengths[END_OF_BLOCK] as number);
}

/**
 * Compresses pixels, or any bytes, into DEFLATE blocks that end on a byte boundary and are not
 * final. `joinDeflate` in `tile-codec.ts` makes a complete stream of one of these, or of several.
 */
export function deflatePixels(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const size = bytes.length;
  const pixelCount = size >>> 2;
  // Comparing whole pixels needs them to start on a four-byte boundary, which tiles always do.
  const aligned = bytes.byteOffset % 4 === 0 ? bytes : bytes.slice();
  const pixels = new Uint32Array(aligned.buffer, aligned.byteOffset, pixelCount);
  // Room for every block stored as it is, which is the most a block is ever allowed to take.
  const needed = size + (Math.ceil(size / BLOCK_LITERALS) + 1) * 16 + 64;
  if (output.length < needed) output = new Uint8Array(needed);
  outputAt = 0;
  bitBuffer = 0;
  bitCount = 0;
  storedLengthAt = -1;
  storedEnd = -1;
  if (epoch > 0x3fffffff - size) {
    head.fill(0);
    previous.fill(0);
    epoch = 1;
  }
  const base = epoch;
  epoch += size + MAXIMUM_DISTANCE;
  /** The last place a three-byte hash can be taken. */
  const hashEnd = size - 2;

  let at = 0;
  while (at < size) {
    const blockStart = at;
    literalCounts.fill(0);
    distanceCounts.fill(0);
    let tokenCount = 0;
    let extraBits = 0;
    let literals = 0;
    let pending = at;
    while (at < size) {
      if (tokenCount >= BLOCK_TOKENS * 3 || literals + (at - pending) >= BLOCK_LITERALS) break;
      let matched = 0;
      let distance = 0;
      if (at >= 4 && at + 4 <= size) {
        // A run of one color is found a whole pixel at a time, and nothing in it is remembered.
        if ((at & 3) === 0) {
          const index = at >>> 2;
          const pixel = pixels[index] as number;
          if (pixel === pixels[index - 1]) {
            let end = index + 1;
            while (end < pixelCount && pixels[end] === pixel) end += 1;
            matched = (end - index) * 4;
            distance = 4;
          }
        } else if (
          bytes[at] === bytes[at - 4] &&
          bytes[at + 1] === bytes[at - 3] &&
          bytes[at + 2] === bytes[at - 2] &&
          bytes[at + 3] === bytes[at - 1]
        ) {
          // The same, begun partway through a pixel: bytes up to the next whole one, then pixels.
          let end = at + 4;
          while ((end & 3) !== 0 && end < size && bytes[end] === bytes[end - 4]) end += 1;
          if ((end & 3) === 0) {
            let index = end >>> 2;
            while (index < pixelCount && pixels[index] === pixels[index - 1]) index += 1;
            end = index * 4;
          }
          matched = end - at;
          distance = 4;
        }
      }
      if (matched === 0) {
        if (at >= hashEnd) {
          at += 1;
          continue;
        }
        const first = bytes[at] as number;
        const slot =
          Math.imul(
            first | ((bytes[at + 1] as number) << 8) | ((bytes[at + 2] as number) << 16),
            0x9e3779b1,
          ) >>> HASH_SHIFT;
        let stored = head[slot] as number;
        previous[at & WINDOW_MASK] = stored;
        head[slot] = base + at;
        const floor = base + Math.max(0, at - MAXIMUM_DISTANCE);
        // No longer than one match, so that a run beginning partway along is found as a run.
        const room = Math.min(size - at, MAXIMUM_MATCH);
        let best = 2;
        for (let tries = CHAIN; tries > 0 && stored >= floor; tries -= 1) {
          const candidate = stored - base;
          if (bytes[candidate + best] === bytes[at + best] && bytes[candidate] === first) {
            let length = 1;
            while (length < room && bytes[candidate + length] === bytes[at + length]) length += 1;
            if (length > best) {
              best = length;
              distance = at - candidate;
              if (length >= NICE) break;
            }
          }
          const older = previous[candidate & WINDOW_MASK] as number;
          if (older >= stored) break;
          stored = older;
        }
        if (best < 3) {
          at += 1;
          continue;
        }
        matched = best;
        const insertEnd = Math.min(at + Math.min(matched, INSERT_LIMIT), hashEnd);
        for (let inside = at + 1; inside < insertEnd; inside += 1) {
          const inner =
            Math.imul(
              (bytes[inside] as number) |
                ((bytes[inside + 1] as number) << 8) |
                ((bytes[inside + 2] as number) << 16),
              0x9e3779b1,
            ) >>> HASH_SHIFT;
          previous[inside & WINDOW_MASK] = head[inner] as number;
          head[inner] = base + inside;
        }
      }
      for (let byte = pending; byte < at; byte += 1) {
        literalCounts[bytes[byte] as number] += 1;
      }
      literals += at - pending;
      tokens[tokenCount] = at - pending;
      tokens[tokenCount + 1] = matched;
      tokens[tokenCount + 2] = distance;
      tokenCount += 3;
      extraBits += countMatch(matched, distance);
      at += matched;
      pending = at;
    }
    if (pending < at) {
      for (let byte = pending; byte < at; byte += 1) {
        literalCounts[bytes[byte] as number] += 1;
      }
      tokens[tokenCount] = at - pending;
      tokens[tokenCount + 1] = 0;
      tokens[tokenCount + 2] = 0;
      tokenCount += 3;
    }
    writeBlock(bytes, blockStart, at, tokenCount, extraBits);
  }
  if (bitCount >= 8) {
    output[outputAt] = bitBuffer;
    outputAt += 1;
    bitBuffer >>>= 8;
    bitCount -= 8;
  }
  if (bitCount > 0) {
    // An empty stored block is the only thing in DEFLATE that pads to a whole byte.
    writeBits(0, 3);
    alignToByte();
    output[outputAt] = 0;
    output[outputAt + 1] = 0;
    output[outputAt + 2] = 0xff;
    output[outputAt + 3] = 0xff;
    outputAt += 4;
  }
  return output.slice(0, outputAt);
}
