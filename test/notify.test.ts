// The wording of the turn-complete OS notification. Pure node — no electron,
// no window: main owns the focus decision, this owns what gets said.
import { describe, expect, it } from "vitest";
import { turnCompleteNotice } from "../src/renderer/src/notify.js";

const assistant = (content: unknown): any => ({
  id: 1,
  kind: "pi.assistant",
  model: [{ role: "assistant", content }]
});
const toolResult = (content: string): any => ({
  id: 2,
  kind: "pi.tool-result",
  model: [{ toolName: "bash", content }]
});
const textBlock = (text: string) => ({ type: "text", text });
const thinkingBlock = (thinking: string) => ({ type: "thinking", thinking });

const running = { taskId: "t1", inputs: ["hi"] } as const;

describe("turnCompleteNotice", () => {
  it("stays quiet while the run is still going", () => {
    expect(turnCompleteNotice(undefined, { run: running }, [assistant(textBlock("hi"))], 3)).toBeNull();
    expect(turnCompleteNotice({ run: running }, { run: running }, [], 3)).toBeNull();
  });

  it("stays quiet when the next run already started in the same delta", () => {
    // A queued follow-up replaced the finished run between two watch frames:
    // the turn did not finish from the user's point of view.
    const next = { taskId: "t2", inputs: ["again"] };
    expect(turnCompleteNotice({ run: running }, { run: next }, [], 3)).toBeNull();
  });

  it("summarizes the turn's answer", () => {
    const notice = turnCompleteNotice(
      { run: running },
      {},
      [assistant([textBlock("Done — the tests pass.")]), toolResult("ok")],
      7
    );
    expect(notice).toEqual({
      title: "Electrocode",
      body: "Session 7 — Assistant: Done — the tests pass."
    });
  });

  it("says so when there was no answer text", () => {
    const notice = turnCompleteNotice({ run: running }, {}, [toolResult("ok")], 7);
    expect(notice?.body).toBe("Session 7 — The assistant finished working");
  });

  it("never exposes a collapsed reasoning trace", () => {
    const notice = turnCompleteNotice(
      { run: running },
      {},
      [assistant([thinkingBlock("secret plan"), textBlock("All set.")])],
      7
    );
    expect(notice?.body).not.toContain("secret plan");
    expect(notice?.body).toContain("All set.");
  });

  it("keeps a long answer short", () => {
    const long = `Start here. ${"filler ".repeat(80)} End marker.`;
    const notice = turnCompleteNotice({ run: running }, {}, [assistant([textBlock(long)])], 7);
    expect(notice?.body.length).toBeLessThan(260);
    expect(notice?.body).toContain("Start here.");
    expect(notice?.body).not.toContain("End marker.");
  });

  it("words a run failure as a failure", () => {
    const notice = turnCompleteNotice(
      { run: running },
      { runFailure: { reason: "model_error", detail: "502 from the provider" } },
      [],
      7
    );
    expect(notice?.body).toBe(
      "Session 7 — The run ended without an answer: the model returned an error — 502 from the provider"
    );
  });

  it("reads a failed assistant response as a failure", () => {
    const entry = {
      id: 1,
      kind: "pi.assistant",
      model: [{ role: "assistant", content: [], stopReason: "error", errorMessage: "boom" }]
    };
    const notice = turnCompleteNotice({ run: running }, {}, [entry], 7);
    expect(notice?.body).toContain("Provider error: boom");
  });

  it("reads a brand-new failure reason verbatim rather than blank", () => {
    const notice = turnCompleteNotice(
      { run: running },
      { runFailure: { reason: "some_new_code" } },
      [],
      7
    );
    expect(notice?.body).toBe(
      "Session 7 — The run ended without an answer: some_new_code"
    );
  });
});
