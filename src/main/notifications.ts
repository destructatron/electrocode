// Whether a finished turn earns a desktop notification. Electron-free so the
// policy is unit-testable: main/index.ts supplies the window's focus, the
// platform's support, and whether this is a driven test instance.
import type { NotificationOutcome } from "@shared/ipc.js";

export type NotificationGate = {
  /** The app's window has OS focus — the user is already looking at the app. */
  focused: boolean;
  /** The platform can post notifications at all (Linux needs a desktop file). */
  supported: boolean;
  /** A driven test instance must never pop notifications on the desktop. */
  testRun: boolean;
};

/**
 * The whole point of the feature is to interrupt someone who is *not* looking
 * at Electrocode, so a focused window suppresses the notification. Everything
 * else about a finished turn — including a run that failed — is worth a
 * notification when the user is away.
 */
export function notificationOutcome({ focused, supported, testRun }: NotificationGate): NotificationOutcome {
  if (testRun) return "test-run";
  if (focused) return "focused";
  if (!supported) return "unsupported";
  return "shown";
}