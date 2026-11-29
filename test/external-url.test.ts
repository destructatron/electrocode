import { describe, expect, it } from "vitest";
import { openableUrl } from "../src/main/external-url.js";

describe("openableUrl", () => {
  it("passes web and mail links through", () => {
    expect(openableUrl("https://pi.dev")).toBe("https://pi.dev/");
    expect(openableUrl("http://example.com/a?b=1#c")).toBe("http://example.com/a?b=1#c");
    expect(openableUrl("  mailto:someone@example.com")).toBe("mailto:someone@example.com");
  });

  it("refuses schemes the operating system would act on", () => {
    for (const url of [
      "javascript:alert(1)",
      "file:///Users/harley/.ssh/id_rsa",
      "data:text/html,<script>alert(1)</script>",
      "vscode://file/etc/passwd",
      "chrome://settings",
      "blob:file:///deadbeef"
    ]) {
      expect(openableUrl(url)).toBeNull();
    }
  });

  it("refuses relative and non-string hrefs", () => {
    // A relative href reaches the renderer resolved against the app's own URL,
    // which makes it a local file — never something to hand to the OS.
    expect(openableUrl("./notes.md")).toBeNull();
    expect(openableUrl("")).toBeNull();
    expect(openableUrl(undefined)).toBeNull();
    expect(openableUrl(42)).toBeNull();
  });
});
