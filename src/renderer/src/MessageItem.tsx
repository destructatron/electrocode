import { memo, useState } from "react";
import type { EntryView } from "@shared/ipc.js";
import { Markdown } from "./Markdown.js";
import { renderedMarkdownText } from "./markdown-text.js";
import {
  announceEntry,
  assistantBlocks,
  assistantFailure,
  assistantFailureText,
  assistantSummary,
  toolResultInfo,
  truncate,
  userText,
  type Block
} from "./announce.js";

export type ChatItem =
  | { id: number; kind: "user"; entry: EntryView }
  | { id: number; kind: "assistant"; entry: EntryView; results: Map<string, EntryView> }
  | { id: number; kind: "divider"; entry: EntryView; label: string }
  | { id: number; kind: "generic"; entry: EntryView };

/**
 * Per-message view state, kept in sync between the screen and the
 * accessibility tree:
 * - verbose: the message text is shown in full (default: short summary)
 * - reasoning: the reasoning trace is shown (default: collapsed)
 * Enter toggles verbose, r toggles reasoning, independently.
 */
export type MessageViewState = {
  verbose: boolean;
  reasoning: boolean;
  onToggleVerbose: (id: number) => void;
  onToggleReasoning: (id: number) => void;
};

function ExpandToggle({ shown, onToggle }: { shown: boolean; onToggle: () => void }): React.JSX.Element {
  return (
    <button className="msg-expand" onClick={onToggle}>
      {shown ? "Show summary" : "Show full message"}
    </button>
  );
}

/** The child session id a subagent call publishes through `details`. */
function subagentSessionId(details: unknown): number | null {
  const id = (details as { conversationId?: unknown } | undefined)?.conversationId;
  return typeof id === "number" && Number.isInteger(id) && id > 0 ? id : null;
}

function ToolCard({
  block,
  result,
  liveOutput,
  liveStatus,
  liveDetails,
  onOpenSession
}: {
  block: Extract<Block, { type: "toolCall" }>;
  result?: EntryView;
  liveOutput?: string;
  liveStatus?: "pending" | "running" | "done";
  liveDetails?: unknown;
  onOpenSession: (id: number) => void;
}): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const info = result ? toolResultInfo(result) : null;
  const status = liveStatus ?? (result ? "done" : "pending");
  const error = Boolean(info?.isError);
  const subagentId =
    block.name === "subagent" ? subagentSessionId(liveDetails ?? info?.details) : null;

  const body =
    info?.text ??
    (liveOutput ? `▸ ${liveOutput}` : open ? JSON.stringify(block.arguments, null, 2) : undefined);

  return (
    <div
      className={`tool-card${error ? " error" : ""}`}
      aria-label={`Tool call ${block.name}${error ? " (failed)" : ""}`}
    >
      <div
        className="tool-card-header"
        role="button"
        tabIndex={0}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            setOpen((v) => !v);
          }
        }}
      >
        <span aria-hidden>⚙</span>
        <span className="name">{block.name}</span>
        <span className="status">
          {status === "running" ? (
            <span className="spinner" aria-hidden />
          ) : null}{" "}
          {status === "running"
            ? "running"
            : status === "done"
              ? error
                ? "failed"
                : "done"
              : "queued"}
        </span>
      </div>
      {(body || open) && <div className="tool-card-body">{body ?? ""}</div>}
      {subagentId !== null && (
        <div className="tool-card-actions">
          <button className="small" onClick={() => onOpenSession(subagentId)}>
            View subagent session
          </button>
        </div>
      )}
    </div>
  );
}

export function MessageItem({
  item,
  liveTools,
  verbose,
  reasoning,
  onToggleVerbose,
  onToggleReasoning,
  onOpenSession
}: {
  item: ChatItem;
  liveTools: Map<string, { output?: string; status: "pending" | "running" | "done"; details?: unknown }>;
  onOpenSession: (id: number) => void;
} & MessageViewState): React.JSX.Element {
  if (item.kind === "divider") {
    return (
      <li className="message system" role="listitem" tabIndex={-1} data-entry-id={item.id}>
        <div className="bubble">{item.label}</div>
      </li>
    );
  }

  if (item.kind === "user") {
    const text = userText(item.entry);
    const data = item.entry.data as { text?: string } | undefined;
    const fallback = data?.text ?? JSON.stringify(item.entry.data ?? "");
    // The screen shows rendered markdown; the accessible name must show the
    // same text (renderedMarkdownText). Truncation is judged on the rendered
    // length so the screen and the name stay in lockstep: both show the full
    // text while the rendered text fits, and the identical one-line summary
    // (clean text, no markdown syntax) beyond that.
    const source = text || fallback;
    const rendered = renderedMarkdownText(text);
    const display = verbose || rendered.length <= 200 ? source : truncate(rendered, 200);
    const truncated = !verbose && display.endsWith("…");
    // The accessible name mirrors the screen: summary by default, full text
    // when verbose.
    const label =
      verbose && text ? `You: ${rendered.replace(/\s+/g, " ").trim()}` : announceEntry(item.entry);
    return (
      <li
        className="message user"
        role="listitem"
        tabIndex={-1}
        data-entry-id={item.id}
        {...(label ? { "aria-label": label } : {})}
      >
        <div className="bubble">
          <Markdown text={display} />
        </div>
        {(truncated || verbose) && (
          <ExpandToggle shown={verbose} onToggle={() => onToggleVerbose(item.id)} />
        )}
      </li>
    );
  }

  if (item.kind === "generic") {
    return (
      <li className="message system" role="listitem" tabIndex={-1} data-entry-id={item.id}>
        <div className="bubble">
          <strong>{item.entry.kind}:</strong>{" "}
          {truncate(JSON.stringify(item.entry.data ?? null), 300)}
        </div>
      </li>
    );
  }

  // assistant
  return (
    <AssistantMessage
      item={item}
      liveTools={liveTools}
      verbose={verbose}
      reasoning={reasoning}
      onToggleVerbose={onToggleVerbose}
      onToggleReasoning={onToggleReasoning}
      onOpenSession={onOpenSession}
    />
  );
}

function AssistantMessage({
  item,
  liveTools,
  verbose,
  reasoning,
  onToggleVerbose,
  onToggleReasoning,
  onOpenSession
}: {
  item: Extract<ChatItem, { kind: "assistant" }>;
  liveTools: Map<string, { output?: string; status: "pending" | "running" | "done"; details?: unknown }>;
  onOpenSession: (id: number) => void;
} & MessageViewState): React.JSX.Element {
  const blocks = assistantBlocks(item.entry);
  const texts = blocks.filter((b) => b.type === "text");
  const thinking = blocks.filter((b) => b.type === "thinking");
  const calls = blocks.filter((b) => b.type === "toolCall");

  const fullText = texts.map((t) => t.text).join("\n\n");
  // Same rule as user messages: the screen renders the markdown, the name
  // mirrors the rendered text, and both truncate on the rendered length so
  // they never disagree about where the summary ends.
  const renderedFull = renderedMarkdownText(fullText);
  const display = verbose || renderedFull.length <= 400 ? fullText : truncate(renderedFull, 400);
  const truncated = !verbose && display.endsWith("…");
  const thinkingText = thinking.map((t) => t.text).join(" ");
  // A provider error or an output-limit cutoff arrives as an assistant message
  // with no answer text, so it must be shown here — otherwise the entry is an
  // empty bubble.
  const failure = assistantFailure(item.entry);
  const failureDisplay = failure
    ? assistantFailureText(failure, verbose ? Number.POSITIVE_INFINITY : 400)
    : "";
  const failureTruncated = !verbose && failureDisplay.endsWith("…");

  // The accessible name mirrors the screen: summary text by default, full
  // text when verbose, and the reasoning trace only while it is visible
  // (toggled with r or the details header).
  const label = assistantSummary(
    item.entry,
    reasoning ? thinkingText : "",
    verbose ? Number.POSITIVE_INFINITY : 400
  );

  return (
    <li
      className="message assistant"
      role="listitem"
      tabIndex={-1}
      data-entry-id={item.id}
      {...(label ? { "aria-label": label } : {})}
    >
      <div className="message-row">
        <div style={{ minWidth: 0, flex: "0 1 82%" }}>
          {thinking.length > 0 && (
            <details className="thinking" open={reasoning}>
              <summary
                onClick={(e) => {
                  // Keep the <details> controlled: prevent the native toggle
                  // and let the reasoning state drive `open`. An onToggle
                  // handler would fight the controlled prop and ping-pong.
                  e.preventDefault();
                  onToggleReasoning(item.id);
                }}
              >
                Thinking
              </summary>
              <div className="thinking-body">{thinking.map((t) => t.text).join("\n\n")}</div>
            </details>
          )}
          {texts.length > 0 && (
            <div className="bubble">
              <Markdown text={display} />
            </div>
          )}
          {failure && (
            <div className={`assistant-error${failure.kind === "aborted" ? " aborted" : ""}`}>
              {failureDisplay}
            </div>
          )}
          {(verbose || truncated || failureTruncated) && (texts.length > 0 || failure) && (
            <ExpandToggle shown={verbose} onToggle={() => onToggleVerbose(item.id)} />
          )}
          {calls.map((call, i) => {
            const b = call as Extract<Block, { type: "toolCall" }>;
            const live = b.id ? liveTools.get(b.id) : undefined;
            const result = b.id ? item.results.get(b.id) : undefined;
            return (
              <ToolCard
                key={`call${i}-${b.id}`}
                block={b}
                result={result}
                liveOutput={live?.output}
                liveStatus={live?.status}
                liveDetails={live?.details}
                onOpenSession={onOpenSession}
              />
            );
          })}
        </div>
      </div>
    </li>
  );
}

export default memo(MessageItem);
