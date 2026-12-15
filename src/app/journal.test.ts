import { describe, expect, it } from "vitest";

import type { JournalEntry } from "../engine/journal";
import { historyLines } from "./journal";

const entry = (kind: string, detail: JournalEntry["detail"] = {}, at = 1): JournalEntry => ({
  at,
  kind,
  detail,
});

describe("historyLines", () => {
  it("folds a run of the same stroke into one line", () => {
    const stroke = { tool: "paint", brush: "ink", layer: "Layer 1" };
    const lines = historyLines([entry("stroke", stroke), entry("stroke", stroke), entry("undo")]);
    expect(lines.map(({ title, count }) => [title, count])).toEqual([
      ["Undid an edit", 1],
      ["Painted", 2],
    ]);
  });

  it("folds strokes on different layers too, since the story is the run of work", () => {
    const lines = historyLines([
      entry("stroke", { tool: "paint", brush: "ink", layer: "A" }),
      entry("stroke", { tool: "paint", brush: "ink", layer: "B" }),
    ]);
    expect(lines).toHaveLength(1);
  });

  it("describes selection edits in plain words", () => {
    const line = (action: string) =>
      historyLines([entry("selection", { action })])[0]?.title as string;
    expect(line("wand")).toBe("Selected an area with the wand");
    expect(line("color")).toBe("Selected a color everywhere");
    expect(line("layer")).toBe("Selected a layer's paint");
    expect(line("move")).toBe("Moved the selection");
    expect(line("feather")).toBe("Softened the selection's edge");
    expect(line("grow")).toBe("Grew the selection");
    expect(line("shrink")).toBe("Shrank the selection");
    expect(line("all")).toBe("Selection: all");
  });

  it("shows the words of a prompt, newest first", () => {
    const [first, second] = historyLines([
      entry("suggestion.request", {
        instruction: "Finish her hair",
        mode: "continue",
        model: "a/b",
      }),
      entry("suggestion.accept"),
    ]);
    expect(first?.title).toBe("Accepted the suggestion");
    expect(second?.prompt).toBe("Finish her hair");
  });
});
