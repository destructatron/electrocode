/**
 * File-backed model catalog store (test/models-store.test.ts)
 *
 * The fetched model lists live here between app runs (model-catalog.json);
 * without a store, pi-ai keeps them in memory only and the model menu is
 * empty after a restart.
 */
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import type { ModelsStoreEntry } from "@earendil-works/pi-ai";
import { createFileModelsStore } from "../src/main/models-store.js";

const dir = mkdtempSync(join(tmpdir(), "electrocode-catalog-"));
const path = join(dir, "model-catalog.json");

const entry: ModelsStoreEntry = {
  models: [
    {
      id: "alpha",
      name: "Alpha",
      api: "openai-completions",
      provider: "mock",
      reasoning: false,
      input: ["text"],
      contextWindow: 8192,
      maxTokens: 1024,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
    } as never
  ],
  checkedAt: 1234
};

afterEach(() => {
  rmSync(path, { force: true });
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("file models store", () => {
  it("round-trips entries and survives a new store instance", async () => {
    const store = createFileModelsStore(path);
    expect(await store.read("mock")).toBeUndefined(); // no file yet

    await store.write("mock", entry);
    expect(await store.read("mock")).toEqual(entry);

    // A new instance (a new app run) reads what the old one wrote.
    const again = createFileModelsStore(path);
    expect(await again.read("mock")).toEqual(entry);
  });

  it("deletes entries", async () => {
    const store = createFileModelsStore(path);
    await store.write("mock", entry);
    await store.delete("mock");
    expect(await store.read("mock")).toBeUndefined();
    expect(readFileSync(path, "utf8")).toBe("{}");
  });

  it("treats a corrupted catalog as empty and keeps working", async () => {
    writeFileSync(path, "{ not json");
    const store = createFileModelsStore(path);
    expect(await store.read("mock")).toBeUndefined();
    await store.write("mock", entry);
    expect(await store.read("mock")).toEqual(entry);
  });

  it("ignores entries without a models array", async () => {
    writeFileSync(path, JSON.stringify({ broken: { models: "nope" }, ok: entry }));
    const store = createFileModelsStore(path);
    expect(await store.read("broken")).toBeUndefined();
    expect(await store.read("ok")).toEqual(entry);
  });
});
