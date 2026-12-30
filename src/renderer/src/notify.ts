// What an OS notification says when an agent turn ends. The renderer owns the
// wording (it has the transcript and the summaries); main owns whether the
// notification is shown at all — it is the side that knows the window's focus.
import type { EntryView, LiveView, NotificationRequest } from "@shared/ipc.js";
import { assistantSummary, runFailureReason, truncate } from "./announce.js";

/** A desktop notification is read at a glance from another app, so it stays
 *  shorter than the live region's summaries. */
const MAX_BODY = 200;

function turnSummary(after: LiveView | undefined, entries: EntryView[]): string {
  // A run that ended without an answer is the case worth waking the user for:
  // the live region already says why, and so does this.
  const failure = after?.runFailure;
  if (failure) {
    const detail = failure.detail ? truncate(failure.detail, MAX_BODY) : "";
    return `The run ended without an answer: ${runFailureReason(failure.reason)}${
      detail ? ` — ${detail}` : ""
    }`;
  }
  // The newest assistant entry is the turn's answer. Its summary already
  // carries a failed or truncated response's wording (assistantSummary), so
  // the notification never reads as a success when it wasn't one.
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i].kind === "pi.assistant") return assistantSummary(entries[i], "", MAX_BODY);
  }
  return "The assistant finished working";
}

/**
 * The notification for a run that just finished, or null when this delta is
 * not a finished turn. Only the run ending counts: a run still going, or one
 * already replaced by the next run in the same delta (a queued follow-up),
 * says nothing yet.
 */
export function turnCompleteNotice(
  before: LiveView | undefined,
  after: LiveView | undefined,
  entries: EntryView[],
  sessionId: number
): NotificationRequest | null {
  if (!before?.run || after?.run) return null;
  return {
    title: "Electrocode",
    body: `Session ${sessionId} — ${turnSummary(after, entries)}`
  };
}