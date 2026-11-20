import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import {
  LayeredCredentialStore,
  readPiAuthJson,
  readPiModelsJson,
  toPiAiModel
} from "../src/main/pi-config.js";

const OMLX_DEF = {
  baseUrl: "https://example.test/v1",
  apiKey: "static-key",
  api: "openai-completions",
  models: [{ id: "m1", name: "M One", contextWindow: 1000, maxTokens: 100, reasoning: true }]
};

let dir: string;
let prevDir: string | undefined;
let authPath: string;

beforeEach(() => {
  prevDir = process.env.PI_CONFIG_DIR;
  dir = mkdtempSync(join(tmpdir(), "electrocode-pi-"));
  process.env.PI_CONFIG_DIR = dir;
  authPath = join(dir, "auth.json");
  writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: { omlx: OMLX_DEF } }));
  writeFileSync(authPath, JSON.stringify({ omlx: { type: "api_key", key: "pi-key" } }));
});

afterEach(() => {
  if (prevDir === undefined) delete process.env.PI_CONFIG_DIR;
  else process.env.PI_CONFIG_DIR = prevDir;
  rmSync(dir, { recursive: true, force: true });
});

describe("pi config readers", () => {
  it("reads custom providers from models.json", () => {
    const providers = readPiModelsJson();
    expect(providers.omlx?.baseUrl).toBe(OMLX_DEF.baseUrl);
    expect(providers.omlx?.models).toHaveLength(1);
    expect(providers.omlx?.apiKey).toBe("static-key");
  });
  it("reads credentials from auth.json", () => {
    expect(readPiAuthJson().omlx).toEqual({ type: "api_key", key: "pi-key" });
  });
  it("tolerates missing files", () => {
    rmSync(join(dir, "models.json"));
    rmSync(authPath);
    expect(readPiModelsJson()).toEqual({});
    expect(readPiAuthJson()).toEqual({});
  });
});

describe("LayeredCredentialStore", () => {
  it("falls back to pi's auth.json when the app has no credential", async () => {
    const store = new LayeredCredentialStore(new InMemoryCredentialStore(), readPiAuthJson());
    expect(await store.read("omlx")).toEqual({ type: "api_key", key: "pi-key" });
    expect(await store.appKey("omlx")).toBeUndefined();
  });

  it("prefers the app-level credential and never writes pi's file", async () => {
    const store = new LayeredCredentialStore(new InMemoryCredentialStore(), readPiAuthJson());
    await store.modify("omlx", async () => ({ type: "api_key", key: "app-key" }));
    expect(await store.read("omlx")).toEqual({ type: "api_key", key: "app-key" });
    expect(await store.appKey("omlx")).toBe("app-key");
    // pi's file must be untouched
    expect(JSON.parse(readFileSync(authPath, "utf8"))).toEqual({ omlx: { type: "api_key", key: "pi-key" } });
  });

  it("app-level delete falls back to pi again", async () => {
    const store = new LayeredCredentialStore(new InMemoryCredentialStore(), readPiAuthJson());
    await store.modify("omlx", async () => ({ type: "api_key", key: "app-key" }));
    await store.delete("omlx");
    expect(await store.read("omlx")).toEqual({ type: "api_key", key: "pi-key" });
  });

  it("lists credentials from both layers", async () => {
    const store = new LayeredCredentialStore(new InMemoryCredentialStore(), readPiAuthJson());
    const list = await store.list();
    expect(list.map((i) => i.providerId)).toContain("omlx");
    await store.modify("other", async () => ({ type: "api_key", key: "k" }));
    expect((await store.list()).map((i) => i.providerId).sort()).toEqual(["omlx", "other"]);
  });

  it("modify sees the layered current value", async () => {
    const store = new LayeredCredentialStore(new InMemoryCredentialStore(), readPiAuthJson());
    let seen: unknown;
    await store.modify("omlx", async (current) => {
      seen = current;
      return current;
    });
    expect(seen).toEqual({ type: "api_key", key: "pi-key" });
  });
});

describe("toPiAiModel", () => {
  it("maps a pi model onto a pi-ai model", () => {
    const def = readPiModelsJson().omlx;
    const model = toPiAiModel(def, def.models[0]);
    expect(model.provider).toBe("omlx");
    expect(model.baseUrl).toBe(OMLX_DEF.baseUrl);
    expect(model.id).toBe("m1");
  });
});
