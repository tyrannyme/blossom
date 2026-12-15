import { describe, expect, it } from "vitest";

import { penLean } from "./pointer";

describe("penLean", () => {
  it("reads altitude and azimuth when the device gives them", () => {
    expect(penLean({ altitudeAngle: Math.PI / 2, azimuthAngle: 0 }).tilt).toBeCloseTo(0, 6);
    expect(penLean({ altitudeAngle: 0, azimuthAngle: 1 })).toEqual({ tilt: 1, azimuth: 1 });
    expect(penLean({ altitudeAngle: Math.PI / 4, azimuthAngle: 2 }).tilt).toBeCloseTo(0.5, 6);
  });

  it("works from tilt angles otherwise", () => {
    expect(penLean({ tiltX: 0, tiltY: 0 }).tilt).toBeCloseTo(0, 6);
    const right = penLean({ tiltX: 45, tiltY: 0 });
    expect(right.tilt).toBeCloseTo(0.5, 6);
    expect(right.azimuth).toBeCloseTo(0, 6);
    expect(penLean({ tiltX: 0, tiltY: 45 }).azimuth).toBeCloseTo(Math.PI / 2, 6);
  });
});
