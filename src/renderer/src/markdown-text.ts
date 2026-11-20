/**
 * The plain text that <Markdown> shows for `text` — what a reader sees on
 * screen. Used for accessible names and live-region announcements, so the
 * a11y tree mirrors the *rendered* screen instead of the markdown source.
 *
 * This is a practical pass over the constructs models actually emit, not a
 * full CommonMark parser:
 * - links → link text, images → alt text
 * - emphasis/strikethrough markers removed (underscore forms are
 *   word-boundary guarded, like CommonMark, so snake_case survives)
 * - heading/blockquote/list markers removed, task checkboxes removed
 * - code fences keep their code; table separator lines and horizontal rules
 *   carry no text on screen; table pipes become spaces (cell text in order)
 *
 * Known approximation: markdown-like markers *inside* code spans (rare) are
 * simplified too, because the passes cannot tell code apart from prose.
 */
export function renderedMarkdownText(text: string): string {
  let out = text;

  // Fence lines, table separator rows, and horizontal rules carry no text on
  // screen: drop the whole line. (Any line made only of dashes/pipes/colons/
  // spaces with a dash run is a separator or hr.)
  out = out
    .split("\n")
    .filter(
      (line) =>
        !/^```/.test(line.trim()) &&
        !(/-{2,}/.test(line) && /^[\s|:-]+$/.test(line))
    )
    .join("\n");

  // Images → alt text; links → link text.
  out = out.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
  out = out.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");

  // Emphasis/strikethrough markers; two passes so ***bold italic*** and
  // nested forms resolve fully. The loop bails when a pass changes nothing.
  for (let pass = 0; pass < 2; pass++) {
    const next = out
      .replace(/\*\*([^*\n]+?)\*\*/g, "$1")
      .replace(/(?<!\w)~~(?=\S)([^~\n]+?)(?<=\S)~~(?!\w)/g, "$1")
      .replace(/(?<!\w)__(?=\S)([^_\n]+?)(?<=\S)__(?!\w)/g, "$1")
      .replace(/\*([^*\n]+?)\*/g, "$1")
      .replace(/(?<!\w)_(?=\S)([^_\n]+?)(?<=\S)_(?!\w)/g, "$1");
    if (next === out) break;
    out = next;
  }

  // Inline code: drop the backticks, keep the code.
  out = out.replace(/`([^`\n]+)`/g, "$1");

  // Line-anchored block markers: headings, blockquotes, lists, task items.
  out = out
    .split("\n")
    .map((line) =>
      line
        .replace(/^\s{0,3}#{1,6}\s+/, "")
        .replace(/^\s{0,3}>\s?/, "")
        .replace(/^\s*[-*+]\s+\[[ xX]\]\s+/, "")
        .replace(/^\s*([-*+]|\d+[.)])\s+/, "")
    )
    .join("\n");

  // Table pipes: cells keep their text, in reading order.
  out = out.replace(/\|/g, " ");

  return out;
}
