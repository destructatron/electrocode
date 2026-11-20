// Subagent logic without a harness: answer extraction from a child
// transcript, and the details shape the UI keys off.
import { describe, expect, it } from "vitest";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { subagentAnswer } from "../src/main/subagent.js";

function assistant(
  content: unknown[],
  extra: { stopReason?: string; errorMessage?: string } = {}
): EntryRecord {
  return {
    kind: "pi.assistant",
    model: [{ role: "assistant", content, ...extra }]
  } as unknown as EntryRecord;
}

const text = (t: string) => ({ type: "text", text: t });
const toolCall = { type: "toolCall", id: "c1", name: "read", arguments: {} };

describe("subagentAnswer", () => {
  it("returns the newest assistant entry with text, un-truncated", () => {
    const long = "x".repeat(5000);
    const answer = subagentAnswer([
      assistant([text(long)]),
      assistant([toolCall]),
      assistant([text("earlier partial")])
    ]);
    expect(answer).toEqual({ ok: true, text: long });
  });

  it("skips tool-call-only entries when looking for the final answer", () => {
    const answer = subagentAnswer([
      assistant([toolCall]),
      assistant([toolCall]),
      assistant([text("done: the file has 12 lines")])
    ]);
    expect(answer).toEqual({ ok: true, text: "done: the file has 12 lines" });
  });

  it("joins multiple text blocks of the answer entry", () => {
    const answer = subagentAnswer([assistant([text("part one"), text("part two")])]);
    expect(answer).toEqual({ ok: true, text: "part one\npart two" });
  });

  it("reports a provider error when no entry carries text", () => {
    const answer = subagentAnswer([
      assistant([], { stopReason: "error", errorMessage: "400 bad request" })
    ]);
    expect(answer.ok).toBe(false);
    if (!answer.ok) expect(answer.error).toContain("400 bad request");
  });

  it("reports an aborted run", () => {
    const answer = subagentAnswer([assistant([], { stopReason: "aborted" })]);
    expect(answer.ok).toBe(false);
    if (!answer.ok) expect(answer.error).toContain("stopped");
  });

  it("reports a generic failure for an empty transcript", () => {
    const answer = subagentAnswer([]);
    expect(answer.ok).toBe(false);
    if (!answer.ok) expect(answer.error).toContain("without an answer");
  });

  it("prefers a text answer over an older failure entry", () => {
    // a failed attempt followed (newer) by a successful retry reads as success
    const answer = subagentAnswer([
      assistant([text("recovered")]),
      assistant([], { stopReason: "error", errorMessage: "transient" })
    ]);
    expect(answer).toEqual({ ok: true, text: "recovered" });
  });
});
