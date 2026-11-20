import { homedir } from "node:os";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import type {
  ApiKeyCredential,
  Credential,
  CredentialInfo,
  CredentialStore,
  ProviderHeaders
} from "@earendil-works/pi-ai";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import type { Model, OpenAICompletionsCompat, OpenAIResponsesCompat } from "@earendil-works/pi-ai";

export type PiCustomProviderDef = {
  id: string;
  baseUrl?: string;
  apiKey?: string;
  api?: string;
  headers?: Record<string, string>;
  /** Provider-level compat overrides from pi's models.json. */
  compat?: Record<string, unknown>;
  models: Record<string, unknown>[];
};

export function piDir(): string {
  return process.env.PI_CONFIG_DIR ?? join(homedir(), ".pi", "agent");
}

/** The shape pi writes: { "<providerId>": Credential }. */
export function readPiAuthJson(): Record<string, Credential> {
  try {
    const raw = readFileSync(join(piDir(), "auth.json"), "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, Credential>;
    }
  } catch {
    /* missing or unreadable — treat as empty */
  }
  return {};
}

export function readPiModelsJson(): Record<string, PiCustomProviderDef> {
  try {
    const raw = readFileSync(join(piDir(), "models.json"), "utf8");
    const parsed: unknown = JSON.parse(raw);
    const providersObj = (parsed as { providers?: unknown } | null)?.providers;
    if (providersObj && typeof providersObj === "object") {
      const providers: Record<string, PiCustomProviderDef> = {};
      for (const [id, value] of Object.entries(providersObj as Record<string, unknown>)) {
        if (!value || typeof value !== "object" || !Array.isArray((value as { models?: unknown }).models)) continue;
        const v = value as {
          baseUrl?: string;
          apiKey?: string;
          api?: string;
          headers?: Record<string, string>;
          compat?: Record<string, unknown>;
          models: Record<string, unknown>[];
        };
        providers[id] = {
          id,
          baseUrl: v.baseUrl,
          apiKey: v.apiKey,
          api: v.api,
          headers: v.headers,
          compat: v.compat,
          models: v.models
        };
      }
      return providers;
    }
  } catch {
    /* no custom models */
  }
  return {};
}

/**
 * A CredentialStore layered over an optional app-level file (primary) and pi's
 * auth.json (read-only fallback). Writes go to the app store, so pi's file is
 * never touched; pi's existing credentials are still used for requests.
 */
export class LayeredCredentialStore implements CredentialStore {
  private app: InMemoryCredentialStore;
  private pi: Record<string, Credential>;

  constructor(app: InMemoryCredentialStore, pi: Record<string, Credential>) {
    this.app = app;
    this.pi = pi;
  }

  /** Re-read pi's auth.json (e.g. after the user edited it in pi). */
  refreshPi(pi: Record<string, Credential>): void {
    this.pi = pi;
  }

  async read(providerId: string): Promise<Credential | undefined> {
    return (await this.app.read(providerId)) ?? this.pi[providerId];
  }

  async list(): Promise<readonly CredentialInfo[]> {
    const map = new Map<string, CredentialInfo>();
    for (const info of await this.app.list()) map.set(info.providerId, info);
    for (const [providerId, credential] of Object.entries(this.pi)) {
      if (credential && typeof credential === "object" && "type" in credential) {
        map.set(providerId, { providerId, type: credential.type });
      }
    }
    return [...map.values()];
  }

  async modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>
  ): Promise<Credential | undefined> {
    return this.app.modify(providerId, async (current) => fn(current ?? this.pi[providerId]));
  }

  async delete(providerId: string): Promise<void> {
    await this.app.delete(providerId);
  }

  /** App-level key for a provider, if one was entered in this app. */
  appKey(providerId: string): Promise<string | undefined> {
    return this.app.read(providerId).then((c) => (c && c.type === "api_key" ? c.key : undefined));
  }
}

export type { ApiKeyCredential, ProviderHeaders };

/**
 * Map a pi models.json provider onto pi-ai's createProvider input. The static
 * apiKey from pi's file is a last-resort fallback; stored credentials (app or
 * pi's auth.json) win through the credential store.
 */
export function piModelCompat(provider: PiCustomProviderDef, model: Record<string, unknown>): unknown {
  const base = (model.compat as Record<string, unknown> | undefined) ?? {};
  return { ...(provider.compat ?? {}), ...base };
}

export function toPiAiModel(
  provider: PiCustomProviderDef,
  model: Record<string, unknown>
): Model<"openai-completions" | "openai-responses" | "anthropic-messages"> {
  return {
    ...(model as Record<string, unknown>),
    provider: provider.id as never,
    baseUrl: provider.baseUrl ?? "",
    compat: piModelCompat(provider, model) as
      | OpenAICompletionsCompat
      | OpenAIResponsesCompat
      | undefined
  } as unknown as Model<"openai-completions" | "openai-responses" | "anthropic-messages">;
}
