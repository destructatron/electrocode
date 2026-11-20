// Settings persistence: load/save/normalize of the app-wide defaults
// (default model, default thinking level, web search provider). Pure
// node:fs — no electron.
import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  applyPatch,
  DEFAULT_SETTINGS,
  loadSettings,
  normalizeSettings,
  saveSettings
} from "../src/main/settings.js";

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), `electrocode-settings-${randomUUID()}`));
}

describe("settings persistence", () => {
  it("returns the defaults when no settings file exists", () => {
    const dir = tempDir();
    try {
      expect(loadSettings(dir)).toEqual({
        model: null,
        thinkingLevel: null,
        webSearchProvider: null
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("round-trips saved settings", () => {
    const dir = tempDir();
    try {
      const settings = {
        model: { provider: "omlx", modelId: "some-model" },
        thinkingLevel: "medium" as const,
        webSearchProvider: null
      };
      const saved = saveSettings(dir, settings);
      expect(saved).toEqual(settings);
      expect(loadSettings(dir)).toEqual(settings);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("recovers from a corrupted settings file", () => {
    const dir = tempDir();
    try {
      writeFileSync(join(dir, "settings.json"), "{ not json");
      expect(loadSettings(dir)).toEqual(DEFAULT_SETTINGS);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("normalizes invalid values out", () => {
    expect(normalizeSettings({ model: { provider: "", modelId: "x" } }).model).toBeNull();
    expect(normalizeSettings({ model: { provider: "p" } }).model).toBeNull();
    expect(normalizeSettings({ thinkingLevel: "yolov" }).thinkingLevel).toBeNull();
    expect(normalizeSettings("junk")).toEqual({
      model: null,
      thinkingLevel: null,
      webSearchProvider: null
    });
    expect(normalizeSettings({ model: null, thinkingLevel: null })).toEqual({
      model: null,
      thinkingLevel: null,
      webSearchProvider: null
    });
  });

  it("validates the web search provider against the registry", () => {
    expect(normalizeSettings({ webSearchProvider: "duckduckgo" }).webSearchProvider).toBe(
      "duckduckgo"
    );
    expect(normalizeSettings({ webSearchProvider: "DUCKDUCKGO" }).webSearchProvider).toBe(
      "duckduckgo"
    );
    expect(normalizeSettings({ webSearchProvider: "no-such-provider" }).webSearchProvider).toBeNull();
    expect(normalizeSettings({ webSearchProvider: 42 }).webSearchProvider).toBeNull();
  });

  it("applies patches over current settings", () => {
    const current = {
      model: { provider: "p", modelId: "m" } as const,
      thinkingLevel: "low" as const,
      webSearchProvider: "duckduckgo" as const
    };
    expect(applyPatch(current, {})).toEqual(current);
    expect(applyPatch(current, { model: null }).model).toBeNull();
    expect(applyPatch(current, { model: null }).thinkingLevel).toBe("low");
    expect(applyPatch(current, { thinkingLevel: "high" }).thinkingLevel).toBe("high");
    expect(applyPatch(current, { thinkingLevel: "high" }).model).toEqual({ provider: "p", modelId: "m" });
    expect(applyPatch(current, { webSearchProvider: null }).webSearchProvider).toBeNull();
  });
});
