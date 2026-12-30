import { describe, expect, it } from "vitest";
import {
  assistantFailure,
  assistantSummary,
  announceEntry,
  announceLiveDelta,
  runFailureReason,
  toolResultInfo,
  truncate
} from "../src/renderer/src/announce.js";

// Minimal EntryView fixtures — only the fields the summarizers read.
const assistant = (content: unknown): any => ({
  id: 1,
  kind: "pi.assistant",
  createdAt: 0,
  updatedAt: 0,
  model: [{ role: "assistant", content }]
});
const user = (text: string): any => ({
  id: 2,
  kind: "pi.user",
  createdAt: 0,
  updatedAt: 0,
  model: [{ role: "user", content: text }]
});
const toolResult = (toolName: string, content: string, isError = false): any => ({
  id: 3,
  kind: "pi.tool-result",
  createdAt: 0,
  updatedAt: 0,
  model: [{ toolName, content, isError }]
});
const textBlock = (text: string) => ({ type: "text", text });
const thinkingBlock = (thinking: string) => ({ type: "thinking", thinking });
const callBlock = (id: string, name: string) => ({ type: "toolCall", id, name, arguments: {} });

describe("truncate", () => {
  it("flattens whitespace", () => {
    expect(truncate("a  b\n c", 50)).toBe("a b c");
  });
  it("truncates with an ellipsis", () => {
    expect(truncate("hello world", 6)).toBe("hello…");
  });
  it("backs up to a word boundary instead of cutting a word", () => {
    expect(truncate("aaaa bb ccc", 9)).toBe("aaaa bb…");
  });
});

describe("assistantSummary with long messages", () => {
  const longBody = `Intro. ${"b".repeat(100)} ${"filler. ".repeat(40)} Unique middle marker. ${"filler. ".repeat(40)} Conclusion: done.`;

  it("keeps long answers as a short head summary", () => {
    const summary = assistantSummary(assistant([textBlock(longBody)]));
    expect(summary).toContain("Intro.");
    expect(summary.endsWith("…")).toBe(true);
    // the middle and the end are cut — the full text is one Enter away
    expect(summary).not.toContain("Unique middle marker");
    expect(summary).not.toContain("Conclusion: done.");
  });
  it("stays short enough to be a quick navigation summary", () => {
    const summary = assistantSummary(assistant([textBlock(("word ".repeat(300)).trim())]));
    expect(summary.length).toBeLessThan(500);
  });
  it("returns the full text with maxText = Infinity (verbose mode)", () => {
    const full = assistantSummary(assistant([textBlock(longBody)]), "", Number.POSITIVE_INFINITY);
    expect(full).toBe(`Assistant: ${longBody.replace(/\s+/g, " ").trim()}`);
  });
  it("includes the full reasoning trace when it is visible", () => {
    const thinking = ("reasoning step. ".repeat(40)).trim(); // long trace
    const summary = assistantSummary(assistant([textBlock("hi")]), thinking);
    expect(summary).toBe(`Thinking: ${thinking.replace(/\.+$/, "")}. Assistant: hi`);
  });
  it("verbose mode returns the full text too", () => {
    const full = assistantSummary(assistant([textBlock("hi")]), "", Number.POSITIVE_INFINITY);
    expect(full).toBe("Assistant: hi");
  });
});

describe("assistantSummary", () => {
  it("summarizes plain text", () => {
    expect(assistantSummary(assistant([textBlock("hi")]))).toBe("Assistant: hi");
  });
  it("summarizes string content", () => {
    expect(assistantSummary(assistant("plain"))).toBe("Assistant: plain");
  });
  it("appends tool calls to the text", () => {
    expect(
      assistantSummary(assistant([textBlock("let me check"), callBlock("1", "bash")]))
    ).toBe("Assistant: let me check. Then calls the bash tool");
  });
  it("summarizes multiple tool calls", () => {
    expect(
      assistantSummary(assistant([callBlock("1", "bash"), callBlock("2", "read")]))
    ).toBe("Assistant calls 2 tools: bash, read");
  });
  it("falls back when there is nothing", () => {
    expect(assistantSummary(assistant([]))).toBe("Assistant responded");
  });

  describe("thinking consistency with the UI", () => {
    const entry = assistant([thinkingBlock("secret thoughts"), textBlock("hi")]);

    it("excludes hidden (collapsed) thinking by default", () => {
      const summary = assistantSummary(entry);
      expect(summary).toBe("Assistant: hi");
      expect(summary).not.toContain("secret");
    });
    it("includes visible (expanded) thinking", () => {
      expect(assistantSummary(entry, "secret thoughts")).toBe("Thinking: secret thoughts. Assistant: hi");
    });
    it("does not double up trailing punctuation", () => {
      expect(assistantSummary(entry, "that is a fact.")).toBe("Thinking: that is a fact. Assistant: hi");
    });
    it("works with tool calls too", () => {
      const e = assistant([thinkingBlock("hmm"), callBlock("1", "bash")]);
      expect(assistantSummary(e, "hmm")).toBe("Thinking: hmm. Assistant calls the bash tool");
    });
  });
});

describe("assistant failures", () => {
  const failed = (message: Record<string, unknown>): any => ({
    id: 1,
    kind: "pi.assistant",
    createdAt: 0,
    updatedAt: 0,
    model: [{ role: "assistant", content: [], ...message }]
  });

  it("reads the provider error instead of a blank response", () => {
    const entry = failed({ stopReason: "error", errorMessage: "429 Too Many Requests" });
    expect(assistantFailure(entry)).toEqual({ kind: "error", detail: "429 Too Many Requests" });
    expect(assistantSummary(entry)).toBe("Provider error: 429 Too Many Requests");
    expect(announceEntry(entry)).toBe("Provider error: 429 Too Many Requests");
  });
  it("names an error the provider sent no message for", () => {
    expect(assistantSummary(failed({ stopReason: "error" }))).toBe(
      "Provider error: no message from the model"
    );
  });
  it("reads an aborted response as stopped, not as an answer", () => {
    expect(assistantSummary(failed({ stopReason: "aborted" }))).toBe(
      "Answer stopped before it finished"
    );
    expect(assistantSummary(failed({ stopReason: "aborted", errorMessage: "user stopped" }))).toBe(
      "Answer stopped: user stopped"
    );
  });
  it("keeps a partial answer and reports the failure alongside it", () => {
    const entry = {
      ...failed({ stopReason: "error", errorMessage: "connection reset" }),
      model: [{ role: "assistant", content: [textBlock("Half an answer")], stopReason: "error", errorMessage: "connection reset" }]
    } as any;
    expect(assistantSummary(entry)).toBe("Assistant: Half an answer. Provider error: connection reset");
  });
  it("truncates a long error in the summary and not in verbose mode", () => {
    const entry = failed({ stopReason: "error", errorMessage: "boom ".repeat(200).trim() });
    expect(assistantSummary(entry).endsWith("…")).toBe(true);
    expect(
      assistantSummary(entry, "", Number.POSITIVE_INFINITY).endsWith("boom")
    ).toBe(true);
  });
  it("says nothing for a normal response", () => {
    expect(assistantFailure(assistant([textBlock("hi")]))).toBeNull();
    expect(assistantFailure(assistant([callBlock("1", "bash")]))).toBeNull();
  });
});

describe("output-limit cutoff", () => {
  // What a turn leaves behind when reasoning fills the output budget: a
  // thinking block, no answer, no tool call, and a provider that considers the
  // response finished — so no run failure either. Without surfacing the stop
  // reason, the UI reads it as "Assistant responded" over an empty bubble.
  const ranOut = (content: unknown[]): any => ({
    id: 1,
    kind: "pi.assistant",
    createdAt: 0,
    updatedAt: 0,
    model: [{ role: "assistant", content, stopReason: "length" }]
  });

  it("reads a reasoning-only cutoff as a failure", () => {
    const entry = ranOut([thinkingBlock("a very long plan")]);
    expect(assistantFailure(entry)).toEqual({
      kind: "length",
      producedText: false,
      producedThinking: true
    });
    const summary = assistantSummary(entry);
    expect(summary).toBe(
      "Answer cut off by the model's output limit before it produced any text. All of it went to reasoning"
    );
    expect(announceEntry(entry)).toBe(summary);
  });
  it("names the cutoff without leaking the collapsed trace", () => {
    expect(assistantSummary(ranOut([thinkingBlock("secret thoughts")]))).not.toContain("secret");
  });
  it("reports a cutoff with nothing in the response at all", () => {
    expect(assistantSummary(ranOut([]))).toBe(
      "Answer cut off by the model's output limit before it produced any text"
    );
  });
  it("keeps a partial answer and reports the cutoff alongside it", () => {
    expect(assistantSummary(ranOut([textBlock("Half an answer")]))).toBe(
      "Assistant: Half an answer. Answer cut off by the model's output limit"
    );
  });
  it("pairs the cutoff with a tool call it ran out of room to finish", () => {
    expect(assistantSummary(ranOut([callBlock("1", "bash")]))).toBe(
      "Assistant calls the bash tool. Answer cut off by the model's output limit before it produced any text"
    );
  });
});

describe("runFailureReason", () => {
  it("words the known reasons", () => {
    expect(runFailureReason("model_error")).toBe("the model returned an error");
    expect(runFailureReason("no_model")).toBe("no model was available");
    expect(runFailureReason("interrupted")).toBe("the app stopped while the model was answering");
    expect(runFailureReason("nothing_to_answer")).toBe("there was nothing for the model to answer");
    expect(runFailureReason("turn_limit")).toBe("the run hit its turn limit");
  });
  it("passes an unknown reason through", () => {
    expect(runFailureReason("something_new")).toBe("something_new");
  });
});

describe("announceEntry (live region)", () => {
  it("announces user messages", () => {
    expect(announceEntry(user("hello there"))).toBe("You: hello there");
  });
  it("announces assistant messages without leaking hidden thinking", () => {
    const entry = assistant([thinkingBlock("top secret"), textBlock("4")]);
    const text = announceEntry(entry);
    expect(text).toBe("Assistant: 4");
    expect(text).not.toContain("top secret");
  });
  it("announces tool results with a snippet", () => {
    expect(announceEntry(toolResult("read", "file body"))).toBe("The read tool returned: file body");
  });
  it("announces failed tool results", () => {
    expect(announceEntry(toolResult("bash", "boom", true))).toBe("The bash tool failed: boom");
  });
  it("announces compaction and reset", () => {
    expect(announceEntry({ id: 4, kind: "pi.compaction" } as any)).toBe("Earlier conversation was summarized");
    expect(announceEntry({ id: 5, kind: "pi.reset" } as any)).toBe("Context was reset");
  });
  it("announces markdown as its rendered text (no syntax in the name)", () => {
    expect(announceEntry(user("# Head\n- item\nSee [pi.dev](https://pi.dev)"))).toBe(
      "You: Head item See pi.dev"
    );
    const md = assistant([textBlock("**Done**: see [docs](https://d.example)")]);
    expect(announceEntry(md)).toBe("Assistant: Done: see docs");
  });
});

describe("announceLiveDelta", () => {
  it("announces run start and end", () => {
    const seen: string[] = [];
    const announce = (t: string) => seen.push(t);
    announceLiveDelta(undefined, { run: true } as any, announce);
    expect(seen).toContain("The assistant is working");
    seen.length = 0;
    announceLiveDelta({ run: true } as any, { run: false } as any, announce);
    expect(seen).toContain("The assistant finished working");
  });
  it("announces tools moving to running", () => {
    const seen: string[] = [];
    announceLiveDelta(
      { tools: [{ callId: "1", name: "bash", status: "pending" }] } as any,
      { tools: [{ callId: "1", name: "bash", status: "running" }] } as any,
      (t) => seen.push(t)
    );
    expect(seen).toContain("Running the bash tool");
  });
  it("announces a subagent session once its id appears in the slot details", () => {
    const seen: string[] = [];
    announceLiveDelta(
      { tools: [{ callId: "1", name: "subagent", status: "running" }] } as any,
      { tools: [{ callId: "1", name: "subagent", status: "running", details: { conversationId: 42 } }] } as any,
      (t) => seen.push(t)
    );
    expect(seen).toContain("Subagent session started — open it from the tool card");
    // later frames carrying the same details stay quiet
    seen.length = 0;
    announceLiveDelta(
      { tools: [{ callId: "1", name: "subagent", status: "running", details: { conversationId: 42 } }] } as any,
      { tools: [{ callId: "1", name: "subagent", status: "running", details: { conversationId: 42 } }] } as any,
      (t) => seen.push(t)
    );
    expect(seen).toEqual([]);
  });
  it("announces new run failures", () => {
    const seen: string[] = [];
    announceLiveDelta(
      undefined,
      { run: false, runFailure: { reason: "model_error", detail: "nope" } } as any,
      (t) => seen.push(t)
    );
    expect(seen[0]).toBe("The run ended without an answer: the model returned an error — nope");
  });
  it("stays quiet when nothing changed", () => {
    const seen: string[] = [];
    announceLiveDelta({ run: true } as any, { run: true } as any, (t) => seen.push(t));
    expect(seen).toEqual([]);
  });
});

describe("announcement gating", () => {
  // A failed assistant entry: a turn result, not chatter — always announced.
  const failedAssistant = (stopReason: string): any => ({
    id: 9,
    kind: "pi.assistant",
    createdAt: 0,
    updatedAt: 0,
    model: [{ role: "assistant", content: [], stopReason }]
  });

  it("silences the toggled-off entry announcements", () => {
    const off = { userMessages: false, assistantMessages: false, toolResults: false, contextChanges: false };
    expect(announceEntry(user("hi"), off)).toBe("");
    expect(announceEntry(assistant([textBlock("answer")]), off)).toBe("");
    expect(announceEntry(toolResult("read", "file body"), off)).toBe("");
    expect(announceEntry({ id: 4, kind: "pi.compaction" } as any, off)).toBe("");
    expect(announceEntry({ id: 5, kind: "pi.reset" } as any, off)).toBe("");
  });

  it("never silences a failed assistant response", () => {
    const off = { assistantMessages: false };
    for (const stopReason of ["error", "aborted", "length"]) {
      expect(announceEntry(failedAssistant(stopReason), off)).not.toBe("");
    }
  });

  it("never silences a failed tool result", () => {
    expect(announceEntry(toolResult("bash", "boom", true), { toolResults: false })).toBe(
      "The bash tool failed: boom"
    );
  });

  it("treats missing keys and a missing record as on", () => {
    expect(announceEntry(user("hi"), {})).toBe("You: hi");
    expect(announceEntry(user("hi"), undefined)).toBe("You: hi");
    expect(announceEntry(user("hi"), { userMessages: true })).toBe("You: hi");
  });

  it("gates the live-state announcements independently", () => {
    const seen: string[] = [];
    announceLiveDelta(
      undefined,
      {
        run: true,
        tools: [{ callId: "1", name: "subagent", status: "running", details: { conversationId: 42 } }]
      } as any,
      (t) => seen.push(t),
      { assistantWorking: false, toolStarted: false, subagentStarted: false }
    );
    expect(seen).toEqual([]);
    seen.length = 0;
    // run failures announce regardless of the toggles
    announceLiveDelta(
      { run: true } as any,
      { run: false, runFailure: { reason: "model_error" } } as any,
      (t) => seen.push(t),
      { assistantFinished: false }
    );
    expect(seen).toEqual(["The run ended without an answer: the model returned an error"]);
  });

  it("honors each live-state toggle individually", () => {
    const seen: string[] = [];
    announceLiveDelta(
      { tools: [{ callId: "1", name: "bash", status: "pending" }] } as any,
      { tools: [{ callId: "1", name: "bash", status: "running" }] } as any,
      (t) => seen.push(t),
      { toolStarted: false }
    );
    expect(seen).toEqual([]);
    announceLiveDelta(undefined, { run: true } as any, (t) => seen.push(t), { assistantFinished: false });
    expect(seen).toEqual(["The assistant is working"]);
  });
});

describe("toolResultInfo", () => {
  it("reads settled details from the model message", () => {
    // pi-durable's appendToolResult puts a result's details on the message;
    // the subagent tool card depends on finding the child id there.
    const entry: any = {
      id: 1,
      kind: "pi.tool-result",
      data: { diagnostics: [] },
      model: [
        { role: "toolResult", toolName: "subagent", content: [], isError: false, details: { conversationId: 42 } }
      ]
    };
    expect(toolResultInfo(entry).details).toEqual({ conversationId: 42 });
  });
});
