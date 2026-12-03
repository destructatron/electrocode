/**
 * What an OpenAI-compatible endpoint said about one model's inputs.
 *
 * The OpenAI model object has no field for this, so providers each invented
 * one and some say nothing. Both directions of the guess cost something: a
 * model marked image-capable that isn't gets requests that fail or answer
 * nonsense, and a vision model marked text-only silently loses every image it
 * reads, because pi-ai drops image blocks for a text-only model. So an explicit
 * statement is trusted and anything else defaults to text.
 *
 * pi's input vocabulary is `text | image`; a server reporting audio or video
 * has nowhere to put it, and those inputs are not offered.
 */

export type InputModality = "text" | "image";

export type ModelCapabilities = {
  input: InputModality[];
  /** False when the endpoint says this is not a chat model at all. */
  chat: boolean;
};

const TEXT: InputModality[] = ["text"];
const TEXT_AND_IMAGES: InputModality[] = ["text", "image"];

/** Arrays of words or mimetypes naming an input modality. */
const MODALITY_ARRAYS = [
  "input_modalities",
  "supported_modalities",
  "modalities",
  "input_types",
  "supported_input_types",
  "modality",
  // Ollama-style capability list: "completion", "tools", "vision"…
  "capabilities"
] as const;

/** Objects that hold the arrays above rather than carrying them at the top level. */
const MODALITY_OBJECTS = ["architecture", "meta", "details", "info"] as const;

/** Booleans that state image support outright. */
const VISION_FLAGS = ["supports_vision", "vision", "has_vision", "image_input"] as const;

/** Words that mean "this model takes images". */
const IMAGE_WORDS = new Set(["image", "images", "img", "vision", "image_url", "vlm", "vl"]);

/** `model_type` values that are not chat completions: pi cannot drive them. */
const NON_CHAT_TYPES = new Set([
  "audio_tts",
  "tts",
  "text_to_speech",
  "speech",
  "stt",
  "asr",
  "whisper",
  "audio",
  "embedding",
  "embeddings",
  "embed",
  "rerank",
  "moderation",
  "image",
  "image_generation",
  "text_to_image",
  "dall-e",
  "dalle",
  "realtime"
]);

/** `model_type` values that mean a vision-language chat model. */
const VISION_TYPES = new Set(["vlm", "vision", "vision_language", "multimodal", "vl"]);

function strings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string").map((item) => item.toLowerCase().trim());
}

/** Every modality word the endpoint stated, wherever it nested it. */
function statedModalities(raw: Record<string, unknown>): string[] {
  const found = MODALITY_ARRAYS.flatMap((key) => strings(raw[key]));
  for (const key of MODALITY_OBJECTS) {
    const nested = raw[key];
    if (nested && typeof nested === "object" && !Array.isArray(nested)) {
      const fields = nested as Record<string, unknown>;
      found.push(...MODALITY_ARRAYS.flatMap((arrayKey) => strings(fields[arrayKey])));
    }
  }
  return found;
}

function takesImages(stated: string[], raw: Record<string, unknown>): boolean {
  for (const flag of VISION_FLAGS) {
    const value = raw[flag];
    if (typeof value === "boolean") return value;
  }
  return stated.some((word) => IMAGE_WORDS.has(word) || IMAGE_WORDS.has(word.split("/")[0]));
}

/** Read one `/models` entry: the modalities to declare, and whether to list it at all. */
export function detectCapabilities(raw: Record<string, unknown>): ModelCapabilities {
  const type = typeof raw.model_type === "string" ? raw.model_type.toLowerCase().trim() : "";
  // A speech or embedding model has no place in a chat model menu: selecting it
  // can only fail, so it is filtered out rather than offered.
  if (type !== "" && NON_CHAT_TYPES.has(type)) return { input: TEXT, chat: false };

  const stated = statedModalities(raw);
  const spoke = stated.length > 0 || VISION_FLAGS.some((flag) => typeof raw[flag] === "boolean");
  if (spoke) return { input: takesImages(stated, raw) ? TEXT_AND_IMAGES : TEXT, chat: true };

  if (VISION_TYPES.has(type)) return { input: TEXT_AND_IMAGES, chat: true };
  return { input: TEXT, chat: true };
}
