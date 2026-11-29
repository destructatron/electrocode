import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { api } from "./api.js";

/**
 * Renders message text as markdown (headings, lists, links, code, tables).
 *
 * Model output is untrusted: react-markdown never executes raw HTML in the
 * source (it is shown as literal text), and a link never opens inside the app —
 * a click hands the URL to the operating system, so it opens in the user's
 * browser. The anchor keeps its href, so assistive tech still announces a link
 * and Enter activates it; main decides which schemes are safe to open.
 */
export function Markdown({ text }: { text: string }): React.JSX.Element {
  return (
    <div className="md">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          a: ({ node: _node, href, ...props }) => (
            <a
              {...props}
              href={href}
              onClick={(event) => {
                // One handler covers every activation path: a mouse click, Enter
                // on the focused link, and VoiceOver's double-tap all dispatch a
                // click event here.
                event.preventDefault();
                if (href) void api.shell.openExternal(href);
              }}
            />
          )
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}
