// Shared setup mirroring src/main/runtime.ts so the tests exercise the same
// provider wiring the app uses: pi-ai builtins + pi's models.json/auth.json
// + the app's own providers.json/credentials.json/settings.json.
//
// Portability: the live model tests run against the app's SAVED DEFAULT
// model (settings.json), so any developer with a configured default model
// can run them — no machine-specific provider hardcoding.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import {
  LayeredCredentialStore,
  readPiAuthJson,
  readPiModelsJson
} from "../../src/main/pi-config.js";
import { customProvider, piProvider } from "../../src/main/provider-build.js";
import { createFileModelsStore } from "../../src/main/models-store.js";
import { normalizeSettings } from "../../src/main/settings.js";

export function piDir() {
  return process.env.PI_CONFIG_DIR ?? join(homedir(), ".pi", "agent");
}

export function piModelsJson() {
  try {
    const parsed = JSON.parse(readFileSync(join(piDir(), "models.json"), "utf8"));
    return parsed?.providers ?? {};
  } catch {
    return {};
  }
}

/** The app's data dir, mirroring Electron's userData for this app name. */
export function appDataDir() {
  if (process.platform === "darwin") {
    return join(homedir(), "Library", "Application Support", "electrocode");
  }
  if (process.platform === "win32") {
    return join(process.env.APPDATA ?? "", "electrocode");
  }
  return join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "electrocode");
}

/** App-level keys (credentials.json) over pi's auth.json — like the app. */
export function appCredentials() {
  const store = new InMemoryCredentialStore();
  try {
    const parsed = JSON.parse(readFileSync(join(appDataDir(), "credentials.json"), "utf8"));
    for (const [providerId, credential] of Object.entries(parsed)) {
      if (credential && typeof credential === "object" && "type" in credential) {
        void store.modify(providerId, () => Promise.resolve(credential));
      }
    }
  } catch {
    /* first launch: no app-level keys */
  }
  return new LayeredCredentialStore(store, readPiAuthJson());
}

/** Custom providers the user added in the app (providers.json). */
export function appCustomProviders() {
  try {
    const parsed = JSON.parse(readFileSync(join(appDataDir(), "providers.json"), "utf8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * A models registry with every provider source the app registers, with the
 * cached dynamic model lists restored offline — exactly what Runtime.init
 * does, so tests see the same models the app does (a saved default on a
 * custom provider only exists in model-catalog.json).
 */
export async function buildModels() {
  const credentials = appCredentials();
  const models = builtinModels({
    credentials,
    modelsStore: createFileModelsStore(join(appDataDir(), "model-catalog.json"))
  });
  for (const [id, def] of Object.entries(readPiModelsJson())) {
    if (!def?.models?.length) continue;
    if (models.getProvider(id)) continue;
    try {
      models.setProvider(piProvider(credentials, def));
    } catch (error) {
      console.error(`[test] could not load pi provider ${id}`, error);
    }
  }
  for (const def of appCustomProviders()) {
    try {
      models.setProvider(customProvider(credentials, def));
    } catch (error) {
      console.error(`[test] could not load custom provider ${def.id}`, error);
    }
  }
  await models.refresh({ allowNetwork: false }); // restore cached lists, no network
  return models;
}

/**
 * The app's saved default model + thinking level (settings.json), normalized
 * the same way the app normalizes it. Returns the { model, thinkingLevel }
 * settings object, or null when no default model is saved.
 */
export function savedDefaultModel() {
  try {
    const parsed = JSON.parse(readFileSync(join(appDataDir(), "settings.json"), "utf8"));
    const settings = normalizeSettings(parsed);
    return settings.model ? settings : null;
  } catch {
    return null;
  }
}

/** Provider ids that can authenticate right now (getAuth, then checkAuth). */
export async function configuredProviders() {
  const models = await buildModels();
  try {
    await models.refresh(); // populate dynamically-fetched model lists
  } catch {
    /* offline endpoints: whatever is statically known still counts */
  }
  const out = [];
  for (const provider of models.getProviders()) {
    let configured = false;
    try {
      configured = Boolean(await models.getAuth(provider.id));
    } catch {
      configured = false;
    }
    if (!configured) {
      try {
        configured = Boolean((await models.checkAuth(provider.id)) ?? false);
      } catch {
        configured = false;
      }
    }
    if (configured) {
      out.push({
        provider: provider.id,
        models: provider
          .getModels()
          .filter((m) => !m.type || m.type === "chat")
          .map((m) => ({ id: m.id, reasoning: Boolean(m.reasoning) }))
      });
    }
  }
  return out;
}

/** The first omlx model if pi's config has one (used to gate live tests). */
export function omlxModel() {
  const def = piModelsJson().omlx;
  const model = def?.models?.[0];
  if (!def?.baseUrl || !model?.id) return null;
  return { provider: "omlx", modelId: String(model.id) };
}

export const hasOmLx = () => omlxModel() !== null;
