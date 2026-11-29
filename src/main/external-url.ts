/**
 * Which links a model's markdown may hand to the operating system.
 *
 * `shell.openExternal` asks the OS to open a URL, which means a `file:` path
 * opens in Finder or an editor and a custom scheme can launch an arbitrary
 * installed app. Model output is untrusted, so only web and mail links are
 * passed through. A relative href is refused too: by the time the renderer
 * reads it, it has been resolved against the app's own URL and would look like
 * a local file.
 */
const OPENABLE_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

/** The URL to open, or null when it must not be opened at all. */
export function openableUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  return OPENABLE_PROTOCOLS.has(url.protocol) ? url.href : null;
}
