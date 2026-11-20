// Subagent tool: delegates work to a child conversation owned by the calling
// tool task (pi-durable's "Abort and Subagents" pattern), and messages an
// existing child when the result hands back its session id. Durable by
// construction: `replay: "safe"` plus an owner-edge lookup plus a
// deterministic requestId mean a post-crash rerun finds the same child and
// submission instead of starting a second run.
//
// Lifecycle comes from ownership, and ownership edges are permanent: the
// scheduler walks the subtree through settled tasks too, so the parent's
// abort/Esc reaches a child's live run even on a follow-up turn, and the
// parent's turn is not idle while the child runs. The child starts as a copy
// of the parent's agent (model, tools, cwd) minus this extension — subagents
// never nest.
//
// A follow-up whose target is not one of the calling conversation's children
// is rejected: session ids are only ever honored across the owner edge, so a
// hallucinated or borrowed id cannot inject prompts into unrelated sessions.
//
// Electron-free: unit-tested in plain Node.
import { Type } from "@earendil-works/pi-ai";
import { configure, defineExtension, defineTool } from "@earendil-works/pi-durable";
import type { ConversationId, EntryId, EntryRecord, Extension } from "@earendil-works/pi-durable";

export type SubagentAnswer =
  | { ok: true; text: string }
  | { ok: false; error: string };

function textBlocks(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (b): b is { type: "text"; text: string } =>
        !!b &&
        typeof b === "object" &&
        (b as { type?: unknown }).type === "text" &&
        typeof (b as { text?: unknown }).text === "string"
    )
    .map((b) => b.text)
    .join("\n")
    .trim();
}

/**
 * The subagent's answer from its transcript: the newest assistant entry that
 * carries text (mid-turn entries are tool calls without an answer). Entries
 * must be ordered newest first. The full text is returned un-truncated —
 * the parent needs everything the subagent's last message says.
 */
export function subagentAnswer(entries: readonly EntryRecord[]): SubagentAnswer {
  let failure = "the subagent ended without an answer";
  for (const entry of entries) {
    if (entry.kind !== "pi.assistant") continue;
    const message = entry.model?.[0] as
      | { content?: unknown; stopReason?: string; errorMessage?: string }
      | undefined;
    if (!message) continue;
    const text = textBlocks(message.content);
    if (text) return { ok: true, text };
    if (message.errorMessage) failure = message.errorMessage;
    else if (message.stopReason === "error" || message.stopReason === "aborted") {
      failure = `the subagent's run ${message.stopReason === "aborted" ? "was stopped" : "failed"}`;
    }
  }
  return { ok: false, error: failure };
}

/**
 * What a completed call returns to the model: the child's full final message
 * plus the session id, so a later turn can continue in that session — with
 * its context — by passing the id as `sessionId`.
 */
export function subagentReply(text: string, sessionId: number): string {
  return (
    `${text}\n\n[subagent session ${sessionId} — send follow-ups with ` +
    `sessionId ${sessionId} to continue with its full context]`
  );
}

/** Wording for a `sessionId` that is not one of this conversation's children. */
export function followupNotFound(sessionId: number, available: readonly number[]): string {
  return available.length === 0
    ? `No subagent session ${sessionId}: this conversation has not launched any subagent yet. ` +
      `Call subagent without a sessionId to launch one.`
    : `No subagent session ${sessionId} belongs to this conversation. ` +
      `Its subagent sessions: ${available.join(", ")}.`;
}

/** Repairs the mistakes models commonly make with `sessionId`. Pure. */
export function prepareSubagentArguments(args: unknown): { task: string; sessionId?: number } {
  const a = (args ?? {}) as { task?: unknown; sessionId?: unknown };
  const sessionId =
    typeof a.sessionId === "string" ? Number(a.sessionId.trim()) : a.sessionId;
  return {
    task: typeof a.task === "string" ? a.task : String(a.task ?? ""),
      ...(sessionId === undefined || sessionId === null ? {} : { sessionId: sessionId as number })
    };
}

export function createSubagentExtension(): Extension {
  const extension: Extension = defineExtension({
    name: "subagent",
    tools: [
      defineTool({
        name: "subagent",
        description:
          "Delegate a task to a subagent session and wait for its answer. " +
          "Without sessionId, launches a new subagent: it has the same model, " +
          "tools, and working directory as you, but none of this " +
          "conversation, so the task must carry every detail it needs (paths, " +
          "findings, exact requirements). You receive its final message " +
          "verbatim, followed by its session id. With sessionId (an id from a " +
          "result of this conversation), sends a follow-up that continues in " +
          "that same session — it remembers everything it did, so the " +
          "message can be short. Good for well-scoped research or targeted " +
          "reviews you may want to revisit, like asking a reviewer to fix " +
          "what it found.",
        parameters: Type.Object({
          task: Type.String({
            description:
              "What the subagent should do. Self-contained for a new " +
              "subagent; just the new instruction for a follow-up."
          }),
          sessionId: Type.Optional(
            Type.Number({
              description:
                "An existing subagent session from this conversation's " +
                "results, to continue it instead of launching a new one."
            })
          )
        }),
        prepareArguments: prepareSubagentArguments,
        // A rerun after a restart reuses the child (owner edge) and its
        // submission (requestId) rather than starting another subagent.
        replay: "safe",
        execute: async (args, api, context) => {
          const sessionId = args.sessionId;
          let sinceEntry: EntryId | undefined;
          let target: ConversationId;
          if (sessionId !== undefined) {
            // Only this conversation's own subagent sessions are addressable.
            const known = await api.commit(
              async (tx) =>
                (
                  await tx.scanConversations({ ownerConversationId: api.conversationId }, 200, undefined)
                ).items.map((record) => ({ id: record.id, num: Number(record.id) })),
              context
            );
            const hit = known.find((record) => record.num === sessionId);
            if (hit === undefined) {
              return {
                output: [
                  { type: "text", text: followupNotFound(sessionId, known.map((record) => record.num)) }
                ],
                isError: true
              };
            }
            // The follow-up's answer is the newest assistant text *committed
            // after this call started* — scanning the whole transcript could
            // return the previous turn's answer and look like a fresh one.
            const { items: newestFirst } = await api.commit(
              (tx) => tx.scanEntries({ conversationId: hit.id, order: "descending" }, 1),
              context
            );
            target = hit.id;
            sinceEntry = newestFirst[0]?.id;
          } else {
            target = await api.commit(async (tx) => {
              const existing = (await tx.scanConversations({ ownerTaskId: api.taskId }, 1)).items[0];
              if (existing) return existing.id;
              const created = await tx.createConversation({
                ownership: { kind: "task", taskId: api.taskId }
              });
              // Task-owned conversations copy the owner's agent; drop this
              // extension so a subagent cannot launch subagents.
              await configure(tx, created.id, { extensions: { remove: [extension] } });
              return created.id;
            }, context);
          }
          // Lets the UI attach to the child (the tool card's session button).
          await api.details({ conversationId: Number(target) }, context);
          const handle = await api.conversation(target, context);
          if (!handle) {
            return {
              output: [{ type: "text", text: "The subagent session could not be opened." }],
              isError: true
            };
          }
          const draft: Parameters<typeof handle.submit>[0] = {
            type: "input",
            content: args.task,
            requestId: `subagent:${api.taskId}`
          };
          // Queue behind whatever the child is doing — an earlier call, or a
          // message the user sent it directly from its session view.
          (draft as { whenBusy?: string }).whenBusy = "followUp";
          const settled = await (await handle.submit(draft, context)).wait(context);
          const { items } = await api.commit(
            (tx) =>
              tx.scanEntries(
                {
                  conversationId: target,
                  order: "descending",
                  ...(sinceEntry === undefined ? {} : { minEntryId: nextEntryId(sinceEntry) })
                },
                100
              ),
            context
          );
          const answer = subagentAnswer(items);
          const resolvedId = Number(target);
          return answer.ok
            ? { output: [{ type: "text", text: subagentReply(answer.text, resolvedId) }] }
            : {
                output: [
                  {
                    type: "text",
                    text: subagentReply(
                      `The subagent ended without an answer: ${answer.error}`,
                      resolvedId
                    )
                  }
                ],
                isError: true
              };
        }
      })
    ]
  });
  return extension;
}

/** Entry ids ascend by one per committed entry. */
function nextEntryId(id: EntryId): EntryId {
  return (Number(id) + 1) as EntryId;
}
