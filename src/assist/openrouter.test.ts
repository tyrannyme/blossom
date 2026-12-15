import { describe, expect, it } from "vitest";

import {
  AssistError,
  buildImageRequest,
  parseGeneration,
  parseModels,
  type ImageModel,
} from "./openrouter";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString("base64");

const MODEL: ImageModel = {
  id: "vendor/model",
  name: "Model",
  aspectRatios: ["1:1", "16:9"],
  resolutions: ["1K", "2K"],
  outputFormats: ["png", "jpeg"],
  backgrounds: ["auto", "transparent"],
};

describe("parseModels", () => {
  it("keeps only raster models that take and return images", () => {
    const models = parseModels({
      data: [
        {
          id: "a/editor",
          name: "Editor",
          architecture: { input_modalities: ["text", "image"], output_modalities: ["image"] },
          supported_parameters: { aspect_ratio: { values: ["1:1"] } },
        },
        {
          id: "b/text-only",
          architecture: { input_modalities: ["text"], output_modalities: ["image"] },
        },
        {
          id: "c/recraft-vector",
          architecture: { input_modalities: ["image"], output_modalities: ["image"] },
        },
        "junk",
      ],
    });
    expect(models.map((model) => model.id)).toEqual(["a/editor"]);
    expect(models[0]?.aspectRatios).toEqual(["1:1"]);
  });

  it("rejects an unreadable catalog", () => {
    expect(() => parseModels({ nope: true })).toThrow(AssistError);
  });
});

describe("buildImageRequest", () => {
  it("sends the crop as a private data URL and asks for a matching frame", () => {
    const body = buildImageRequest(MODEL, new Uint8Array([1, 2, 3]), "prompt");
    expect(body).toMatchObject({
      model: "vendor/model",
      prompt: "prompt",
      n: 1,
      aspect_ratio: "1:1",
      resolution: "1K",
      output_format: "png",
      input_references: [{ type: "image_url", image_url: { url: "data:image/png;base64,AQID" } }],
    });
  });

  it("omits parameters the model does not advertise", () => {
    const body = buildImageRequest(
      { ...MODEL, aspectRatios: [], resolutions: [], outputFormats: [] },
      new Uint8Array([1]),
      "prompt",
    );
    expect(body).not.toHaveProperty("aspect_ratio");
    expect(body).not.toHaveProperty("resolution");
    expect(body).not.toHaveProperty("output_format");
  });

  it("encodes a crop larger than one call's argument limit", () => {
    const body = buildImageRequest(MODEL, new Uint8Array(1_000_000), "prompt");
    expect(JSON.stringify(body).length).toBeGreaterThan(1_000_000);
  });
});

describe("parseGeneration", () => {
  it("reads the image and the reported cost", () => {
    const result = parseGeneration({ data: [{ b64_json: PNG }], usage: { cost: 0.042 } });
    expect(result.bytes.byteLength).toBe(8);
    expect(result.cost).toBe(0.042);
  });

  it("copes with a missing cost", () => {
    expect(parseGeneration({ data: [{ b64_json: PNG }] }).cost).toBeNull();
  });

  it("rejects missing, malformed, and non-raster results", () => {
    expect(() => parseGeneration({ data: [] })).toThrow(AssistError);
    expect(() => parseGeneration({ data: [{ b64_json: "%%%" }] })).toThrow(AssistError);
    const svg = Buffer.from("<svg></svg>").toString("base64");
    expect(() => parseGeneration({ data: [{ b64_json: svg }] })).toThrow(AssistError);
  });
});
