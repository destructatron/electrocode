import { describe, expect, it } from "vitest";
import { detectCapabilities } from "../src/main/model-capabilities.js";

describe("detectCapabilities", () => {
  it("defaults to text when the endpoint says nothing", () => {
    expect(detectCapabilities({ id: "quiet", object: "model" })).toEqual({ input: ["text"], chat: true });
  });

  it("reads omlx-style model_type", () => {
    expect(detectCapabilities({ id: "qwen", model_type: "vlm", max_model_len: 262144 })).toEqual({
      input: ["text", "image"],
      chat: true
    });
    expect(detectCapabilities({ id: "plain", model_type: "llm" })).toEqual({ input: ["text"], chat: true });
  });

  it("reads OpenRouter-style architecture", () => {
    expect(
      detectCapabilities({ id: "router", architecture: { input_modalities: ["text", "image"] } }).input
    ).toEqual(["text", "image"]);
    expect(
      detectCapabilities({ id: "router", architecture: { input_modalities: ["text"] } }).input
    ).toEqual(["text"]);
  });

  it("reads an Ollama-style capabilities list, absence of vision included", () => {
    expect(detectCapabilities({ id: "ollama", capabilities: ["completion", "tools", "vision"] }).input).toEqual([
      "text",
      "image"
    ]);
    expect(detectCapabilities({ id: "ollama", capabilities: ["completion", "tools"] }).input).toEqual(["text"]);
  });

  it("reads mimetypes and nested modality lists", () => {
    expect(detectCapabilities({ id: "meta", meta: { modality: ["image", "text"] } }).input).toEqual([
      "text",
      "image"
    ]);
    expect(detectCapabilities({ id: "types", supported_input_types: ["image/png", "text/plain"] }).input).toEqual([
      "text",
      "image"
    ]);
  });

  it("honours an explicit boolean, in both directions", () => {
    expect(detectCapabilities({ id: "yes", supports_vision: true }).input).toEqual(["text", "image"]);
    expect(detectCapabilities({ id: "no", supports_vision: false }).input).toEqual(["text"]);
  });

  it("hides models that are not chat completions", () => {
    for (const type of ["audio_tts", "tts", "embedding", "rerank", "image_generation", "whisper", "moderation"]) {
      expect(detectCapabilities({ id: `not-chat-${type}`, model_type: type })).toEqual({
        input: ["text"],
        chat: false
      });
    }
  });

  it("keeps a statement even on a model type it doesn't recognise", () => {
    // An unknown dialect shouldn't turn a stated vision model into text-only.
    expect(
      detectCapabilities({ id: "novel", model_type: "mm-lab-7b", input_modalities: ["text", "image"] }).input
    ).toEqual(["text", "image"]);
  });

  it("ignores junk in the modality fields", () => {
    expect(detectCapabilities({ id: "junk", input_modalities: [1, null, "text"] }).input).toEqual(["text"]);
    expect(detectCapabilities({ id: "junk2", modalities: "image" }).input).toEqual(["text"]);
  });
});
