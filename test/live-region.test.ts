// Regression: a session's live-region announcements must not bleed into a
// later session. Reported bug: delete session N, open a new session, send a
// prompt — the region re-announced "Session N deleted" right before
// "Assistant is working". The bus now carries clear events (fired on every
// session change) and the component reducer resets on them.
import { afterEach, describe, expect, it } from "vitest";
import {
  liveRegionClear,
  liveRegionPush,
  onLiveRegion,
  reduceLiveRegionMessages,
  type LiveRegionEvent
} from "../src/renderer/src/live-region.js";

describe("live-region bus", () => {
  let messages: string[] = [];
  let off: (() => void) | undefined;

  // Mirror exactly what the <LiveRegion> component does with each event.
  const apply = (event: LiveRegionEvent): void => {
    messages = reduceLiveRegionMessages(messages, event);
  };

  afterEach(() => {
    off?.();
    off = undefined;
    messages = [];
    liveRegionClear(); // drain any stragglers; no listeners remain
  });

  it("re-announces a deletion in a later session when clears are dropped", () => {
    // The old bus only pushed text; emulate it to show the bug the fix
    // removes: without the clear, the deletion lingers in the 2-message
    // window and is read out next to the new session's announcements.
    const noClear: string[] = [];
    const applyNoClear = (text: string): void => {
      noClear.push(...noClear.slice(-1), text);
    };
    applyNoClear("Assistant: done");
    applyNoClear("Session 7 deleted");
    // (old code: liveRegionClear() was a no-op for the component)
    applyNoClear("Assistant is working");
    expect(noClear.join(". ")).toContain("Session 7 deleted"); // the bug
  });

  it("announces the deletion at delete time, then resets on session change", () => {
    off = onLiveRegion(apply);

    // Session N: the agent finishes something.
    liveRegionPush("Assistant: done");
    expect(messages).toEqual(["Assistant: done"]);

    // Delete session N — announced immediately.
    liveRegionPush("Session 7 deleted");
    expect(messages).toEqual(["Assistant: done", "Session 7 deleted"]);

    // Opening/closing a session clears the region (App + useChat both do).
    liveRegionClear();
    expect(messages).toEqual([]);

    // New session, new prompt: only the new announcement, no stale deletion.
    liveRegionPush("Assistant is working");
    expect(messages).toEqual(["Assistant is working"]);
    expect(messages.join(". ")).not.toContain("deleted");
  });

  it("keeps the rolling window of the last two announcements within a session", () => {
    off = onLiveRegion(apply);
    liveRegionPush("a");
    liveRegionPush("b");
    liveRegionPush("c");
    expect(messages).toEqual(["b", "c"]);
  });

  it("subscribers can detach", () => {
    off = onLiveRegion(apply);
    off();
    off = undefined;
    liveRegionPush("x");
    expect(messages).toEqual([]);
  });
});
