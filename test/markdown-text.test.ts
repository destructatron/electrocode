// renderedMarkdownText: the plain text <Markdown> shows on screen, used for
// accessible names and live-region announcements. Plain text must survive
// untouched; markdown constructs must come out as their rendered form.
import { describe, expect, it } from "vitest";
import { renderedMarkdownText } from "../src/renderer/src/markdown-text.js";

describe("renderedMarkdownText", () => {
  it("leaves plain text untouched", () => {
    expect(renderedMarkdownText("hello there")).toBe("hello there");
    expect(renderedMarkdownText("a  b\n c")).toBe("a  b\n c");
  });

  it("reduces links to their text and images to alt text", () => {
    expect(renderedMarkdownText("See [pi.dev](https://pi.dev) now")).toBe("See pi.dev now");
    expect(renderedMarkdownText("![a chart](img.png) here")).toBe("a chart here");
  });

  it("removes emphasis and strikethrough markers", () => {
    expect(renderedMarkdownText("a **bold** b")).toBe("a bold b");
    expect(renderedMarkdownText("a *italic* b")).toBe("a italic b");
    expect(renderedMarkdownText("***bold italic***")).toBe("bold italic");
    expect(renderedMarkdownText("a ~~gone~~ b")).toBe("a gone b");
  });

  it("keeps snake_case identifiers intact (word-boundary guarded underscores)", () => {
    expect(renderedMarkdownText("use snake_case_name here")).toBe("use snake_case_name here");
    expect(renderedMarkdownText("_emphasis_ and normal")).toBe("emphasis and normal");
  });

  it("strips heading, blockquote, and list markers (incl. task items)", () => {
    const input = ["# Head", "- one", "1. two", "> quoted", "- [ ] task", "- [x] done"].join("\n");
    expect(renderedMarkdownText(input)).toBe("Head\none\ntwo\nquoted\ntask\ndone");
  });

  it("keeps code (fences and inline) but drops the fence/backtick markers", () => {
    expect(renderedMarkdownText("run `npm test` now")).toBe("run npm test now");
    const fenced = "before\n```ts\nconst x = 1;\n```\nafter";
    expect(renderedMarkdownText(fenced)).toBe("before\nconst x = 1;\nafter");
  });

  it("renders tables as cell text and drops separator lines", () => {
    const table = ["| a | b |", "| --- | --- |", "| 1 | 2 |"].join("\n");
    // (compared with collapsed whitespace: cell spacing is trivia)
    expect(renderedMarkdownText(table).replace(/\s+/g, " ").trim()).toBe("a b 1 2");
    expect(renderedMarkdownText(table)).not.toContain("-");
  });

  it("drops horizontal rules (no text on screen)", () => {
    expect(renderedMarkdownText("above\n---\nbelow")).toBe("above\nbelow");
  });

  it("handles a realistic model answer end to end", () => {
    const answer =
      "## Setup\n\n- Install deps with `npm install`\n- Read [the docs](https://example.com)\n\nThat's **all**.\n\n---\n\n> Tip: ~~slow~~ quick";
    // strikethrough text is still on screen (with a line through it)
    expect(renderedMarkdownText(answer)).toBe(
      "Setup\n\nInstall deps with npm install\nRead the docs\n\nThat's all.\n\n\nTip: slow quick"
    );
  });
});
