// Subagent tool: delegates a self-contained task to a child conversation
// owned by the calling tool task (pi-durable's "Abort and Subagents"
// pattern). Durable by construction: `replay: "safe"` plus an owner-edge
// lookup plus a deterministic requestId mean a post-crash rerun finds the
// same child and submission instead of starting a second subagent.
//
// Lifecycle comes from ownership: aborting the parent call aborts the child,
// the parent's turn is not idle while the child runs, and a failed or
// aborted call tears its child down. The child starts as a copy of the
// parent's agent (model, tools, cwd) minus this extension — subagents never
// nest.
//
// Electron-free: unit-tested in plain Node.
import { Type } from "@earendil-works/pi-ai";
import { configure, defineExtension, defineTool } from "@earendil-works/pi-durable";
import type { EntryRecord, Extension } from "@earendil-works/pi-durable";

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

export function createSubagentExtension(): Extension {
  const extension: Extension = defineExtension({
    name: "subagent",
    tools: [
      defineTool({
        name: "subagent",
        description:
          "Delegate a self-contained task to a subagent and wait for its answer. " +
          "The subagent starts fresh: it has the same model, tools, and working " +
          "directory as you, but none of this conversation, so the task must " +
          "carry every detail it needs (paths, findings, exact requirements). " +
          "You receive its final message verbatim. Good for well-scoped " +
          "research or verification work you do not need to steer turn by turn.",
        parameters: Type.Object({
          task: Type.String({
            description: "The complete, self-contained instructions for the subagent."
          })
        }),
        // A rerun after a restart reuses the child (owner edge) and its
        // submission (requestId) rather than starting another subagent.
        replay: "safe",
        execute: async (args, api, context) => {
          const child = await api.commit(async (tx) => {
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
          // Lets the UI attach to the child (the tool card's session button).
          await api.details({ conversationId: Number(child) }, context);
          const handle = await api.conversation(child, context);
          if (!handle) {
            return {
              output: [{ type: "text", text: "The subagent session could not be opened." }],
              isError: true
            };
          }
          const request = {
            type: "input",
            content: args.task,
            requestId: `subagent:${api.taskId}`
          } as const;
          const settled = await (await handle.submit(request, context)).wait(context);
          if (settled.status !== "done") {
            return {
              output: [
                {
                  type: "text",
                  text: "The subagent's run ended without an answer (stopped or failed)."
                }
              ],
              isError: true
            };
          }
          const { items } = await api.commit(
            (tx) => tx.scanEntries({ conversationId: child, order: "descending" }, 100),
            context
          );
          const answer = subagentAnswer(items);
          return answer.ok
            ? { output: [{ type: "text", text: answer.text }] }
            : {
                output: [{ type: "text", text: `The subagent ended without an answer: ${answer.error}` }],
                isError: true
              };
        }
      })
    ]
  });
  return extension;
}
