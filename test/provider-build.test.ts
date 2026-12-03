/**
 * Custom-provider model fetching (test/provider-build.test.ts)
 *
 * A mock OpenAI-compatible server stands in for the endpoint, so these tests
 * run hermetically (no external network, no real provider). The registry is
 * built exactly like the app: builtinModels + setProvider(customProvider(...))
 * with a plain InMemoryCredentialStore, so refresh() cannot reach the
 * developer's real credentials.
 *
 * Regression: `new URL("/models", base)` treats the path as absolute and
 * silently dropped the /v1 prefix — the fetch hit {origin}/models, 404'd, and
 * the error was swallowed, leaving the UI at 0 models forever.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { customProvider, type StoredCustomProvider } from "../src/main/provider-build.js";
import { LayeredCredentialStore } from "../src/main/pi-config.js";
import { createFileModelsStore } from "../src/main/models-store.js";

/** The same layered store the app runs, with no pi auth.json fallback. */
function freshCredentials(): LayeredCredentialStore {
  return new LayeredCredentialStore(new InMemoryCredentialStore(), {});
}

type MockServer = {
  /** Origin of the mock endpoint, e.g. http://127.0.0.1:54321 */
  url: string;
  hits: { path: string; auth?: string }[];
  close: () => Promise<void>;
};

type Respond = (url: string) => { status: number; body: unknown };

async function startMockServer(respond: Respond): Promise<MockServer> {
  const hits: { path: string; auth?: string }[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    hits.push({ path: req.url ?? "", auth: req.headers.authorization });
    const { status, body } = respond(req.url ?? "");
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    hits,
    close: () =>
      new Promise((resolve) => {
        server.close();
        server.on("close", resolve);
      })
  };
}

/** Run models.refresh() against the mock; def receives the live origin. */
async function refreshAgainstMock(
  makeDef: (origin: string) => StoredCustomProvider,
  credentials: LayeredCredentialStore,
  respond: Respond,
  catalogPath?: string
) {
  const mock = await startMockServer(respond);
  try {
    const def = makeDef(mock.url);
    const models = catalogPath
      ? builtinModels({ credentials, modelsStore: createFileModelsStore(catalogPath) })
      : builtinModels({ credentials });
    models.setProvider(customProvider(credentials, def));
    const result = await models.refresh();
    return {
      models: models.getModels(def.id),
      // Same shape the runtime exposes over IPC: providerId → message.
      errors: [...result.errors.entries()].map(([id, error]) => [id, error.message] as const),
      hits: mock.hits
    };
  } finally {
    await mock.close();
  }
}

const okModels: Respond = (url) =>
  url.endsWith("/v1/models")
    ? {
        status: 200,
        body: {
          object: "list",
          data: [
            { id: "alpha", name: "Alpha", context_length: 4096, max_completion_tokens: 1024 },
            { id: "beta", name: "Beta", capabilities: { reasoning: true } }
          ]
        }
      }
    : { status: 404, body: { error: "not found" } };

describe("custom provider model refresh", () => {
  it("fetches {base}/v1/models when the base URL already ends in /v1", { timeout: 30_000 }, async () => {
    const credentials = freshCredentials();
    await credentials.modify("mock", () => Promise.resolve({ type: "api_key" as const, key: "k" }));
    const { models, errors, hits } = await refreshAgainstMock(
      (origin) => ({ id: "mock", name: "Mock", baseUrl: `${origin}/v1`, apiKey: "k", models: [] }),
      credentials,
      okModels
    );
    // The regression: the request must keep the /v1 prefix, not drop to {origin}/models.
    expect(hits.map((h) => h.path)).toEqual(["/v1/models"]);
    expect(hits[0].auth).toBe("Bearer k");
    expect(errors).toEqual([]);
    expect(models.map((m) => m.id).sort()).toEqual(["alpha", "beta"]);
  });

  it("appends /v1 when the user left the prefix off the base URL", { timeout: 30_000 }, async () => {
    const credentials = freshCredentials();
    await credentials.modify("mock", () => Promise.resolve({ type: "api_key" as const, key: "k" }));
    const { models, hits } = await refreshAgainstMock(
      (origin) => ({ id: "mock", name: "Mock", baseUrl: origin, apiKey: "k", models: [] }),
      credentials,
      okModels
    );
    expect(hits.map((h) => h.path)).toEqual(["/v1/models"]);
    expect(models.map((m) => m.id).sort()).toEqual(["alpha", "beta"]);
  });

  it("keeps a sub-path in front of /v1", { timeout: 30_000 }, async () => {
    const credentials = freshCredentials();
    const respond: Respond = (url) =>
      url.endsWith("/proxy/v1/models")
        ? { status: 200, body: { data: [{ id: "alpha" }] } }
        : { status: 404, body: { error: "not found" } };
    const { hits } = await refreshAgainstMock(
      (origin) => ({ id: "mock", name: "Mock", baseUrl: `${origin}/proxy/v1`, apiKey: "k", models: [] }),
      credentials,
      respond
    );
    expect(hits.map((h) => h.path)).toEqual(["/proxy/v1/models"]);
  });

  it("sends the credential-store key and omits Authorization when keyless", { timeout: 30_000 }, async () => {
    const credentials = freshCredentials();
    // Keyless local server (Ollama etc.): request goes out without Authorization.
    const keyless = await refreshAgainstMock(
      (origin) => ({ id: "keyless", name: "Keyless", baseUrl: `${origin}/v1`, models: [] }),
      credentials,
      okModels
    );
    expect(keyless.hits[0].auth).toBeUndefined();

    const stored = freshCredentials();
    await stored.modify("keyed", () => Promise.resolve({ type: "api_key" as const, key: "s3cret" }));
    const keyed = await refreshAgainstMock(
      (origin) => ({ id: "keyed", name: "Keyed", baseUrl: `${origin}/v1`, models: [] }),
      stored,
      okModels
    );
    expect(keyed.hits[0].auth).toBe("Bearer s3cret");
  });

  it("surfaces fetch failures in the refresh result instead of silent 0 models", { timeout: 30_000 }, async () => {
    const credentials = freshCredentials();
    await credentials.modify("mock", () => Promise.resolve({ type: "api_key" as const, key: "bad" }));
    const { models, errors, hits } = await refreshAgainstMock(
      (origin) => ({ id: "mock", name: "Mock", baseUrl: `${origin}/v1`, apiKey: "bad", models: [] }),
      credentials,
      () => ({ status: 401, body: { error: "unauthorized" } })
    );
    expect(hits.map((h) => h.path)).toEqual(["/v1/models"]);
    expect(models).toEqual([]);
    expect(errors).toHaveLength(1);
    expect(errors[0][0]).toBe("mock");
    expect(errors[0][1]).toMatch(/401/);
  });

  it("treats a non-list body as an empty model list, not a crash", { timeout: 30_000 }, async () => {
    const credentials = freshCredentials();
    const { models, errors } = await refreshAgainstMock(
      (origin) => ({ id: "mock", name: "Mock", baseUrl: `${origin}/v1`, apiKey: "k", models: [] }),
      credentials,
      () => ({ status: 200, body: { data: null } })
    );
    expect(errors).toEqual([]);
    expect(models).toEqual([]);
  });

  it("maps model metadata and inherits the provider's selected api", { timeout: 30_000 }, async () => {
    const credentials = freshCredentials();
    await credentials.modify("mock", () => Promise.resolve({ type: "api_key" as const, key: "k" }));
    const { models } = await refreshAgainstMock(
      (origin) => ({
        id: "mock",
        name: "Mock",
        baseUrl: `${origin}/v1`,
        apiKey: "k",
        models: [],
        api: "openai-responses"
      }),
      credentials,
      okModels
    );
    const alpha = models.find((m) => m.id === "alpha");
    const beta = models.find((m) => m.id === "beta");
    expect(alpha?.name).toBe("Alpha");
    expect(alpha?.contextWindow).toBe(4096);
    expect(alpha?.maxTokens).toBe(1024);
    expect(alpha?.reasoning).toBe(false);
    expect(beta?.reasoning).toBe(true);
    // A model with no metadata gets the assumed sizes, never a tiny cap that
    // truncates long reasoning turns (see ASSUMED_MAX_TOKENS).
    expect(beta?.contextWindow).toBe(128000);
    expect(beta?.maxTokens).toBe(32768);
    // Fetched models must speak the api the provider was configured with.
    expect(alpha?.api).toBe("openai-responses");
    expect(beta?.api).toBe("openai-responses");
  });

  it("reads max_model_len as the context window and still assumes the output cap", { timeout: 30_000 }, async () => {
    // The llama.cpp/omlx/vLLM shape: no completion-cap field at all. Reading
    // max_model_len as the output cap (or defaulting the cap low) cut a
    // 262144-context model's replies off at 8192 tokens of thinking.
    const credentials = freshCredentials();
    const respond: Respond = (url) =>
      url.endsWith("/v1/models")
        ? {
            status: 200,
            body: {
              data: [
                {
                  id: "qwen-large",
                  object: "model",
                  owned_by: "omlx",
                  model_type: "vlm",
                  max_model_len: 262144
                }
              ]
            }
          }
        : { status: 404, body: { error: "not found" } };
    const { models } = await refreshAgainstMock(
      (origin) => ({ id: "mock", name: "Mock", baseUrl: `${origin}/v1`, apiKey: "k", models: [] }),
      credentials,
      respond
    );
    const model = models.find((m) => m.id === "qwen-large");
    expect(model?.contextWindow).toBe(262144);
    expect(model?.maxTokens).toBe(32768);
  });

  it("reads stated input modalities and hides models that cannot chat", { timeout: 30_000 }, async () => {
    const credentials = freshCredentials();
    await credentials.modify("mock", () => Promise.resolve({ type: "api_key" as const, key: "k" }));
    const respond: Respond = (url) =>
      url.endsWith("/v1/models")
        ? {
            status: 200,
            body: {
              data: [
                // llama.cpp-family servers state nothing: text-only, to be safe.
                { id: "text-only", max_model_len: 262144 },
                // omlx states a vision-language model.
                { id: "vlm-model", model_type: "vlm", max_model_len: 262144 },
                // and a text-to-speech model, which cannot take a message.
                { id: "voice-model", model_type: "audio_tts", max_model_len: 131072 }
              ]
            }
          }
        : { status: 404, body: { error: "not found" } };

    const { models } = await refreshAgainstMock(
      (origin) => ({ id: "mock", name: "Mock", baseUrl: `${origin}/v1`, apiKey: "k" }),
      credentials,
      respond
    );
    expect(models.map((m) => m.id)).toEqual(["text-only", "vlm-model"]);
    expect(models.find((m) => m.id === "text-only")?.input).toEqual(["text"]);
    expect(models.find((m) => m.id === "vlm-model")?.input).toEqual(["text", "image"]);
  });

  it("lets a declared model override what the endpoint reported", { timeout: 30_000 }, async () => {
    const credentials = freshCredentials();
    await credentials.modify("mock", () => Promise.resolve({ type: "api_key" as const, key: "k" }));
    // pi-ai merges fetched models over declared ones by id, so without an
    // explicit override a Refresh would erase everything the user declared.
    const { models } = await refreshAgainstMock(
      (origin) => ({
        id: "mock",
        name: "Mock",
        baseUrl: `${origin}/v1`,
        apiKey: "k",
        models: [{ id: "alpha", input: ["text", "image"], maxTokens: 32768 }]
      }),
      credentials,
      okModels
    );
    const alpha = models.find((m) => m.id === "alpha");
    expect(alpha?.input).toEqual(["text", "image"]);
    expect(alpha?.maxTokens).toBe(32768);
    // Facts the declaration didn't mention still come from the endpoint.
    expect(alpha?.contextWindow).toBe(4096);
    // A model nobody declared keeps the fetched values.
    expect(models.find((m) => m.id === "beta")?.maxTokens).toBe(32768);
  });

  it("applies the provider's reasoning flag to fetched models, with an explicit endpoint statement winning", { timeout: 30_000 }, async () => {
    const credentials = freshCredentials();
    await credentials.modify("mock", () => Promise.resolve({ type: "api_key" as const, key: "k" }));
    const respond: Respond = (url) =>
      url.endsWith("/v1/models")
        ? {
            status: 200,
            body: {
              data: [
                // no reasoning statement -> the provider flag applies
                { id: "plain" },
                // explicit statement -> beats the provider flag in both directions
                { id: "says-no", reasoning: false },
                { id: "says-yes", capabilities: { reasoning: true } }
              ]
            }
          }
        : { status: 404, body: { error: "not found" } };

    const flagged = await refreshAgainstMock(
      (origin) => ({ id: "mock", name: "Mock", baseUrl: `${origin}/v1`, apiKey: "k", models: [], reasoning: true }),
      credentials,
      respond
    );
    const byId = Object.fromEntries(flagged.models.map((m) => [m.id, m.reasoning]));
    expect(byId).toEqual({ plain: true, "says-no": false, "says-yes": true });

    const unflagged = await refreshAgainstMock(
      (origin) => ({ id: "mock", name: "Mock", baseUrl: `${origin}/v1`, apiKey: "k", models: [] }),
      credentials,
      respond
    );
    const byId2 = Object.fromEntries(unflagged.models.map((m) => [m.id, m.reasoning]));
    expect(byId2).toEqual({ plain: false, "says-no": false, "says-yes": true });
  });
});

describe("fetched catalog persistence (model-catalog.json)", () => {
  it("survives a restart: offline restore, then a live refresh replaces it", { timeout: 60_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "electrocode-catalog-"));
    const catalogPath = join(dir, "model-catalog.json");
    try {
      const credentials = freshCredentials();
      await credentials.modify("mock", () => Promise.resolve({ type: "api_key" as const, key: "k" }));

      // Run 1: fetch the list from server A — it lands in the catalog file.
      const run1 = await refreshAgainstMock(
        (origin) => ({ id: "mock", name: "Mock", baseUrl: `${origin}/v1`, apiKey: "k", models: [] }),
        credentials,
        okModels,
        catalogPath
      );
      expect(run1.models.map((m) => m.id).sort()).toEqual(["alpha", "beta"]);

      // Run 2 (a new app run): fresh registry over the same catalog, restored
      // the way Runtime.init does it — offline, with zero network access.
      const hits: string[] = [];
      const server2 = createServer((req: IncomingMessage, res: ServerResponse) => {
        hits.push(req.url ?? "");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "gamma" }] }));
      });
      await new Promise<void>((resolve) => server2.listen(0, "127.0.0.1", resolve));
      const port = (server2.address() as AddressInfo).port;
      const def2 = { id: "mock", name: "Mock", baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: "k", models: [] };
      const registry2 = builtinModels({ credentials, modelsStore: createFileModelsStore(catalogPath) });
      registry2.setProvider(customProvider(credentials, def2));
      const restored = await registry2.refresh({ allowNetwork: false });
      expect(restored.errors.size).toBe(0);
      expect(hits).toEqual([]); // no network during the offline restore
      expect(registry2.getModels("mock").map((m) => m.id).sort()).toEqual(["alpha", "beta"]);

      // Run 3: the user hits refresh — the live list replaces the cache.
      const live = await registry2.refresh();
      expect(live.errors.size).toBe(0);
      expect(registry2.getModels("mock").map((m) => m.id)).toEqual(["gamma"]);

      // And the replacement is what the next app run restores.
      const registry3 = builtinModels({ credentials, modelsStore: createFileModelsStore(catalogPath) });
      registry3.setProvider(customProvider(credentials, def2));
      await registry3.refresh({ allowNetwork: false });
      expect(registry3.getModels("mock").map((m) => m.id)).toEqual(["gamma"]);

      server2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
