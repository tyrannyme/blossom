const IMAGES_URL = "https://openrouter.ai/api/v1/images";
const MODELS_URL = "https://openrouter.ai/api/v1/images/models";
const REQUEST_TIMEOUT_MS = 180_000;
const MAXIMUM_RESULT_BYTES = 40 * 1024 * 1024;

export interface ImageModel {
  readonly id: string;
  readonly name: string;
  readonly aspectRatios: readonly string[];
  readonly resolutions: readonly string[];
  readonly outputFormats: readonly string[];
  readonly backgrounds: readonly string[];
}

export interface GeneratedImage {
  readonly bytes: ArrayBuffer;
  /** US dollars, when the provider reports it. */
  readonly cost: number | null;
}

/** An inference failure. The message is short enough for the assist status area. */
export class AssistError extends Error {}

type Json = Record<string, unknown>;

function asObject(value: unknown): Json | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Json)
    : null;
}

function strings(value: unknown): readonly string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function parameterValues(parameters: Json | null, name: string): readonly string[] {
  return strings(asObject(parameters?.[name])?.values);
}

/** Keeps models that can edit an image into a raster image. */
export function parseModels(payload: unknown): readonly ImageModel[] {
  const data = asObject(payload)?.data;
  if (!Array.isArray(data)) throw new AssistError("OpenRouter returned an unreadable model list.");
  const models: ImageModel[] = [];
  for (const entry of data) {
    const item = asObject(entry);
    const architecture = asObject(item?.architecture);
    if (typeof item?.id !== "string" || item.id.includes("vector")) continue;
    if (!strings(architecture?.input_modalities).includes("image")) continue;
    if (!strings(architecture?.output_modalities).includes("image")) continue;
    const parameters = asObject(item.supported_parameters);
    models.push({
      id: item.id,
      name: typeof item.name === "string" ? item.name : item.id,
      aspectRatios: parameterValues(parameters, "aspect_ratio"),
      resolutions: parameterValues(parameters, "resolution"),
      outputFormats: parameterValues(parameters, "output_format"),
      backgrounds: parameterValues(parameters, "background"),
    });
  }
  return models;
}

export async function listImageModels(signal?: AbortSignal): Promise<readonly ImageModel[]> {
  const response = await fetch(MODELS_URL, signal === undefined ? {} : { signal });
  if (!response.ok) throw new AssistError("Could not load models from OpenRouter.");
  return parseModels(await response.json());
}

export function canReturnTransparency(model: ImageModel): boolean {
  return model.backgrounds.includes("transparent") && model.outputFormats.includes("png");
}

export function buildImageRequest(
  model: ImageModel,
  png: Uint8Array,
  prompt: string,
  transparent = false,
): Json {
  return {
    model: model.id,
    prompt,
    n: 1,
    input_references: [
      { type: "image_url", image_url: { url: `data:image/png;base64,${toBase64(png)}` } },
    ],
    ...(model.aspectRatios.includes("1:1") ? { aspect_ratio: "1:1" } : {}),
    ...(model.resolutions.includes("1K") ? { resolution: "1K" } : {}),
    ...(model.outputFormats.includes("png") ? { output_format: "png" } : {}),
    ...(transparent && canReturnTransparency(model) ? { background: "transparent" } : {}),
  };
}

export function parseGeneration(payload: unknown): GeneratedImage {
  const record = asObject(payload);
  const first = Array.isArray(record?.data) ? asObject(record.data[0]) : null;
  const encoded = first?.b64_json;
  if (typeof encoded !== "string" || encoded.length === 0) {
    throw new AssistError("The model did not return an image.");
  }
  if (encoded.length > (MAXIMUM_RESULT_BYTES * 4) / 3) {
    throw new AssistError("The model returned an oversized image.");
  }
  const bytes = fromBase64(encoded);
  if (!isRasterImage(bytes)) throw new AssistError("The model returned an unsupported image.");
  const cost = asObject(record?.usage)?.cost;
  return {
    bytes: bytes.buffer as ArrayBuffer,
    cost: typeof cost === "number" && Number.isFinite(cost) ? cost : null,
  };
}

function errorFor(status: number): AssistError {
  if (status === 401 || status === 403) return new AssistError("OpenRouter rejected your key.");
  if (status === 402) return new AssistError("Your OpenRouter account is out of credits.");
  if (status === 429)
    return new AssistError("OpenRouter is rate limiting this key. Try again soon.");
  if (status === 400 || status === 422) return new AssistError("The model refused this request.");
  return new AssistError("The model failed. Try again or pick another one.");
}

/**
 * Makes one request. A retry could bill twice, because the API offers no way to tell whether a lost
 * response was charged, so retrying is always the artist's decision.
 */
export async function generateImage(
  key: string,
  model: ImageModel,
  png: Uint8Array,
  prompt: string,
  signal: AbortSignal,
  transparent = false,
): Promise<GeneratedImage> {
  let response: Response;
  try {
    response = await fetch(IMAGES_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        "X-Title": "Blossom",
      },
      body: JSON.stringify(buildImageRequest(model, png, prompt, transparent)),
      signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
    });
  } catch (error) {
    if (signal.aborted) throw error;
    if (error instanceof DOMException && error.name === "TimeoutError") {
      throw new AssistError("The model took too long.");
    }
    throw new AssistError("Could not reach OpenRouter.");
  }
  if (!response.ok) throw errorFor(response.status);
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new AssistError("The model returned an unreadable response.");
  }
  return parseGeneration(payload);
}

function isRasterImage(bytes: Uint8Array): boolean {
  const ascii = (at: number, text: string) =>
    Array.from(text).every((character, index) => bytes[at + index] === character.charCodeAt(0));
  return (
    (bytes[0] === 0x89 && ascii(1, "PNG")) ||
    (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) ||
    (ascii(0, "RIFF") && ascii(8, "WEBP"))
  );
}

function toBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000;
  let binary = "";
  for (let at = 0; at < bytes.length; at += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(at, at + CHUNK));
  }
  return btoa(binary);
}

function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  let binary: string;
  try {
    binary = atob(text);
  } catch {
    throw new AssistError("The model returned an unreadable image.");
  }
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}
