/**
 * Persistent catalog for dynamically-fetched model lists.
 *
 * pi-ai's Models registry only keeps a provider's fetched model list in
 * memory unless it is given a ModelsStore: without one, a custom provider's
 * models vanish on restart and the model menu stays empty. This file-backed
 * store keeps one JSON file (providerId → catalog entry) next to the other
 * app state; the registry restores it offline on startup and rewrites it
 * after every successful refresh.
 *
 * Electron-free on purpose (unit-tested in plain Node).
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { ModelsStore, ModelsStoreEntry } from "@earendil-works/pi-ai";

type Catalog = Record<string, ModelsStoreEntry>;

function isEntry(value: unknown): value is ModelsStoreEntry {
  return Boolean(value) && typeof value === "object" && Array.isArray((value as { models?: unknown }).models);
}

/** Loads lazily on first use; the catalog file is small (a few KB). */
export function createFileModelsStore(path: string): ModelsStore {
  let cache: Map<string, ModelsStoreEntry> | null = null;

  function load(): Map<string, ModelsStoreEntry> {
    if (cache) return cache;
    const map = new Map<string, ModelsStoreEntry>();
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as Catalog;
      for (const [id, entry] of Object.entries(parsed)) {
        if (isEntry(entry)) map.set(id, entry);
      }
    } catch {
      // First run or a corrupted catalog: start empty, the next refresh
      // repopulates it.
    }
    cache = map;
    return map;
  }

  function save(): void {
    if (!cache) return;
    try {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify(Object.fromEntries(cache)));
    } catch (error) {
      // Losing the cache is a UX hit, not a correctness one.
      console.error("[electrocode] saving the model catalog failed", error);
    }
  }

  return {
    async read(providerId: string): Promise<ModelsStoreEntry | undefined> {
      return load().get(providerId);
    },
    async write(providerId: string, entry: ModelsStoreEntry): Promise<void> {
      load().set(providerId, entry);
      save();
    },
    async delete(providerId: string): Promise<void> {
      load().delete(providerId);
      save();
    }
  };
}
