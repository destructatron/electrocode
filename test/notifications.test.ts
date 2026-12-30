// The policy for when a finished turn earns a desktop notification.
import { describe, expect, it } from "vitest";
import { notificationOutcome } from "../src/main/notifications.js";

describe("notificationOutcome", () => {
  it("posts when the window is not focused", () => {
    expect(notificationOutcome({ focused: false, supported: true, testRun: false })).toBe("shown");
  });

  it("stays quiet while the user is looking at the app", () => {
    // The feature exists for the times you are NOT in the window.
    expect(notificationOutcome({ focused: true, supported: true, testRun: false })).toBe("focused");
  });

  it("never posts from a driven test instance", () => {
    // Test runs share the developer's desktop; a popped notification there is
    // noise at best and a permission prompt at worst.
    expect(notificationOutcome({ focused: false, supported: true, testRun: true })).toBe("test-run");
    expect(notificationOutcome({ focused: true, supported: false, testRun: true })).toBe("test-run");
  });

  it("reports an unsupported platform instead of failing silently", () => {
    expect(notificationOutcome({ focused: false, supported: false, testRun: false })).toBe(
      "unsupported"
    );
  });
});