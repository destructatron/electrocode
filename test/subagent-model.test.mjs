// Real-model subagent round trip: the parent delegates through the subagent
// tool, the child conversation answers, and the child's final message comes
// back verbatim as the parent's tool result. Same gating and portability
// story as model.test.mjs: the saved default model, skipped when absent.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Harness, createRegistry } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { buildModels, savedDefaultModel } from "./helpers/pi.mjs";
import { createSubagentExtension } from "../src/main/subagent.js";

const ctx = BACKGROUND_CONTEXT;
const saved = savedDefaultModel();

describe.skipIf(!saved)("subagent round trip with a real model (saved default model)", () => {
  let harness;
  let dir;

  beforeAll(async () => {
    dir = join(tmpdir(), `electrocode-subagent-${randomUUID()}`);
    mkdirSync(dir, { recursive: true });
    const registry = createRegistry();
    registry.install(createSubagentExtension());
    const storage = await openNodeSqliteStorage(join(dir, "subagent.sqlite"));
    harness = await Harness.open(
      storage,
      {
        models: await buildModels(),
        registry,
        env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd ?? process.cwd() }),
        settings: { progress: { partialIntervalMs: 100, outputIntervalMs: 100 } }
      },
      ctx
    );
    harness.resume();
  }, 120_000);

  afterAll(async () => {
    await harness?.close(ctx);
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it(
    "delegates to a subagent session and returns its answer to the parent",
    { timeout: 280_000 },
    async () => {
      const conv = await harness.createConversation(
        { ownership: { kind: "ownerless" }, agent: { model: saved.model } },
        ctx
      );
      // A made-up word the child cannot know and the parent will not invent.
      const marker = `subword-${randomUUID().slice(0, 8)}`;
      const task = `Reply with exactly this made-up word and nothing else: ${marker}`;

      // The model decides whether to call the tool; the local server can
      // also fail a run — retry like the other live tests before asserting.
      let resultEntry = null;
      for (let attempt = 0; attempt < 3 && !resultEntry; attempt++) {
        const content =
          attempt === 0
            ? `Use the subagent tool exactly once. Give it this task: "${task}". Then repeat what the tool returned.`
            : `You did not call the subagent tool. Call it now with this task: "${task}". Do not answer with the word yourself until the tool result arrives; then repeat the tool result exactly.`;
        const settled = await (await conv.submit({ type: "input", content }, ctx)).wait(ctx);
        if (settled.status !== "done") continue;
        const { items } = await conv.entries({ order: "descending" }, 50, undefined, ctx);
        resultEntry =
          items.find((e) => e.kind === "pi.tool-result" && e.model?.[0]?.toolName === "subagent") ??
          null;
      }
      expect(resultEntry, "the model used the subagent tool").toBeTruthy();
      expect(resultEntry.model[0].isError).not.toBe(true);
      // The child's answer — the marker — is the tool result the parent sees.
      expect(JSON.stringify(resultEntry.model[0].content)).toContain(marker);

      // The child session exists and is linked by the task-ownership edge —
      // the same edge the app's session list filters on (hidden from it) and
      // deleteSession cascades through.
      const { items: children } = await harness.commit(
        (tx) => tx.scanConversations({ ownerConversationId: conv.id }, 10, undefined),
        ctx
      );
      expect(children.length).toBeGreaterThan(0);
      const childId = Number(children[0].id);
      expect(children[0].owner?.taskId).toBeDefined();

      // The tool card's "View subagent session" button keys off the details
      // the tool published on the call — stored on the result's model message.
      const details = resultEntry.model?.[0]?.details;
      expect(Number(details?.conversationId)).toBe(childId);

      // The child answered its task in its own transcript.
      const child = await harness.conversation(children[0].id, ctx);
      const { items: childEntries } = await child.entries({ order: "descending" }, 50, undefined, ctx);
      const childAnswer = childEntries.find((e) => e.kind === "pi.assistant");
      expect(childAnswer.model[0].content && JSON.stringify(childAnswer.model[0].content)).toContain(
        marker
      );
    }
  );
});
