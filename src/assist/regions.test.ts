import { describe, expect, it } from "vitest";

import {
  assertCompatibleResult,
  buildModelImage,
  buildProposalPixels,
  featherMask,
  IncompatibleResultError,
  MODEL_IMAGE_SIZE,
  fitsLocalCrop,
  planCrop,
  planViewCrop,
  changeMask,
  removeTint,
} from "./regions";

/** Fills an image with a function of position, so misplacement shows up as a wrong color. */
function gradient(width: number, height: number, side = width) {
  const image = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 4;
      image[offset] = (x / side) * 255;
      image[offset + 1] = (y / side) * 255;
      image[offset + 3] = 255;
    }
  }
  return image;
}

describe("planCrop", () => {
  it("keeps the edit area inside the context and the document", () => {
    for (const [x, y] of [
      [0, 0],
      [2000, 2000],
      [1000, 0],
      [0, 1000],
      [1000, 1000],
    ]) {
      const { edit, context } = planCrop(
        { x: x as number, y: y as number, width: 40, height: 40 },
        2048,
        2048,
      );
      expect(edit.x).toBeGreaterThanOrEqual(0);
      expect(edit.y).toBeGreaterThanOrEqual(0);
      expect(edit.x + edit.width).toBeLessThanOrEqual(2048);
      expect(edit.y + edit.height).toBeLessThanOrEqual(2048);
      expect(edit.x).toBeGreaterThanOrEqual(context.x);
      expect(edit.y).toBeGreaterThanOrEqual(context.y);
      expect(edit.x + edit.width).toBeLessThanOrEqual(context.x + context.width);
      expect(edit.y + edit.height).toBeLessThanOrEqual(context.y + context.height);
    }
  });

  it("shifts rather than pads when the document is big enough", () => {
    const mapping = planCrop({ x: 0, y: 0, width: 40, height: 40 }, 2048, 2048);
    expect(mapping.context).toEqual({ x: 0, y: 0, width: mapping.side, height: mapping.side });
    expect(mapping.padLeft).toBe(0);
    expect(mapping.padTop).toBe(0);
  });

  it("pads only the axis a small document cannot fill", () => {
    const mapping = planCrop({ x: 100, y: 800, width: 40, height: 40 }, 300, 2048);
    expect(mapping.context.width).toBe(300);
    expect(mapping.context.height).toBe(mapping.side);
    expect(mapping.padLeft).toBe(Math.floor((mapping.side - 300) / 2));
    expect(mapping.padTop).toBe(0);
  });

  it("limits how much a request can change", () => {
    const { edit } = planCrop({ x: 0, y: 0, width: 2048, height: 2048 }, 2048, 2048);
    expect(edit.width).toBeLessThanOrEqual(1024);
    expect(edit.height).toBeLessThanOrEqual(1024);
  });
});

describe("the round trip through a model", () => {
  /** Stands in for a model that returns its input exactly. */
  function roundTrip(
    marks: { x: number; y: number },
    documentWidth: number,
    documentHeight: number,
    resultSize = MODEL_IMAGE_SIZE,
  ) {
    const mapping = planCrop({ ...marks, width: 40, height: 40 }, documentWidth, documentHeight);
    const { context, edit } = mapping;
    const document = gradient(
      documentWidth,
      documentHeight,
      Math.max(documentWidth, documentHeight),
    );
    const contextPixels = new Uint8ClampedArray(context.width * context.height * 4);
    for (let y = 0; y < context.height; y += 1) {
      const start = ((y + context.y) * documentWidth + context.x) * 4;
      contextPixels.set(document.subarray(start, start + context.width * 4), y * context.width * 4);
    }
    const sent = buildModelImage(contextPixels, mapping);
    expect(sent.length).toBe(MODEL_IMAGE_SIZE * MODEL_IMAGE_SIZE * 4);
    const answer =
      resultSize === MODEL_IMAGE_SIZE ? sent : gradientFromSent(sent, MODEL_IMAGE_SIZE, resultSize);
    const proposal = buildProposalPixels(
      answer,
      resultSize,
      resultSize,
      mapping,
      documentWidth,
      documentHeight,
    );

    // Every fully opaque proposal pixel must match the document pixel at the same location.
    let compared = 0;
    for (let y = 0; y < edit.height; y += 1) {
      for (let x = 0; x < edit.width; x += 1) {
        const at = (y * edit.width + x) * 4;
        if (proposal[at + 3] !== 255) continue;
        const source = ((y + edit.y) * documentWidth + x + edit.x) * 4;
        expect(
          Math.abs((proposal[at] as number) - (document[source] as number)),
        ).toBeLessThanOrEqual(4);
        expect(
          Math.abs((proposal[at + 1] as number) - (document[source + 1] as number)),
        ).toBeLessThanOrEqual(4);
        compared += 1;
      }
    }
    expect(compared).toBeGreaterThan(0);
  }

  function gradientFromSent(sent: Uint8ClampedArray, size: number, resultSize: number) {
    const answer = new Uint8ClampedArray(resultSize * resultSize * 4);
    for (let y = 0; y < resultSize; y += 1) {
      for (let x = 0; x < resultSize; x += 1) {
        const from =
          (Math.floor(((y + 0.5) * size) / resultSize) * size +
            Math.floor(((x + 0.5) * size) / resultSize)) *
          4;
        const to = (y * resultSize + x) * 4;
        answer.set(sent.subarray(from, from + 4), to);
      }
    }
    return answer;
  }

  it("lands in the same place in the middle of the canvas", () =>
    roundTrip({ x: 1000, y: 700 }, 2048, 2048));
  it("lands in the same place at a corner", () => roundTrip({ x: 0, y: 0 }, 2048, 2048));
  it("lands in the same place at the far corner", () =>
    roundTrip({ x: 2000, y: 2000 }, 2048, 2048));
  it("removes padding on a narrow document", () => roundTrip({ x: 100, y: 800 }, 300, 2048));
  it("removes padding on a small document", () => roundTrip({ x: 100, y: 100 }, 300, 300));
  it("accepts a different result resolution", () =>
    roundTrip({ x: 1000, y: 700 }, 2048, 2048, 768));
});

describe("results", () => {
  it("rejects a different framing instead of stretching it", () => {
    expect(() => assertCompatibleResult(1536, 1024)).toThrow(IncompatibleResultError);
    expect(() => assertCompatibleResult(1024, 1024)).not.toThrow();
    expect(() => assertCompatibleResult(1024, 1030)).not.toThrow();
    expect(() => assertCompatibleResult(64, 64)).toThrow(IncompatibleResultError);
  });

  it("flattens nothing outside the edit mask, whatever the model returned", () => {
    const mapping = planCrop({ x: 1000, y: 1000, width: 40, height: 40 }, 2048, 2048);
    const black = new Uint8ClampedArray(1024 * 1024 * 4);
    for (let index = 3; index < black.length; index += 4) black[index] = 255;
    const proposal = buildProposalPixels(black, 1024, 1024, mapping, 2048, 2048);
    expect(proposal.length).toBe(mapping.edit.width * mapping.edit.height * 4);
    expect(proposal[3]).toBeLessThan(5);
  });
});

describe("featherMask", () => {
  it("fades interior edges and is solid in the middle", () => {
    const edit = { x: 100, y: 100, width: 300, height: 300 };
    const mask = featherMask(edit, 2048, 2048);
    expect(mask[0]).toBeLessThan(0.02);
    expect(mask[150 * 300 + 150]).toBe(1);
  });

  it("does not fade along a canvas edge", () => {
    const edit = { x: 0, y: 0, width: 300, height: 300 };
    const mask = featherMask(edit, 2048, 2048);
    expect(mask[0]).toBe(1);
    expect(mask[150 * 300 + 299]).toBeLessThan(0.02);
  });
});

describe("removeTint", () => {
  function solid(red: number, green: number, blue: number, size = 200) {
    const image = new Uint8ClampedArray(size * size * 4);
    for (let at = 0; at < image.length; at += 4) {
      image[at] = red;
      image[at + 1] = green;
      image[at + 2] = blue;
      image[at + 3] = 255;
    }
    return image;
  }

  it("returns bare paper to white", () => {
    const pixels = solid(252, 251, 253);
    removeTint(pixels, solid(255, 255, 255), 200, 200);
    expect(Array.from(pixels.subarray(0, 3))).toEqual([255, 255, 255]);
  });

  it("leaves new marks in the middle in proportion", () => {
    const pixels = solid(250, 250, 250);
    const center = (100 * 200 + 100) * 4;
    pixels.set([40, 120, 60], center);
    removeTint(pixels, solid(255, 255, 255), 200, 200);
    expect(pixels[center + 1]).toBeGreaterThan(120);
    expect(pixels[center + 1]).toBeLessThan(126);
  });

  it("leaves a deliberately repainted border alone", () => {
    const pixels = solid(0, 180, 40);
    removeTint(pixels, solid(255, 255, 255), 200, 200);
    expect(Array.from(pixels.subarray(0, 3))).toEqual([0, 180, 40]);
  });
});

describe("planViewCrop", () => {
  it("covers a whole painting that fits on screen, so no edge can show a seam", () => {
    const mapping = planViewCrop({ x: -300, y: -40, width: 2600, height: 2100 }, 2048, 2048);
    expect(mapping.edit).toEqual({ x: 0, y: 0, width: 2048, height: 2048 });
    expect(mapping.context).toEqual(mapping.edit);
    expect(mapping.side).toBe(2048);
  });

  it("works on just what is on screen when zoomed in", () => {
    const { edit, side } = planViewCrop({ x: 800, y: 700, width: 600, height: 600 }, 2048, 2048);
    expect(edit).toEqual({ x: 800, y: 700, width: 600, height: 600 });
    expect(side).toBe(600);
  });

  it("gives a wide view the same height of painting around it", () => {
    const { edit } = planViewCrop({ x: 200, y: 900, width: 1000, height: 200 }, 2048, 2048);
    expect(edit).toEqual({ x: 200, y: 500, width: 1000, height: 1000 });
  });

  it("pads a painting that is not square", () => {
    const mapping = planViewCrop({ x: 0, y: 0, width: 1600, height: 900 }, 1600, 900);
    expect(mapping.edit).toEqual({ x: 0, y: 0, width: 1600, height: 900 });
    expect([mapping.side, mapping.padLeft, mapping.padTop]).toEqual([1600, 0, 350]);
  });
});

describe("planCrop", () => {
  it("stays close to small marks", () => {
    const marks = { x: 1000, y: 1000, width: 40, height: 40 };
    expect(planCrop(marks, 2048, 2048).edit.width).toBe(256);
    expect(fitsLocalCrop(marks)).toBe(true);
  });

  it("does not claim to fit marks a local crop would cut off", () => {
    expect(fitsLocalCrop({ x: 0, y: 0, width: 900, height: 300 })).toBe(false);
  });
});

describe("buildProposalPixels and transparency", () => {
  const size = 256;
  const mapping = {
    edit: { x: 0, y: 0, width: size, height: size },
    context: { x: 0, y: 0, width: size, height: size },
    side: size,
    modelSize: size,
    padLeft: 0,
    padTop: 0,
  };
  const blank = () => new Uint8ClampedArray(size * size * 4).fill(255);
  const alphaAt = (pixels: Uint8ClampedArray, x: number, y: number) =>
    pixels[(y * size + x) * 4 + 3];

  it("takes line art as ink alone, so the inside of a shape stays open", () => {
    const result = blank();
    for (let at = 0; at < size; at += 1) {
      for (const line of [20, 100]) {
        result.set([10, 10, 10, 255], (line * size + at) * 4);
        result.set([10, 10, 10, 255], (at * size + line) * 4);
      }
    }
    const pixels = buildProposalPixels(result, size, size, mapping, size, size, blank(), true);
    expect(alphaAt(pixels, 60, 60)).toBe(0);
    expect(alphaAt(pixels, 20, 60)).toBeGreaterThan(240);
  });

  it("uses the model's own edge when it returns one", () => {
    const result = blank();
    const alpha = new Uint8Array(size * size);
    for (let y = 30; y < 90; y += 1) {
      for (let x = 30; x < 90; x += 1) {
        // A white shirt, which only the model can tell from white paper.
        result.set([254, 254, 254, 255], (y * size + x) * 4);
        alpha[y * size + x] = 255;
      }
    }
    for (let y = 40; y < 50; y += 1) {
      for (let x = 40; x < 80; x += 1) result.set([200, 40, 40, 255], (y * size + x) * 4);
    }
    const pixels = buildProposalPixels(
      result,
      size,
      size,
      mapping,
      size,
      size,
      blank(),
      true,
      alpha,
    );
    expect(alphaAt(pixels, 60, 70)).toBe(255);
    expect(alphaAt(pixels, 5, 5)).toBe(0);
  });

  it("takes paper out around a painted subject", () => {
    const result = blank();
    for (let y = 30; y < 90; y += 1) {
      for (let x = 30; x < 90; x += 1) result.set([230, 180, 120, 255], (y * size + x) * 4);
    }
    const pixels = buildProposalPixels(result, size, size, mapping, size, size, blank(), true);
    expect(alphaAt(pixels, 60, 60)).toBe(255);
    expect(alphaAt(pixels, 5, 5)).toBe(0);
  });

  it("does not punch holes where a repaint agrees with the sketch under it", () => {
    const source = blank();
    const result = blank();
    for (let y = 20; y < 110; y += 1) {
      for (let x = 20; x < 110; x += 1) result.set([230, 180, 120, 255], (y * size + x) * 4);
      source.set([40, 40, 40, 255], (y * size + 60) * 4);
      result.set([40, 40, 40, 255], (y * size + 60) * 4);
    }
    const pixels = buildProposalPixels(result, size, size, mapping, size, size, source, true);
    expect(alphaAt(pixels, 60, 60)).toBe(255);
  });
});

describe("changeMask and color removal", () => {
  const size = 48;
  const image = (paint: (x: number, y: number) => readonly [number, number, number]) => {
    const pixels = new Uint8ClampedArray(size * size * 4);
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        pixels.set([...paint(x, y), 255], (y * size + x) * 4);
      }
    }
    return pixels;
  };
  const HAIR = [232, 196, 150] as const;
  const LINE = [120, 80, 60] as const;
  const RED = [240, 60, 60] as const;
  const hair = (x: number) => (x % 6 === 0 ? LINE : HAIR);

  it("catches a red scrawl painted over, even among dark lines", () => {
    const source = image((x, y) => (y >= 20 && y < 27 ? RED : hair(x)));
    const result = image((x) => hair(x));
    const mask = changeMask(result, source, size, size);
    expect(mask?.[23 * size + 24]).toBe(255);
  });

  it("leaves a dark line alone when the model only softened it", () => {
    const line = (x: number) => (x === 24 ? ([40, 40, 44] as const) : ([250, 250, 250] as const));
    const soft = (x: number) =>
      x === 24 ? ([120, 120, 124] as const) : ([250, 250, 250] as const);
    expect(changeMask(image(soft), image(line), size, size)).toBeNull();
  });
});

describe("buildProposalPixels with changesOnly", () => {
  it("keeps the painting exactly where the model only redrew it", () => {
    const mapping = {
      edit: { x: 0, y: 0, width: 256, height: 256 },
      context: { x: 0, y: 0, width: 256, height: 256 },
      side: 256,
      modelSize: 256,
      padLeft: 0,
      padTop: 0,
    };
    const source = new Uint8ClampedArray(256 * 256 * 4).fill(255);
    for (let y = 0; y < 60; y += 1) {
      for (let x = 0; x < 60; x += 1) source.set([200, 200, 200, 255], (y * 256 + x) * 4);
    }
    const result = source.slice();
    for (let y = 100; y < 150; y += 1) {
      for (let x = 100; x < 150; x += 1) result.set([200, 0, 0, 255], (y * 256 + x) * 4);
    }
    const only = buildProposalPixels(result, 256, 256, mapping, 256, 256, source, true);
    expect(only[(125 * 256 + 125) * 4 + 3]).toBe(255);
    expect(only[(20 * 256 + 20) * 4 + 3]).toBe(0);

    const everything = buildProposalPixels(result, 256, 256, mapping, 256, 256, source, false);
    expect(everything[(125 * 256 + 125) * 4 + 3]).toBe(255);
    expect(everything[(20 * 256 + 20) * 4 + 3]).toBe(255);
  });
});

describe("changeMask", () => {
  const SIZE = 200;
  function paper() {
    return new Uint8ClampedArray(SIZE * SIZE * 4).fill(255);
  }
  function rectangle(
    image: Uint8ClampedArray,
    left: number,
    top: number,
    right: number,
    bottom: number,
    shade = 0,
  ) {
    for (let y = top; y < bottom; y += 1) {
      for (let x = left; x < right; x += 1) {
        image.set([shade, shade, shade, 255], (y * SIZE + x) * 4);
      }
    }
  }
  const at = (x: number, y: number) => y * SIZE + x;

  it("finds nothing when nothing changed", () => {
    expect(changeMask(paper(), paper(), SIZE, SIZE)).toBeNull();
  });

  it("keeps a new mark, and leaves the rest as painted", () => {
    const result = paper();
    rectangle(result, 80, 80, 120, 120);
    const mask = changeMask(result, paper(), SIZE, SIZE) as Uint8Array;
    expect(mask[at(100, 100)]).toBe(255);
    expect(mask[at(10, 10)]).toBe(0);
  });

  it("keeps a thin new line", () => {
    const result = paper();
    rectangle(result, 40, 100, 160, 104);
    const mask = changeMask(result, paper(), SIZE, SIZE) as Uint8Array;
    expect(mask[at(100, 102)]).toBeGreaterThan(100);
  });

  it("forgives a line the model redrew slightly out of place", () => {
    const source = paper();
    rectangle(source, 40, 100, 160, 106);
    const result = paper();
    rectangle(result, 40, 102, 160, 108);
    expect(changeMask(result, source, SIZE, SIZE)).toBeNull();
  });

  it("forgives a wide stroke that shifted by the most it tolerates", () => {
    const source = paper();
    rectangle(source, 40, 100, 160, 120);
    const result = paper();
    rectangle(result, 40, 103, 160, 123);
    expect(changeMask(result, source, SIZE, SIZE)).toBeNull();
  });

  it("leaves the image it was given untouched", () => {
    const source = paper();
    rectangle(source, 40, 100, 160, 120);
    const before = source.slice();
    const result = paper();
    changeMask(result, source, SIZE, SIZE);
    expect(source).toEqual(before);
  });

  it("finds a thin line the model removed", () => {
    const source = paper();
    rectangle(source, 40, 100, 160, 104);
    const mask = changeMask(paper(), source, SIZE, SIZE) as Uint8Array;
    expect(mask[at(100, 102)]).toBe(255);
    expect(mask[at(10, 10)]).toBe(0);
  });

  it("forgives a thin line the model only softened", () => {
    const source = paper();
    rectangle(source, 40, 100, 160, 104, 30);
    const result = paper();
    rectangle(result, 40, 99, 160, 105, 110);
    expect(changeMask(result, source, SIZE, SIZE)).toBeNull();
  });

  it("forgives faint noise and color drift", () => {
    const result = paper();
    for (let index = 0; index < result.length; index += 4) {
      result[index] = 255 - (index % 17);
    }
    expect(changeMask(result, paper(), SIZE, SIZE)).toBeNull();
  });

  it("ignores specks too small to be a mark", () => {
    const result = paper();
    rectangle(result, 50, 50, 52, 52);
    rectangle(result, 150, 70, 152, 72);
    expect(changeMask(result, paper(), SIZE, SIZE)).toBeNull();
  });

  it("finds a mark laid over existing paint", () => {
    const source = paper();
    rectangle(source, 40, 40, 160, 160, 60);
    const result = source.slice();
    rectangle(result, 90, 90, 110, 110, 220);
    const mask = changeMask(result, source, SIZE, SIZE) as Uint8Array;
    expect(mask[at(100, 100)]).toBe(255);
    expect(mask[at(50, 50)]).toBe(0);
  });

  it("fades out instead of ending in a hard edge", () => {
    const result = paper();
    rectangle(result, 80, 80, 120, 120);
    const mask = changeMask(result, paper(), SIZE, SIZE) as Uint8Array;
    const edge = Array.from({ length: 30 }, (_, step) => mask[at(120 + step, 100)] as number);
    expect(edge.some((value) => value > 0 && value < 255)).toBe(true);
  });
});
