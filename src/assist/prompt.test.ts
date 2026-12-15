import { describe, expect, it } from "vitest";

import { buildPrompt } from "./prompt";

describe("buildPrompt", () => {
  it("leads with what the artist asked for", () => {
    const prompt = buildPrompt("continue", "Finish her hair");
    expect(prompt.indexOf("Finish her hair")).toBeLessThan(prompt.indexOf("Match the existing"));
    expect(prompt).toContain("including into empty paper");
  });

  it("does not tell the model to keep the shapes it was asked to change", () => {
    expect(buildPrompt("continue", "Finish her hair")).not.toContain("every existing shape");
  });

  it("reads loud scrawls as directions, and protects real paint", () => {
    const prompt = buildPrompt("continue", "");
    expect(prompt).toContain("treat it as directions");
    expect(prompt).toContain("is the artist's paint and stays");
  });

  it("names the color of marks the app added", () => {
    const prompt = buildPrompt("continue", "", { markColor: "magenta" });
    expect(prompt).toContain("bright magenta marks");
    expect(prompt).toContain("Complete what the artist's marks point at");
    expect(prompt).not.toContain("treat it as directions");
  });

  it("keeps the kind of work for other modes", () => {
    expect(buildPrompt("refine", "Sharper eyes")).toContain("Refine the rough marks");
  });

  it("says where a selection is", () => {
    expect(buildPrompt("continue", "", { selected: true })).toContain("selected the area");
  });
});
