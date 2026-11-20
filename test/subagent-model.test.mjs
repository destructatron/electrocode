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

      // The result footer hands the model the session id for follow-ups.
      expect(JSON.stringify(resultEntry.model[0].content)).toContain(
        `[subagent session ${childId} — send follow-ups with sessionId ${childId}`
      );
    }
  );

  it(
    "follows up in an existing subagent session, which answers with its remembered context",
    { timeout: 420_000 },
    async () => {
      const conv = await harness.createConversation(
        { ownership: { kind: "ownerless" }, agent: { model: saved.model } },
        ctx
      );
      const marker = `recall-${randomUUID().slice(0, 8)}`;
      const task = `Remember this made-up word for later: ${marker}. Reply with exactly: ok`;

      // callIds already seen — a round's result is a *new* subagent result
      const seen = new Set();
      const newResult = async () => {
        const { items } = await conv.entries({ order: "descending" }, 100, undefined, ctx);
        const fresh = items.find(
          (e) =>
            e.kind === "pi.tool-result" &&
            e.model?.[0]?.toolName === "subagent" &&
            !seen.has(e.model[0].toolCallId)
        );
        if (fresh) seen.add(fresh.model[0].toolCallId);
        return fresh ?? null;
      };
      const round = async (content) => {
        const settled = await (await conv.submit({ type: "input", content }, ctx)).wait(ctx);
        return settled.status === "done" ? newResult() : null;
      };

      // Round 1: launch. The model decides whether to call the tool — retry.
      let spawn = null;
      for (let attempt = 0; attempt < 3 && !spawn; attempt++) {
        spawn = await round(
          attempt === 0
            ? `Use the subagent tool exactly once. Give it this task: "${task}".`
            : `Call the subagent tool now (no sessionId) with exactly this task: "${task}".`
        );
      }
      expect(spawn, "the model launched a subagent").toBeTruthy();
      const spawnedId = Number(
        JSON.stringify(spawn.model[0].content)?.match(/\[subagent session (\d+)/)?.[1]
      );
      expect(Number.isInteger(spawnedId) && spawnedId > 0).toBe(true);

      const { items: childrenBefore } = await harness.commit(
        (tx) => tx.scanConversations({ ownerConversationId: conv.id }, 50, undefined),
        ctx
      );

      // Round 2: follow up by id — the child must answer from its memory of
      // round 1, which only it has. That proves the message reached the SAME
      // session instead of a fresh one.
      let follow = null;
      for (let attempt = 0; attempt < 3 && !follow; attempt++) {
        follow = await round(
          `Use the subagent tool with sessionId ${spawnedId}. Give it this task: "What made-up word did I earlier ask you to remember? Reply with just that word." Do not answer the word yourself.`
        );
      }
      expect(follow, "the model sent the follow-up").toBeTruthy();
      expect(follow.model[0].isError).not.toBe(true);
      const followText = JSON.stringify(follow.model[0].content);
      expect(followText, "the subagent recalled the marker").toContain(marker);
      expect(followText).toContain(`[subagent session ${spawnedId}`);

      // The follow-up went to the existing child: no new sessions appeared,
      // and the marker lives in the child's own transcript.
      const { items: childrenAfter } = await harness.commit(
        (tx) => tx.scanConversations({ ownerConversationId: conv.id }, 50, undefined),
        ctx
      );
      expect(childrenAfter.length).toBe(childrenBefore.length);
      const child = await harness.conversation(
        childrenAfter.find((r) => Number(r.id) === spawnedId).id,
        ctx
      );
      const { items: childEntries } = await child.entries({ order: "descending" }, 100, undefined, ctx);
      expect(childEntries.filter((e) => e.kind === "pi.user").length).toBeGreaterThanOrEqual(2);
      expect(JSON.stringify(childEntries.filter((e) => e.kind === "pi.assistant"))).toContain(marker);

      // A hallucinated id is refused with guidance, not delivered elsewhere.
      // (Whether the model even tries the bogus id is up to it — retry, then
      // the refusal itself is deterministic tool behavior.)
      let refused = null;
      for (let attempt = 0; attempt < 3 && !refused; attempt++) {
        const result = await round(
          `Call the subagent tool exactly once with sessionId 999999 and task "ping" — yes, an id you were never given. Then report the tool result verbatim.`
        );
        if (result && JSON.stringify(result.model[0].content).includes("No subagent session 999999")) {
          refused = result;
        }
      }
      expect(refused, "the tool refused a sessionId it does not own").toBeTruthy();
      expect(refused.model[0].isError).toBe(true);
      // The refusal names the sessions that ARE addressable from here.
      expect(JSON.stringify(refused.model[0].content)).toContain(String(spawnedId));
    }
  );
});
