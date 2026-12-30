// The shared announcement-settings store.
//
// The announce path (useChat's entry/live-delta announcements) reads the
// current toggles synchronously at announcement time, so the settings panel
// only needs to publish new values here — no re-subscription of the chat
// hook, no prop threading. Mirrors providers-bus.ts: one module-level value,
// every reader sees the same list.
import type { AnnouncementSettings } from "@shared/ipc.js";

let current: AnnouncementSettings = {};

/** Replace the shared announcement toggles (called after every settings load/save). */
export function publishAnnouncements(settings: AnnouncementSettings): void {
  current = settings ?? {};
}

/**
 * The current announcement toggles. A missing key means on, and before the
 * first load (null store) everything announces — the pre-settings behaviour.
 */
export function currentAnnouncements(): AnnouncementSettings {
  return current;
}

// The turn-complete notification toggle lives here for the same reason the
// announcement toggles do: the notify path reads it synchronously at the
// moment a turn ends, so the settings panel only has to publish.
let notifyOnTurnComplete = true;

export function publishNotifyOnTurnComplete(enabled: boolean): void {
  notifyOnTurnComplete = enabled;
}

/** Whether a finished turn should ask for an OS notification. On before the
 *  first settings load — matching the persisted default. */
export function currentNotifyOnTurnComplete(): boolean {
  return notifyOnTurnComplete;
}
