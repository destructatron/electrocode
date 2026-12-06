// Deleting a session: deleteConversationRows must remove the conversation and
// everything it owns (entries, tasks, submissions, documents, record_ids)
// without touching sibling sessions, and the harness must stay usable.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Harness, createRegistry } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { buildModels } from "./helpers/pi.mjs";
import { deleteConversationRows } from "../src/main/db.js";

const ctx = BACKGROUND_CONTEXT;
let harness: Awaited<ReturnType<typeof Harness.open>>;
let dir: string;
let dbPath: string;

function tableRows(table: string): number {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  } finally {
    db.close();
  }
}

function conversationOwned(conversationId: number): Record<string, number> {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const count = (sql: string, ...params: number[]): number =>
      (db.prepare(sql).get(...params) as { n: number }).n;
    return {
      entries: count("SELECT COUNT(*) n FROM entries WHERE conversation_id = ?", conversationId),
      tasks: count("SELECT COUNT(*) n FROM tasks WHERE conversation_id = ?", conversationId),
      submissions: count("SELECT COUNT(*) n FROM submissions WHERE conversation_id = ?", conversationId),
      documents: count(
        "SELECT COUNT(*) n FROM documents WHERE (scope_kind = 'conversation' AND owner_id = ?) OR (scope_kind = 'task' AND owner_id IN (SELECT id FROM tasks WHERE conversation_id = ?))",
        conversationId,
        conversationId
      ),
      recordIds: count(
        "SELECT COUNT(*) n FROM record_ids WHERE (record_type = 'entry' AND id IN (SELECT id FROM entries WHERE conversation_id = ?)) OR (record_type = 'task' AND id IN (SELECT id FROM tasks WHERE conversation_id = ?)) OR (record_type = 'submission' AND id IN (SELECT id FROM submissions WHERE conversation_id = ?)) OR (record_type = 'conversation' AND id = ?)",
        conversationId,
        conversationId,
        conversationId,
        conversationId
      )
    };
  } finally {
    db.close();
  }
}

beforeAll(async () => {
  dir = join(tmpdir(), `electrocode-db-${randomUUID()}`);
  dbPath = join(dir, "test.sqlite");
  mkdirSync(dir, { recursive: true });
  const storage = await openNodeSqliteStorage(dbPath);
  harness = await Harness.open(storage, { models: await buildModels(), registry: createRegistry() }, ctx);
  harness.resume();
});

afterAll(async () => {
  await harness?.close(ctx);
  rmSync(dir, { recursive: true, force: true });
});

describe("deleteConversationRows", () => {
  it("removes a session's rows and leaves sibling sessions intact", async () => {
    const keep = await harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
    const doomed = await harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);

    // Give the doomed session real content: an entry, a submission, and the
    // task/submission bookkeeping a run would create.
    const watch = await doomed.watch(ctx);
    const sub = await doomed.submit(
      {
        type: "input",
        content: "hello",
        entry: { kind: "app.test", data: { note: "delete me" }, model: [{ role: "user", content: "hello" }] }
      },
      ctx
    );
    await sub.wait(ctx);
    await watch.stop();

    const id = Number(doomed.id);
    const keepId = Number(keep.id);
    const before = conversationOwned(id);
    expect(before.entries).toBeGreaterThan(0);
    expect(before.documents).toBeGreaterThan(0);

    deleteConversationRows(dbPath, id);

    // Every row owned by the deleted conversation is gone.
    const after = conversationOwned(id);
    for (const [table, n] of Object.entries(after)) expect(n, table).toBe(0);
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const conv = db.prepare("SELECT id FROM conversations WHERE id = ?").get(id);
      expect(conv).toBeUndefined();
    } finally {
      db.close();
    }

    // Sibling session survives through both raw SQL and the harness. Point
    // reads are served from the Session's record cache (pi-durable 1.5.0+),
    // so a row deleted here behind the harness's back may stay cached for a
    // point read; scans read storage directly, and every app list/delete
    // path goes through scans.
    const db2 = new DatabaseSync(dbPath, { readOnly: true });
    try {
      expect(db2.prepare("SELECT id FROM conversations WHERE id = ?").get(keepId)).toBeDefined();
    } finally {
      db2.close();
    }
    const { items } = await harness.commit(
      (tx) => tx.scanConversations({}, 100, undefined),
      ctx
    );
    const listed = items.map((r) => Number(r.id));
    expect(listed).toContain(keepId);
    expect(listed).not.toContain(id);
    const kept = await harness.conversation(keep.id, ctx);
    expect(kept).toBeDefined();
  });
});
