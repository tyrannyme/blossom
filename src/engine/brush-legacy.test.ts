import { describe, expect, it } from "vitest";

import { LEGACY_BRUSHES, Stroke, type Sample } from "./brush";

/**
 * Strokes in logs and files from before brushes could be edited name a brush and carry no settings.
 * These hashes were taken from the engine as it stood then, so such a log can never repaint differently.
 */
const GOLDEN: Readonly<Record<string, string>> = {
  "ink 3 flat": "b4130551",
  "ink 3 tilted": "b4130551",
  "ink 40 flat": "b450644c",
  "ink 40 tilted": "b450644c",
  "ink 220 flat": "d7cfbe61",
  "ink 220 tilted": "d7cfbe61",
  "pencil 3 flat": "33e787cf",
  "pencil 3 tilted": "b757024b",
  "pencil 40 flat": "818a5b9a",
  "pencil 40 tilted": "6d5d08dd",
  "pencil 220 flat": "b9b62f98",
  "pencil 220 tilted": "d35f64d3",
  "calligraphy 3 flat": "12f0262",
  "calligraphy 3 tilted": "12435c86",
  "calligraphy 40 flat": "5f8558b9",
  "calligraphy 40 tilted": "3c5419b9",
  "calligraphy 220 flat": "e94d1859",
  "calligraphy 220 tilted": "669dbc9e",
  "marker 3 flat": "f1b25df0",
  "marker 3 tilted": "f1b25df0",
  "marker 40 flat": "af49d723",
  "marker 40 tilted": "af49d723",
  "marker 220 flat": "e51749b2",
  "marker 220 tilted": "e51749b2",
  "soft 3 flat": "2a94b388",
  "soft 3 tilted": "9f1fc9c8",
  "soft 40 flat": "aef96470",
  "soft 40 tilted": "7a47ee90",
  "soft 220 flat": "e285fb9",
  "soft 220 tilted": "127a7c73",
  "grain 3 flat": "ec2e1db4",
  "grain 3 tilted": "271d06f2",
  "grain 40 flat": "dbd5d9b3",
  "grain 40 tilted": "37ab74aa",
  "grain 220 flat": "67972dd6",
  "grain 220 tilted": "15149158",
  "wash 3 flat": "8483752c",
  "wash 3 tilted": "8483752c",
  "wash 40 flat": "18eed2d7",
  "wash 40 tilted": "18eed2d7",
  "wash 220 flat": "e7051b6b",
  "wash 220 tilted": "e7051b6b",
  "spray 3 flat": "9a8854b2",
  "spray 3 tilted": "9a8854b2",
  "spray 40 flat": "76b786a1",
  "spray 40 tilted": "76b786a1",
  "spray 220 flat": "137b2682",
  "spray 220 tilted": "137b2682",
};

function hash(masks: ReadonlyMap<number, Uint16Array>): string {
  let value = 0x811c9dc5;
  for (const key of [...masks.keys()].sort((a, b) => a - b)) {
    value = Math.imul(value ^ key, 0x01000193);
    for (const entry of masks.get(key) as Uint16Array) {
      value = Math.imul(value ^ entry, 0x01000193);
    }
  }
  return (value >>> 0).toString(16);
}

function pen(count: number, tilted: boolean): Sample[] {
  const samples: Sample[] = [];
  for (let index = 0; index < count; index += 1) {
    const t = index / (count - 1);
    samples.push({
      x: 300 + 900 * t + Math.sin(t * 9) * 120,
      y: 500 + 300 * t + Math.cos(t * 7) * 200,
      pressure: 0.1 + 0.9 * Math.abs(Math.sin(t * 5)),
      ...(tilted ? { tilt: 0.2 + 0.7 * t, azimuth: t * 5 } : {}),
    });
  }
  return samples;
}

function draw(brush: string, size: number, tilted: boolean): string {
  const stroke = new Stroke(
    { tool: "paint", brush, color: [0, 0, 0], size, opacity: 1 },
    2048,
    2048,
  );
  const samples = pen(240, tilted);
  for (let at = 0; at < samples.length; at += 7) stroke.add(samples.slice(at, at + 7));
  stroke.finish();
  return hash(stroke.mask);
}

describe("strokes logged before brushes could be edited", () => {
  for (const brush of LEGACY_BRUSHES) {
    for (const size of [3, 40, 220]) {
      for (const tilted of [false, true]) {
        const name = `${brush} ${size} ${tilted ? "tilted" : "flat"}`;
        it(`repaints ${name} exactly`, () => {
          expect(draw(brush, size, tilted)).toBe(GOLDEN[name]);
        });
      }
    }
  }
});
