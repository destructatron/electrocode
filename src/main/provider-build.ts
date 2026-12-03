/**
 * Provider construction shared by the runtime and the tests.
 *
 * Electron-free on purpose: the test helpers build the exact same model
 * registry the app does (builtins + pi's models.json + the app's custom
 * providers.json, over the same layered credentials) so a test run exercises
 * the models a developer actually has configured.
 */
import {
  createProvider,
  type Api,
  type Model,
  type Provider
} from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import {
  toPiAiModel,
  type LayeredCredentialStore,
  type PiCustomProviderDef
} from "./pi-config.js";
import type { CustomModelInput, CustomProviderInput } from "@shared/ipc.js";
import { detectCapabilities, type InputModality } from "./model-capabilities.js";

/** Custom OpenAI-compatible providers the user added from the settings panel. */
export type StoredCustomProvider = CustomProviderInput;

/**
 * Output cap assumed for a model whose endpoint doesn't report one.
 *
 * OpenAI-compatible `/models` routes mostly don't: llama.cpp-family servers
 * (omlx, vLLM, LM Studio) report only `max_model_len`, which is the *context
 * window*, while `max_completion_tokens` is Ollama/OpenRouter-only. The
 * assumption is what actually gets sent as `max_completion_tokens`, and
 * reasoning shares that ceiling, so a low guess silently truncates
 * thinking-heavy coding turns at `stopReason: "length"` before any answer
 * text is produced. 32768 is what current coding models offer. Guessing high
 * is safe — pi-ai clamps the value to the remaining context on every request —
 * guessing low is not.
 */
const ASSUMED_MAX_TOKENS = 32768;

/** Context window assumed when the endpoint reports neither length field. */
const ASSUMED_CONTEXT_WINDOW = 128000;

function apiFor(api: Api) {
  switch (api) {
    case "openai-responses":
      return openAIResponsesApi();
    case "anthropic-messages":
      return anthropicMessagesApi();
    default:
      return openAICompletionsApi();
  }
}

/** pi's models.json provider, via pi-ai's createProvider. */
export function piProvider(credentials: LayeredCredentialStore, def: PiCustomProviderDef): Provider {
  const api = (def.api ?? "openai-completions") as Api;
  return createProvider({
    id: def.id,
    name: def.id,
    baseUrl: def.baseUrl,
    headers: def.headers,
    api: apiFor(api) as never,
    auth: {
      apiKey: {
        name: `${def.id} API key`,
        resolve: async ({ credential }) => {
          const key = credential?.key ?? (await credentials.appKey(def.id)) ?? def.apiKey;
          return key ? { auth: { apiKey: key } } : undefined;
        }
      }
    },
    models: def.models.map((m) => toPiAiModel(def, m) as Model<Api>),
  });
}

/** User-added OpenAI(-/Anthropic-)compatible provider. */
export function customProvider(
  credentials: LayeredCredentialStore,
  def: StoredCustomProvider
): Provider {
  const api = (def.api ?? "openai-completions") as Api;
  return createProvider({
    id: def.id,
    name: def.name,
    baseUrl: chatBaseUrl(def),
    headers: def.headers,
    api: apiFor(api) as never,
    auth: {
      apiKey: {
        name: `${def.name} API key`,
        resolve: async ({ credential }) => {
          const key = credential?.key ?? (await credentials.appKey(def.id)) ?? def.apiKey;
          // Keyless local servers (Ollama etc.) are always configured: resolve
          // must not return undefined — that means "not configured", which both
          // blocks chat and makes models.refresh() skip the provider silently.
          return key ? { auth: { apiKey: key } } : { auth: {} };
        }
      }
    },
    models: def.models ? toCustomModels(def) : [],
    fetchModels: async ({ credential, allowNetwork }) => {
      if (!allowNetwork) return [];
      // Append "/models" to the normalized base — `new URL("/models", base)`
      // would treat the path as absolute and silently drop the "/v1" prefix.
      const url = `${normalizeBaseUrl(def.baseUrl)}/models`;
      const headers: Record<string, string> = {};
      const key = credential?.key ?? (await credentials.appKey(def.id)) ?? def.apiKey;
      if (key) headers.Authorization = `Bearer ${key}`;
      const response = await fetch(url, { headers, signal: AbortSignal.timeout(10_000) });
      if (!response.ok) throw new Error(`GET ${url} failed: ${response.status}`);
      const body = (await response.json()) as { data?: Record<string, unknown>[] };
      // Fetched models speak the provider's selected api, whatever it is, and
      // fall back to the provider's reasoning flag when the endpoint's
      // /models response doesn't state reasoning per model.
      const toModel = toFetchedModel(def.id, chatBaseUrl(def), api, Boolean(def.reasoning));
      const declared = new Map((def.models ?? []).map((entry) => [entry.id, entry]));
      const models: Model<Api>[] = [];
      for (const entry of body.data ?? []) {
        if (!entry) continue;
        const capabilities = detectCapabilities(entry);
        // Speech, embedding and image-generation endpoints appear in these
        // lists too. They can't take a chat message, so they aren't offered.
        if (!capabilities.chat) continue;
        const model = toModel(entry, capabilities.input);
        models.push(overrideFromDeclaration(model, declared.get(model.id)));
      }
      return models;
    }
  });
}

/**
 * Base URL for chat requests. The OpenAI client requires the /v1 segment to
 * be part of the base URL; the Anthropic client appends it itself. Guarantee
 * it for the OpenAI family so the provider works with or without the prefix
 * in the user's input.
 */
function chatBaseUrl(def: StoredCustomProvider): string {
  const trimmed = def.baseUrl.replace(/\/+$/, "");
  if ((def.api ?? "openai-completions") === "anthropic-messages") return trimmed;
  return trimmed.endsWith("/v1") ? trimmed : `${trimmed}/v1`;
}

/** The OpenAI-compatible /models endpoint, for every supported api. */
function normalizeBaseUrl(base: string): string {
  const trimmed = base.replace(/\/+$/, "");
  return trimmed.endsWith("/v1") ? trimmed : `${trimmed}/v1`;
}

function toCustomModels(def: StoredCustomProvider): Model<Api>[] {
  const api = (def.api ?? "openai-completions") as Api;
  const models = (def.models ?? []).map((m) => ({
    id: m.id,
    name: m.name ?? m.id,
    api,
    provider: def.id,
    baseUrl: chatBaseUrl(def),
    reasoning: m.reasoning ?? def.reasoning ?? false,
    input: m.input ?? ["text"],
    contextWindow: m.contextWindow ?? ASSUMED_CONTEXT_WINDOW,
    maxTokens: m.maxTokens ?? ASSUMED_MAX_TOKENS,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  }));
  return models as unknown as Model<Api>[];
}

function toFetchedModel(providerId: string, baseUrl: string, api: Api, reasoningDefault = false) {
  return (raw: Record<string, unknown>, input: InputModality[]): Model<Api> => {
    const id = String(raw.id ?? raw.name ?? "model");
    const meta = raw as {
      name?: string;
      context_length?: number;
      max_completion_tokens?: number;
      max_model_len?: number;
      capabilities?: { reasoning?: boolean };
      reasoning?: boolean;
    };
    return {
      id,
      name: meta.name ?? id,
      api,
      provider: providerId as never,
      baseUrl,
      reasoning: Boolean(meta.capabilities?.reasoning ?? meta.reasoning ?? reasoningDefault),
      input,
      contextWindow: meta.context_length ?? meta.max_model_len ?? ASSUMED_CONTEXT_WINDOW,
      maxTokens: meta.max_completion_tokens ?? ASSUMED_MAX_TOKENS,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
    } as unknown as Model<Api>;
  };
}

/**
 * What the user declared about this model id beats what the endpoint said.
 * pi-ai merges a fetched model *over* the declared one of the same id, so the
 * override has to happen here or the next Refresh erases it.
 */
function overrideFromDeclaration(model: Model<Api>, declared?: CustomModelInput): Model<Api> {
  if (!declared) return model;
  return {
    ...model,
    name: declared.name ?? model.name,
    reasoning: declared.reasoning ?? model.reasoning,
    input: (declared.input as InputModality[] | undefined) ?? model.input,
    contextWindow: declared.contextWindow ?? model.contextWindow,
    maxTokens: declared.maxTokens ?? model.maxTokens
  } as Model<Api>;
}
