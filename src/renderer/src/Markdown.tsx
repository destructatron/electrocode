import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

/**
 * Renders message text as markdown (headings, lists, links, code, tables).
 *
 * Model output is untrusted: react-markdown never executes raw HTML in the
 * source (it is shown as literal text), and outbound links open in a new tab
 * with `noopener` so the opened page can't reach back into this window.
 */
export function Markdown({ text }: { text: string }): React.JSX.Element {
  return (
    <div className="md">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          a: ({ node: _node, ...props }) => (
            <a {...props} target="_blank" rel="noopener noreferrer" />
          ),
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}
