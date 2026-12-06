// Harness integration: storage, conversation lifecycle, watch, submit, scan.
// No model calls — exercises the durable runtime the app is built on.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Harness, createRegistry } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { buildModels, hasOmLx } from "./helpers/pi.mjs";

const ctx = BACKGROUND_CONTEXT;
let harness;
let dir;

beforeAll(async () => {
  dir = join(tmpdir(), `electrocode-test-${randomUUID()}`);
  mkdirSync(dir, { recursive: true });
  const storage = await openNodeSqliteStorage(join(dir, "test.sqlite"));
  harness = await Harness.open(storage, { models: await buildModels(), registry: createRegistry() }, ctx);
  harness.resume();
});

afterAll(async () => {
  await harness?.close(ctx);
  rmSync(dir, { recursive: true, force: true });
});

describe("pi-durable harness", () => {
  it("creates conversations and lists them via scanConversations", async () => {
    const a = await harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
    const { items } = await harness.commit(
      (tx) => tx.scanConversations({}, 100, undefined),
      ctx
    );
    expect(items.map((r) => Number(r.id))).toContain(Number(a.id));
  });

  it("commits a write entry and replays it back through entries()", async () => {
    const conv = await harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
    const watch = await conv.watch(ctx);
    const valuesSeen = [];
    watch.start((call) => {
      if (call.kind === "value") valuesSeen.push(call.value);
    });
    const sub = await conv.submit(
      {
        type: "input",
        content: "hello",
        entry: { kind: "app.test", data: { note: "no model test" }, model: [{ role: "user", content: "hello" }] }
      },
      ctx
    );
    const settled = await sub.wait(ctx);
    // A write entry with no model configured settles without an answer; what
    // matters is that the commit itself succeeded.
    expect(["done", "unanswered"]).toContain(settled.status);
    const { items } = await conv.entries({ order: "ascending" }, 100, undefined, ctx);
    expect(items.some((e) => e.kind === "app.test")).toBe(true);
    expect(valuesSeen.length).toBeGreaterThan(0);
    await watch.stop();
  });

  it.skipIf(!hasOmLx())("resolves pi's custom omlx provider with models and auth", async () => {
    const models = await buildModels();
    const ms = models.getModels("omlx");
    expect(ms.length).toBeGreaterThan(0);
    const auth = await models.getAuth("omlx");
    expect(auth).toBeTruthy();
    expect(auth.auth.apiKey).toBeTruthy();
  });
});
