import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AppSettings, ModelRef, SettingsPatch, ThinkingLevel } from "@shared/ipc.js";
import { webSearchProviderIds } from "./web-tools.js";

const THINKING_LEVELS: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high"];

export const DEFAULT_SETTINGS: AppSettings = {
  model: null,
  thinkingLevel: null,
  webSearchProvider: null
};

function settingsPath(dataDir: string): string {
  return join(dataDir, "settings.json");
}

/** Drop any part of `raw` that is not a valid settings value. */
export function normalizeSettings(raw: unknown): AppSettings {
  const out: AppSettings = { model: null, thinkingLevel: null, webSearchProvider: null };
  if (!raw || typeof raw !== "object") return out;
  const value = raw as Record<string, unknown>;

  const model = value.model;
  if (
    model &&
    typeof model === "object" &&
    typeof (model as ModelRef).provider === "string" &&
    (model as ModelRef).provider.length > 0 &&
    typeof (model as ModelRef).modelId === "string" &&
    (model as ModelRef).modelId.length > 0
  ) {
    out.model = { provider: (model as ModelRef).provider, modelId: (model as ModelRef).modelId };
  }

  const level = value.thinkingLevel;
  if (typeof level === "string" && (THINKING_LEVELS as readonly string[]).includes(level)) {
    out.thinkingLevel = level as ThinkingLevel;
  }

  // Only registered backends (duckduckgo today; tavily/firecrawl register
  // in web-tools.ts) — unknown ids fall back to the default.
  const provider = value.webSearchProvider;
  if (
    typeof provider === "string" &&
    webSearchProviderIds().includes(provider.toLowerCase())
  ) {
    out.webSearchProvider = provider.toLowerCase();
  }
  return out;
}

/** Load persisted settings; missing or unreadable files yield the defaults. */
export function loadSettings(dataDir: string): AppSettings {
  try {
    return normalizeSettings(JSON.parse(readFileSync(settingsPath(dataDir), "utf8")));
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

/** Persist settings; returns the normalized values that were written. */
export function saveSettings(dataDir: string, settings: AppSettings): AppSettings {
  const normalized = normalizeSettings(settings);
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(settingsPath(dataDir), JSON.stringify(normalized, null, 2));
  return normalized;
}

/** Merge a patch over current settings (absent keys are unchanged). */
export function applyPatch(current: AppSettings, patch: SettingsPatch): AppSettings {
  return {
    model: patch.model !== undefined ? patch.model : current.model,
    thinkingLevel: patch.thinkingLevel !== undefined ? patch.thinkingLevel : current.thinkingLevel,
    webSearchProvider:
      patch.webSearchProvider !== undefined ? patch.webSearchProvider : current.webSearchProvider
  };
}
