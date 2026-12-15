import { describe, expect, it } from "vitest";

import { frameFit, frameSize, historyWeight, planTimelapse } from "./timelapse";

describe("timelapse planning", () => {
  it("sizes video to fit, and keeps it even for encoders", () => {
    expect(frameSize(2048, 2048)).toEqual({ width: 1080, height: 1080 });
    expect(frameSize(3840, 2160)).toEqual({ width: 1080, height: 608 });
    expect(frameSize(301, 151)).toEqual({ width: 302, height: 152 });
  });

  it("makes the requested length from a long session", () => {
    const plan = planTimelapse(600_000, 2000, 30);
    expect(plan.frames).toBe(900);
    expect(plan.seconds).toBeCloseTo(32, 5);
  });

  it("never plays slower than the painting was made", () => {
    const plan = planTimelapse(600, 2, 60);
    expect(plan.frames).toBe(100);
    expect(plan.seconds).toBeLessThan(6);
  });

  it("plays everything for All, within reason", () => {
    expect(planTimelapse(60_000, 200, null).frames).toBe(9000);
    expect(planTimelapse(1200, 4, null).frames).toBe(200);
  });

  it("counts edits other than strokes", () => {
    expect(historyWeight(1000, 12, 10)).toBe(1080);
  });

  it("estimates a longer wait for more painting", () => {
    expect(planTimelapse(6_000_000, 20_000, 30).exportSeconds).toBeGreaterThan(
      planTimelapse(600_000, 2000, 30).exportSeconds,
    );
  });
});

describe("frameFit", () => {
  it("fills the frame when the painting is the shape it was made for", () => {
    expect(frameFit(1000, 1000, 1000, 1000)).toEqual({ x: 0, y: 0, width: 1000, height: 1000 });
  });

  it("centers an earlier, differently shaped painting without stretching it", () => {
    expect(frameFit(1000, 500, 800, 800)).toEqual({ x: 0, y: 200, width: 800, height: 400 });
    expect(frameFit(500, 1000, 800, 800)).toEqual({ x: 200, y: 0, width: 400, height: 800 });
  });
});
