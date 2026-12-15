export const ASSIST_MODES = [
  {
    id: "continue",
    label: "Continue",
    hint: "Adds to the painting, and leaves the rest exactly as painted",
    instruction:
      "Continue the artist's recent marks with a small, natural development of the same form.",
  },
  {
    id: "refine",
    label: "Refine",
    hint: "Repaints rough marks into a more resolved version",
    instruction:
      "Refine the rough marks in place into a more resolved version of the same form, without adding new subjects.",
  },
  {
    id: "texture",
    label: "Texture",
    hint: "Adds surface detail without changing the shapes",
    instruction:
      "Add local surface texture and detail to what is already painted, without changing its shapes.",
  },
] as const;

export type AssistModeId = (typeof ASSIST_MODES)[number]["id"];

export interface PromptContext {
  /** The artist selected an area, which sits at the center of the image. */
  readonly selected?: boolean;
  /** The color of the marks the app drew on the image for this request, if there are any. */
  readonly markColor?: string | null;
  /** The model will return real transparency, so empty paper should come back empty. */
  readonly transparent?: boolean;
  /** What the empty part of the painting is, in words. */
  readonly paperName?: string;
}

/** These sentences were chosen by testing real models, so a change to them deserves the same. */
function styleSentences(transparent: boolean, paperName: string): string {
  return (
    "Match the existing linework, colors, shading, and level of finish, so new paint looks like " +
    "the artist's own. Leave everything the task does not touch exactly as it is, at the same " +
    `position and scale${transparent ? ", and keep everything outside the subject completely transparent" : `, on the same plain ${paperName}`}. ` +
    "Do not add text, borders, or a signature."
  );
}

const MEANING_OF_MARKS = "A loop means work inside it, and an arrow means extend that way.";

/** Artists also scrawl directions with an ordinary brush, and those are paint the app cannot tell apart. */
const PAINTED_DIRECTIONS =
  "If the artist has scrawled obvious markup over the picture, such as rough loops, arrows, or " +
  `crosses in a loud color that plainly is not part of the artwork, treat it as directions. ${MEANING_OF_MARKS} ` +
  "Follow it, and paint it out so no trace remains. Anything that reads as part of the picture, " +
  "even in a bright color, is the artist's paint and stays.";

function placedDirections(color: string): string {
  return (
    `The bright ${color} marks are the artist's directions and are not part of the painting. ` +
    `${MEANING_OF_MARKS} Follow them, and paint over them so no trace of ${color} marks remains.`
  );
}

/** The artist's words lead, because anything written before them tends to outrank them. */
export function buildPrompt(
  mode: AssistModeId,
  instruction: string,
  {
    selected = false,
    markColor = null,
    transparent = false,
    paperName = "white paper",
  }: PromptContext = {},
): string {
  const wish = instruction.trim();
  const routine = ASSIST_MODES.find(({ id }) => id === mode)?.instruction ?? "";
  let task: string;
  if (wish !== "" && mode === "continue") {
    task = `The artist asks: ${wish}\n\nCarry this out fully and visibly, painting whatever it needs, including into empty paper.`;
  } else if (wish !== "") {
    task = `${routine} The artist asks: ${wish}`;
  } else if (markColor !== null) {
    task = "Complete what the artist's marks point at, painting whatever is needed.";
  } else {
    task = routine;
  }
  const directions = markColor === null ? PAINTED_DIRECTIONS : placedDirections(markColor);
  const place = selected
    ? " The artist has selected the area at the center of this image, so work there."
    : "";
  return `This is a painting in progress. ${task}${place} ${directions} ${styleSentences(transparent, paperName)}`;
}
