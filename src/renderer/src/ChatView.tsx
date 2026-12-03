import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent
} from "react";
import { api } from "./api.js";
import { contentText, runFailureReason } from "./announce.js";
import { useChat, type ChatState } from "./hooks.js";
import { MessageItem, type ChatItem } from "./MessageItem.js";
import type { AgentsMdStatus } from "@shared/ipc.js";
import type { ChatViewState, EntryView, ModelRef, ProviderInfo, SkillsStatus } from "@shared/ipc.js";

function itemsFromEntries(entries: EntryView[]): ChatItem[] {
  const results = new Map<string, EntryView>();
  for (const entry of entries) {
    if (entry.kind !== "pi.tool-result") continue;
    const callId = (entry.model?.[0] as { toolCallId?: string } | undefined)?.toolCallId;
    if (callId) results.set(callId, entry);
  }
  const items: ChatItem[] = [];
  for (const entry of entries) {
    switch (entry.kind) {
      case "pi.user":
        items.push({ id: entry.id, kind: "user", entry });
        break;
      case "pi.assistant":
        items.push({ id: entry.id, kind: "assistant", entry, results });
        break;
      case "pi.reset": {
        const data = entry.data as { handoff?: string } | undefined;
        items.push({
          id: entry.id,
          kind: "divider",
          entry,
          label: data?.handoff ? `Context reset — ${data.handoff}` : "Context reset"
        });
        break;
      }
      case "pi.compaction": {
        const data = entry.data as { summary?: string } | undefined;
        items.push({
          id: entry.id,
          kind: "divider",
          entry,
          label: `Summarized earlier conversation${data?.summary ? `: ${data.summary.slice(0, 120)}` : ""}`
        });
        break;
      }
      case "pi.system":
        items.push({ id: entry.id, kind: "divider", entry, label: "System prompt updated" });
        break;
      default:
        // tool results render inside their assistant message's tool card;
        // any other kind gets a generic line.
        if (entry.kind === "pi.tool-result") continue;
        items.push({ id: entry.id, kind: "generic", entry });
    }
  }
  return items;
}

export function ChatView({
  sessionId,
  providers,
  announce,
  onOpenSession
}: {
  sessionId: number | null;
  providers: ProviderInfo[];
  announce: (text: string) => void;
  /** Open another session — the subagent tool card's "View subagent session". */
  onOpenSession: (id: number) => void;
}): React.JSX.Element {
  const chat: ChatState = useChat(sessionId);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const listRef = useRef<HTMLUListElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  const [focusIndex, setFocusIndex] = useState(0);
  // Per-message view state, toggled on the focused message: Enter swaps the
  // text between summary and full, r shows/hides the reasoning trace. The
  // screen and the accessibility tree always show the same state.
  const [verboseIds, setVerboseIds] = useState<Set<number>>(new Set());
  const [reasoningIds, setReasoningIds] = useState<Set<number>>(new Set());

  // reset per-message view state when switching sessions
  useEffect(() => {
    setVerboseIds(new Set());
    setReasoningIds(new Set());
  }, [sessionId]);

  const toggleVerbose = useCallback((id: number) => {
    setVerboseIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const toggleReasoning = useCallback((id: number) => {
    setReasoningIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const items = useMemo(() => itemsFromEntries(chat.entries), [chat.entries]);
  const state = chat.state;

  // Which AGENTS.md are in effect for this session. Even with no working
  // directory picked yet, the user-global ~/.agents/AGENTS.md still applies,
  // so query with the cwd (or null) rather than skipping. Skills follow the
  // same lookup: their status feeds the badge (count + parse failures).
  const [agentsMd, setAgentsMd] = useState<AgentsMdStatus | null>(null);
  const [skills, setSkills] = useState<SkillsStatus | null>(null);
  const cwd = state?.agent?.cwd;
  useEffect(() => {
    let disposed = false;
    void api.agentsMd.status(cwd ?? null).then((status) => {
      if (!disposed) setAgentsMd(status);
    }).catch((error) => {
      console.error(error);
    });
    void api.skills.status(cwd ?? null).then((status) => {
      if (!disposed) setSkills(status);
    }).catch((error) => {
      console.error(error);
    });
    return () => {
      disposed = true;
    };
  }, [cwd]);

  const agentsMdBadge = useMemo(() => {
    const hasProject = !!agentsMd && agentsMd.project.length > 0;
    const hasGlobal = !!agentsMd && !!agentsMd.global;
    if (!hasProject && !hasGlobal) {
      return {
        label: "AGENTS.md: none",
        title: "No AGENTS.md detected in this working directory or ~/.agents"
      };
    }
    const label =
      hasProject && hasGlobal
        ? "AGENTS.md: project + global"
        : hasProject
          ? "AGENTS.md: project"
          : "AGENTS.md: global";
    const title =
      [
        hasProject ? `Project: ${agentsMd!.project.join(", ")}` : "",
        hasGlobal ? `Global: ${agentsMd!.global}` : ""
      ]
        .filter(Boolean)
        .join("\n");
    return { label, title };
  }, [agentsMd]);

  const modelRef: ModelRef | undefined = state?.agent?.model;
  const selectedModel = useMemo(() => {
    if (!modelRef) return null;
    const provider = providers.find((p) => p.id === modelRef.provider);
    const model = provider?.models.find((m) => m.id === modelRef.modelId);
    return model ?? null;
  }, [modelRef, providers]);

  const liveTools = useMemo(() => {
    const map = new Map<
      string,
      { output?: string; status: "pending" | "running" | "done"; details?: unknown }
    >();
    for (const tool of state?.live?.tools ?? []) {
      map.set(tool.callId, { output: tool.output, status: tool.status, details: tool.details });
    }
    return map;
  }, [state?.live?.tools]);

  // auto-scroll while stuck to the bottom
  useEffect(() => {
    const el = scrollRef.current;
    if (el && stickToBottom.current) el.scrollTop = el.scrollHeight;
  }, [items.length, state?.live]);

  // keep at least one stop in the message list for keyboard users
  useEffect(() => {
    const list = listRef.current;
    if (!list || list.children.length === 0) return;
    const idx = Math.min(Math.max(focusIndex, 0), list.children.length - 1);
    for (const child of Array.from(list.children)) (child as HTMLElement).tabIndex = -1;
    (list.children[idx] as HTMLElement).tabIndex = 0;
  }, [items.length, focusIndex]);

  const onScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 90;
  }, []);

  const focusItem = useCallback(
    (index: number) => {
      const clamped = Math.max(0, Math.min(index, items.length - 1));
      setFocusIndex(clamped);
      const list = listRef.current;
      if (!list) return;
      const node = list.children[clamped] as HTMLElement | undefined;
      if (node) {
        node.tabIndex = 0;
        node.focus({ preventScroll: true });
        node.scrollIntoView({ block: "center" });
      }
    },
    [items.length]
  );

  const onListKeyDown = useCallback(
    (event: KeyboardEvent<HTMLUListElement>) => {
      // Derive the focused item from actual DOM focus. focusin does not fire
      // in an unfocused window (e.g. background/CDP), so the tracked
      // focusIndex can lag; document.activeElement is always correct here.
      const list = listRef.current;
      const active = list
        ? [...list.children].indexOf(document.activeElement as HTMLElement)
        : -1;
      const idx = active >= 0 ? active : focusIndex;
      switch (event.key) {
        case "ArrowDown":
          event.preventDefault();
          focusItem(idx + 1);
          break;
        case "ArrowUp":
          event.preventDefault();
          focusItem(idx - 1);
          break;
        case "Home":
          event.preventDefault();
          focusItem(0);
          break;
        case "End":
          event.preventDefault();
          focusItem(items.length - 1);
          break;
        case "Enter": {
          // Enter belongs to a focused control (a tool card's "View subagent
          // session" button) — only outside a button does it toggle the
          // focused message between its short summary and the full text.
          if ((event.target as HTMLElement).tagName === "BUTTON") break;
          event.preventDefault();
          const id = items[idx]?.id;
          if (id !== undefined) toggleVerbose(id);
          break;
        }
        case "r":
        case "R": {
          if (event.metaKey || event.ctrlKey || event.altKey) break;
          if ((event.target as HTMLElement).tagName === "BUTTON") break;
          event.preventDefault();
          const rid = items[idx]?.id;
          if (rid !== undefined) toggleReasoning(rid);
          break;
        }
      }
    },
    [focusItem, focusIndex, items, toggleVerbose, toggleReasoning]
  );

  const send = useCallback(
    async (whenBusy?: "steer" | "followUp") => {
      const value = text.trim();
      if (!value || !sessionId || sending) return;
      setSending(true);
      try {
        await api.chat.send(sessionId, value, whenBusy);
        setText("");
        stickToBottom.current = true;
      } catch (error) {
        console.error(error);
        announce(`Could not send: ${error instanceof Error ? error.message : error}`);
      } finally {
        setSending(false);
      }
    },
    [text, sessionId, sending, announce]
  );

  const onComposerKeyDown = useCallback(
    (event: KeyboardEvent<HTMLTextAreaElement>) => {
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        void send(chat.busy ? "steer" : undefined);
      }
    },
    [send, chat.busy]
  );

  const changeModel = useCallback(
    (value: string) => {
      if (!sessionId || !value) return;
      const [provider, modelId] = value.split("::");
      void api.chat.configure(sessionId, { model: { provider, modelId } });
    },
    [sessionId]
  );

  const changeThinking = useCallback(
    (value: string) => {
      if (!sessionId) return;
      void api.chat.configure(sessionId, {
        thinkingLevel: value === "off" ? "off" : (value as never)
      });
    },
    [sessionId]
  );

  const pickDir = useCallback(async () => {
    if (!sessionId) return;
    const dir = await api.dialog.pickDir();
    if (dir) await api.chat.configure(sessionId, { cwd: dir });
  }, [sessionId]);

  const reset = useCallback(async () => {
    if (!sessionId) return;
    if (!window.confirm("Start a fresh context in this session? Older entries stay in storage."))
      return;
    const handoff = window.prompt("Handoff note for the new context (optional):") ?? undefined;
    await api.chat.reset(sessionId, handoff);
  }, [sessionId]);

  if (!sessionId) {
    return (
      <div className="empty-state">
        <h2>No session selected</h2>
        <p>Pick a session from the sidebar, or create a new one.</p>
      </div>
    );
  }

  const modelOptions = providers.filter((p) => p.configured);
  const streamingMessage = state?.live?.generation?.message;
  const streamingText = streamingMessage ? contentText(streamingMessage.content) : "";
  const parentId = state?.parent;

  return (
    <>
      <header className="chat-header">
        <span className="title" aria-live="off">
          {state ? `session ${String(state.conversation.id).slice(0, 8)}` : "…"}
        </span>
        {parentId !== undefined && (
          <>
            <span className="subagent-badge" title="This session was launched by the subagent tool in another session">
              Subagent session
            </span>
            <button className="small" onClick={() => onOpenSession(parentId)}>
              Back to parent session
            </button>
          </>
        )}
        {state?.agent?.cwd && (
          <span className="cwd" title={state.agent.cwd}>
            {state.agent.cwd}
          </span>
        )}
        {agentsMd && <span className="agents-md" title={agentsMdBadge.title}>{agentsMdBadge.label}</span>}
        {skills && (
          <span
            className="skills-badge"
            title={
              skills.failed.length > 0
                ? `Advertised skills: ${skills.count}. Failed to parse:\n${skills.failed
                    .map((f) => `${f.dir}: ${f.reason}`)
                    .join("\n")}`
                : `Advertised skills: ${skills.count}`
            }
          >
            {skills.failed.length > 0
              ? `Skills: ${skills.count} (${skills.failed.length} failed)`
              : `Skills: ${skills.count}`}
          </span>
        )}
        <button className="small" onClick={pickDir} title="Choose the working directory">
          Folder…
        </button>
        <select
          className="model-select"
          aria-label="Model"
          value={modelRef ? `${modelRef.provider}::${modelRef.modelId}` : ""}
          onChange={(e) => changeModel(e.target.value)}
        >
          <option value="" disabled>
            Model — choose…
          </option>
          {modelOptions.map((provider) => (
            <optgroup key={provider.id} label={provider.name}>
              {provider.models.map((m) => (
                <option key={`${provider.id}::${m.id}`} value={`${provider.id}::${m.id}`}>
                  {m.name} ({m.contextWindow / 1000}k{m.input.includes("image") ? ", images" : ""})
                </option>
              ))}
            </optgroup>
          ))}
        </select>
        {selectedModel?.reasoning && (
          <select
            aria-label="Thinking level"
            value={state?.agent?.thinkingLevel ?? "off"}
            onChange={(e) => changeThinking(e.target.value)}
          >
            <option value="off">No thinking</option>
            <option value="minimal">Minimal</option>
            <option value="low">Low</option>
            <option value="medium">Medium</option>
            <option value="high">High</option>
          </select>
        )}
        <button className="small" onClick={reset}>
          Reset context
        </button>
      </header>

      <div className="messages-scroll" ref={scrollRef} onScroll={onScroll}>
        {chat.hasEarlier && (
          <div className="load-earlier">
            <button
              className="small"
              disabled={chat.loadingEarlier}
              onClick={() => void chat.loadEarlier()}
            >
              {chat.loadingEarlier ? "Loading…" : "Load earlier messages"}
            </button>
          </div>
        )}
        <div className="messages">
          <ul
            ref={listRef}
            style={{ marginBottom: 0 }}
            role="list"
            aria-label="Messages (arrow keys to navigate, Home and End for first and last, Enter to toggle full text, R to toggle reasoning)"
            onKeyDown={onListKeyDown}
            onFocus={(e) => {
              const target = e.target as HTMLElement;
              const list = listRef.current;
              if (!list) return;
              const idx = [...list.children].indexOf(target);
              if (idx >= 0) {
                setFocusIndex(idx);
                target.tabIndex = 0;
              }
            }}
          >
            {items.map((item) => (
              <MessageItem
                key={item.id}
                item={item}
                liveTools={liveTools}
                verbose={verboseIds.has(item.id)}
                reasoning={reasoningIds.has(item.id)}
                onToggleVerbose={toggleVerbose}
                onToggleReasoning={toggleReasoning}
                onOpenSession={onOpenSession}
              />
            ))}          </ul>
        </div>

        {state && (
          <div className="live">
            {state.live?.runFailure && !state.live?.run && (
              <div className="run-failure" role="alert">
                The last run ended without an answer: {runFailureReason(state.live.runFailure.reason)}
                {state.live.runFailure.detail ? ` — ${state.live.runFailure.detail}` : ""}
                <br />
                Send a message to try again.
              </div>
            )}
            {state.live?.generation && (
              <div className="live-card">
                <div className="live-title">
                  <span className="spinner" aria-hidden />
                  {state.live.generation.retry
                    ? `Retrying in a moment (${state.live.generation.retry.error})`
                    : "Assistant is responding"}
                </div>
                {streamingText && <div className="live-text">{streamingText}</div>}
              </div>
            )}
            {state.live?.tools && state.live.tools.length > 0 && (
              <div className="live-card">
                <div className="live-title">
                  <span className="spinner" aria-hidden />
                  Tools this turn
                </div>
                <ul style={{ margin: 0, paddingLeft: 18 }}>
                  {state.live.tools.map((tool) => (
                    <li key={tool.callId} style={{ marginBottom: 4 }}>
                      <code>{tool.name}</code> — {tool.status}
                      {tool.output ? ` · ${tool.output.slice(-120)}` : ""}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {state.inbox && state.inbox.queued > 0 && (
              <span className="queued-note" style={{ display: "block" }}>
                {state.inbox.queued} message{state.inbox.queued > 1 ? "s" : ""} queued
              </span>
            )}
          </div>
        )}
        {chat.error && <div className="run-failure" role="alert">{chat.error}</div>}
      </div>

      <div className="composer">
        <textarea
          aria-label="Message"
          placeholder={
            chat.busy ? "Enter to steer the current run, Shift+Enter for a new line" : "Ask or instruct the agent. Enter to send."
          }
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onComposerKeyDown}
          rows={2}
        />
        <div className="composer-buttons">
          <button
            className="primary"
            disabled={sending || !text.trim()}
            onClick={() => void send()}
          >
            Send
          </button>
          <button
            disabled={!chat.busy || sending || !text.trim()}
            onClick={() => void send("steer")}
            title="Interrupt the current run with this instruction"
          >
            Steer
          </button>
          <button
            disabled={!chat.busy}
            onClick={() => {
              if (sessionId) void api.chat.stop(sessionId);
            }}
          >
            Stop
          </button>
        </div>
      </div>
    </>
  );
}
