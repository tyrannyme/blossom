/**
 * The models worth starting with, out of the sixty or so OpenRouter lists. The notes come from real
 * requests on our test paintings, and show what an artist most wants to know before spending.
 */
export const RECOMMENDED_MODELS = [
  {
    id: "openai/gpt-image-2.5-sunburst",
    name: "GPT Image 2.5 Sunburst",
    cost: "$0.06",
    wait: "38 s",
  },
  {
    id: "openai/gpt-image-2.6-sunburst",
    name: "GPT Image 2.6 Sunburst",
    cost: "$0.06",
    wait: "52 s",
  },
  {
    id: "black-forest-labs/flux-3-image",
    name: "FLUX 3 Image",
    cost: "$0.05",
    wait: "40 s",
  },
] as const;

export function isRecommended(id: string): boolean {
  return RECOMMENDED_MODELS.some((model) => model.id === id);
}
