import type { BlossomColorPickerValue } from "@dayflow/blossom-color-picker-react";

export function rgbToHex(red: number, green: number, blue: number): string {
  const part = (value: number) => Math.round(value).toString(16).padStart(2, "0");
  return `#${part(red)}${part(green)}${part(blue)}`;
}

/** The picker's own terms for a color, so its swatch shows what was sampled from the painting. */
export function rgbToPicker(red: number, green: number, blue: number): BlossomColorPickerValue {
  const r = red / 255;
  const g = green / 255;
  const b = blue / 255;
  const high = Math.max(r, g, b);
  const low = Math.min(r, g, b);
  const lightness = (high + low) / 2;
  const range = high - low;
  let hue = 0;
  if (range > 0) {
    if (high === r) hue = ((g - b) / range + 6) % 6;
    else if (high === g) hue = (b - r) / range + 2;
    else hue = (r - g) / range + 4;
  }
  const saturation = range === 0 ? 0 : range / (1 - Math.abs(2 * lightness - 1));
  return {
    hue: hue * 60,
    saturation: saturation * 100,
    originalSaturation: saturation * 100,
    lightness: lightness * 100,
    alpha: 100,
    layer: "outer",
  };
}

export function hexToRgb(hex: string): [number, number, number] {
  return [
    Number.parseInt(hex.slice(1, 3), 16),
    Number.parseInt(hex.slice(3, 5), 16),
    Number.parseInt(hex.slice(5, 7), 16),
  ];
}
