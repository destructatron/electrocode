import type {
  AnnouncementEventId,
  AnnouncementSettings,
  EntryView,
  EntryModelMessage,
  LiveView
} from "@shared/ipc.js";
import { renderedMarkdownText } from "./markdown-text.js";

/**
 * Whether an announcement event fires. A missing key (or a missing record —
 * callers and tests may pass neither) means on: settings silence chatter,
 * never errors.
 */
function announced(announcements: AnnouncementSettings | null | undefined, id: AnnouncementEventId): boolean {
  return announcements?.[id] !== false;
}

/** Extract plain text from a user/assistant content value (string or blocks). */
export function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        if (typeof block === "string") return block;
        if (block && typeof block === "object") {
          const b = block as Record<string, unknown>;
          if (b.type === "text" && typeof b.text === "string") return b.text;
          if (b.type === "toolCall") return "";
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

export function userText(entry: EntryView): string {
  const message = entry.model?.[0] as EntryModelMessage | undefined;
  return contentText((message as { content?: unknown } | undefined)?.content ?? "");
}

export type Block =
  | { type: "text"; text: string }
  | { type: "thinking"; text: string }
  | { type: "toolCall"; id: string; name: string; arguments: unknown };

export function assistantBlocks(entry: EntryView): Block[] {
  const message = entry.model?.[0] as EntryModelMessage | undefined;
  const content = (message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return [{ type: "text", text: contentText(content) }];
  const blocks: Block[] = [];
  for (const raw of content) {
    if (!raw || typeof raw !== "object") continue;
    const b = raw as Record<string, unknown>;
    if (b.type === "text" && typeof b.text === "string") blocks.push({ type: "text", text: b.text });
    else if (b.type === "thinking" && typeof b.thinking === "string")
      blocks.push({ type: "thinking", text: b.thinking });
    else if (b.type === "toolCall")
      blocks.push({
        type: "toolCall",
        id: String(b.id ?? ""),
        name: String(b.name ?? "tool"),
        arguments: b.arguments ?? b.args ?? {}
      });
  }
  return blocks;
}

export type AssistantFailure =
  | { kind: "error" | "aborted"; detail: string }
  | {
      kind: "length";
      /** The response carries answer text, so it was cut off partway through. */
      producedText: boolean;
      /** The response carries a reasoning trace. */
      producedThinking: boolean;
    };

/**
 * Why an assistant response ended badly. Providers report failures on the
 * assistant message itself (`errorMessage`, a stop reason of `error` /
 * `aborted` with no message, or a `length` stop reason — the response hit the
 * model's output ceiling), and the runtime commits each of those as an
 * ordinary finished entry. The UI has to show them, otherwise a failed turn is
 * an empty bubble that reads as a normal "Assistant responded".
 */
export function assistantFailure(entry: EntryView): AssistantFailure | null {
  const message = (entry.model?.[0] ?? {}) as Record<string, unknown>;
  const stopReason = typeof message.stopReason === "string" ? message.stopReason : "";
  const detail =
    typeof message.errorMessage === "string" ? message.errorMessage.replace(/\s+/g, " ").trim() : "";
  if (detail) return stopReason === "aborted" ? { kind: "aborted", detail } : { kind: "error", detail };
  if (stopReason === "error" || stopReason === "aborted") return { kind: stopReason, detail: "" };
  // A response that ran out of output tokens ends cleanly as far as the
  // provider is concerned — no error, and the turn is not a failure for the
  // runtime — so nothing else surfaces it. Reasoning shares the output
  // ceiling, which is why the common shape is a long thinking trace and no
  // answer at all.
  if (stopReason === "length") {
    const blocks = assistantBlocks(entry);
    return {
      kind: "length",
      producedText: blocks.some((b) => b.type === "text" && b.text.trim() !== ""),
      producedThinking: blocks.some((b) => b.type === "thinking" && b.text.trim() !== "")
    };
  }
  return null;
}

/**
 * How a failure reads — the single source for both the on-screen card and the
 * accessible name, so the two never word it differently.
 */
export function assistantFailureText(failure: AssistantFailure, maxText = 400): string {
  if (failure.kind === "length") {
    const cutoff = "Answer cut off by the model's output limit";
    if (failure.producedText) return cutoff;
    return failure.producedThinking
      ? `${cutoff} before it produced any text. All of it went to reasoning`
      : `${cutoff} before it produced any text`;
  }
  const detail = truncate(failure.detail, maxText);
  if (failure.kind === "aborted") return detail ? `Answer stopped: ${detail}` : "Answer stopped before it finished";
  return detail ? `Provider error: ${detail}` : "Provider error: no message from the model";
}

export function toolResultInfo(entry: EntryView): {
  toolName: string;
  isError: boolean;
  text: string;
  details: unknown;
} {
  const message = entry.model?.[0] as EntryModelMessage | undefined;
  const m = (message ?? {}) as Record<string, unknown>;
  return {
    toolName: String(m.toolName ?? "tool"),
    isError: Boolean(m.isError),
    text: contentText(m.content),
    // The harness stores a settled result's details on the model message
    // (`appendToolResult`); `data` only carries diagnostics.
    details: m.details ?? (entry.data as Record<string, unknown> | undefined)?.details
  };
}

function wordCut(text: string): string {
  // Don't cut a word in half: back up to the last space if there is one.
  const at = text.lastIndexOf(" ");
  return at > Math.floor(text.length / 2) ? text.slice(0, at) : text;
}

export function truncate(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${wordCut(flat.slice(0, max))}…` : flat;
}

/**
 * Summary of an assistant entry. `visibleThinking` is the thinking text that
 * is currently expanded in the UI; only *visible* thinking is included, so
 * the accessible name never exposes content the screen isn't showing.
 * `maxText` caps the answer text — pass Number.POSITIVE_INFINITY for the
 * full (un-truncated) text used when the user toggles verbose reading.
 */
export function assistantSummary(entry: EntryView, visibleThinking = "", maxText = 400): string {
  const blocks = assistantBlocks(entry);
  const calls = blocks.filter((b) => b.type === "toolCall");
  // The screen shows rendered markdown, so the name mirrors the rendered
  // text (link text, no markers) — not the markdown source.
  const text = blocks
    .filter((b) => b.type === "text")
    .map((b) => renderedMarkdownText(b.text))
    .join("\n")
    .trim();
  const thinking = visibleThinking.trim();
  // The reasoning trace is included in full: when it is toggled on, the UI
  // shows the entire trace, so the accessible name does too.
  const prefix = thinking ? `Thinking: ${thinking.replace(/[.!?]+$/, "")}. ` : "";
  const failure = assistantFailure(entry);
  const answer = text ? `Assistant: ${truncate(text, maxText)}` : "";
  const callPhrase =
    calls.length === 0
      ? ""
      : calls.length === 1
        ? `the ${calls[0].name} tool`
        : `${calls.length} tools: ${calls.map((c) => c.name).join(", ")}`;
  const callsPart = callPhrase
    ? answer
      ? `Then calls ${callPhrase}`
      : `Assistant calls ${callPhrase}`
    : "";
  const failurePart = failure ? assistantFailureText(failure, maxText) : "";
  const parts = [answer, callsPart, failurePart].filter(Boolean);
  return parts.length ? `${prefix}${parts.join(". ")}` : prefix ? prefix.trimEnd() : "Assistant responded";
}

/** Human summary of a new entry, for the live region. `announcements` gates
 *  which events fire; failed/truncated responses always announce, whatever
 *  the toggles say (a silenced error is a swallowed error). */
export function announceEntry(
  entry: EntryView,
  announcements?: AnnouncementSettings | null
): string {
  switch (entry.kind) {
    case "pi.user": {
      if (!announced(announcements, "userMessages")) return "";
      // Rendered text, like the screen: no markdown syntax in the name.
      const text = renderedMarkdownText(userText(entry));
      return text ? `You: ${truncate(text, 200)}` : "You sent a message";
    }
    // New entries render with thinking collapsed, so the summary excludes
    // hidden thinking content (MessageItem adds it back when expanded).
    // A failed or truncated response is a turn result, not chatter.
    case "pi.assistant":
      if (!announced(announcements, "assistantMessages") && !assistantFailure(entry)) return "";
      return assistantSummary(entry);
    case "pi.tool-result": {
      const info = toolResultInfo(entry);
      // Tool failures always announce — like the other failure paths.
      if (!info.isError && !announced(announcements, "toolResults")) return "";
      if (info.isError) return `The ${info.toolName} tool failed: ${truncate(info.text, 200)}`;
      // The tool card shows its output, so the announcement includes a snippet.
      return info.text
        ? `The ${info.toolName} tool returned: ${truncate(info.text, 150)}`
        : `The ${info.toolName} tool finished`;
    }
    case "pi.compaction":
      return announced(announcements, "contextChanges")
        ? "Earlier conversation was summarized"
        : "";
    case "pi.reset":
      return announced(announcements, "contextChanges") ? "Context was reset" : "";
    default:
      return "";
  }
}

/**
 * Human wording for a run failure reason code. Unknown codes read through
 * verbatim so a new runtime reason is never hidden behind a blank.
 */
export function runFailureReason(reason: string): string {
  switch (reason) {
    case "model_error":
      return "the model returned an error";
    case "no_model":
      return "no model was available";
    case "aborted":
      return "the run was stopped";
    case "reset":
      return "the session's context was reset";
    case "faulted":
      return "the run's task failed";
    case "orphaned":
      return "the run was orphaned";
    case "interrupted":
      return "the app stopped while the model was answering";
    case "restart_limit":
      return "the run hit its restart limit";
    case "nothing_to_answer":
      return "there was nothing for the model to answer";
    case "turn_limit":
      return "the run hit its turn limit";
    default:
      return reason;
  }
}

/** The child session a running subagent call publishes in its slot details. */
function subagentSlotId(details: unknown): number | null {
  const id = (details as { conversationId?: unknown } | undefined)?.conversationId;
  return typeof id === "number" && Number.isInteger(id) && id > 0 ? id : null;
}

/** What changed in live state that deserves an announcement. `announcements`
 *  gates the per-event toggles; a new run failure always announces. */
export function announceLiveDelta(
  before: LiveView | undefined,
  after: LiveView | undefined,
  onAnnounce: (text: string) => void,
  announcements?: AnnouncementSettings | null
): void {
  const beforeTools = new Map((before?.tools ?? []).map((t) => [t.callId, t]));
  for (const tool of after?.tools ?? []) {
    const prev = beforeTools.get(tool.callId);
    if (tool.status === "running" && prev?.status === "pending") {
      if (announced(announcements, "toolStarted")) onAnnounce(`Running the ${tool.name} tool`);
    } else if (
      tool.name === "subagent" &&
      subagentSlotId(tool.details) !== null &&
      subagentSlotId(prev?.details) === null &&
      announced(announcements, "subagentStarted")
    ) {
      onAnnounce("Subagent session started — open it from the tool card");
    }
  }
  if (!before?.run && after?.run) {
    if (announced(announcements, "assistantWorking")) onAnnounce("The assistant is working");
  }
  if (before?.run && !after?.run) {
    if (announced(announcements, "assistantFinished")) onAnnounce("The assistant finished working");
  }
  const beforeFailure = before?.runFailure?.reason;
  const afterFailure = after?.runFailure?.reason;
  if (afterFailure && afterFailure !== beforeFailure) {
    onAnnounce(
      `The run ended without an answer: ${runFailureReason(afterFailure)}${
        after.runFailure?.detail ? ` — ${truncate(after.runFailure.detail, 200)}` : ""
      }`
    );
  }
}
