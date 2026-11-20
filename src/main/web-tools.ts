// Web tools: `web_search` (provider-based, DuckDuckGo by default) and
// `web_fetch` (direct HTTP + text extraction). Inspired by the
// pi-native-search pi extension.
//
// The search backend is a pluggable WebSearchProvider, not DuckDuckGo:
// DuckDuckGo is the default because it needs no API key; keyed services
// (Tavily, Firecrawl, ...) are added by registering a factory with
// `registerWebSearchProvider(id, factory)` and selecting the id through
// settings. `web_fetch` is provider-agnostic and stays local.
//
// Electron-free: unit-tested in plain Node.
import { Type } from "@earendil-works/pi-ai";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import type { Extension } from "@earendil-works/pi-durable";

// ── Types ───────────────────────────────────────────────────────────────────

/** One search hit, as presented to the model. */
export type WebSearchResult = {
  title: string;
  url: string;
  snippet?: string;
};

export type WebSearchOptions = {
  /** Cancellation (wired to the tool call's abort signal). */
  signal?: AbortSignal;
  /** Maximum results to return (default 8, clamped to 1-20). */
  maxResults?: number;
  /** Injectable fetch (tests). */
  fetchImpl?: typeof fetch;
};

/**
 * A web search backend. Implementations must return results for a query, or
 * throw (the tool reports the error to the model).
 */
export type WebSearchProvider = {
  readonly id: string;
  readonly name: string;
  /** True when the backend needs an API key (informational for future UI). */
  readonly requiresApiKey?: boolean;
  search(query: string, options?: WebSearchOptions): Promise<WebSearchResult[]>;
};

export type WebFetchOptions = {
  signal?: AbortSignal;
  maxLines?: number;
  maxBytes?: number;
  fetchImpl?: typeof fetch;
};

export type WebFetchResult = {
  url: string;
  /** Final URL after redirects. */
  finalUrl: string;
  status: number;
  text: string;
  truncated: boolean;
  totalLines: number;
  outputLines: number;
};

// ── Truncation (head, never a partial line) ─────────────────────────────────

export const WEB_MAX_LINES = 2000;
export const WEB_MAX_BYTES = 50 * 1024;

export type WebTruncation = {
  content: string;
  truncated: boolean;
  truncatedBy: "lines" | "bytes" | null;
  totalLines: number;
  totalBytes: number;
  outputLines: number;
};

export function truncateHead(
  content: string,
  options: { maxLines?: number; maxBytes?: number } = {}
): WebTruncation {
  const maxLines = options.maxLines ?? WEB_MAX_LINES;
  const maxBytes = options.maxBytes ?? WEB_MAX_BYTES;
  const lines = content.length === 0 ? [] : content.split("\n");
  const totalLines = lines.length;
  const totalBytes = Buffer.byteLength(content, "utf8");

  const kept: string[] = [];
  let bytes = 0;
  let truncated = false;
  let truncatedBy: "lines" | "bytes" | null = null;

  for (const line of lines) {
    const lineBytes = Buffer.byteLength(line, "utf8");
    if (kept.length >= maxLines) {
      truncated = true;
      truncatedBy = "lines";
      break;
    }
    // Never a partial line: a line that would exceed the byte limit is
    // dropped, so a first line longer than the limit yields empty output.
    if (bytes + lineBytes > maxBytes) {
      truncated = true;
      truncatedBy = "bytes";
      break;
    }
    kept.push(line);
    bytes += lineBytes;
  }

  return {
    content: kept.join("\n"),
    truncated,
    truncatedBy,
    totalLines,
    totalBytes,
    outputLines: kept.length
  };
}

// ── HTML → text ─────────────────────────────────────────────────────────────

const ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
  "&apos;": "'",
  "&nbsp;": " "
};

export function decodeEntities(text: string): string {
  return text
    .replace(/&#(\d+);/g, (_, n) => {
      const code = Number(n);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : "";
    })
    .replace(/&[a-z]+;|&#\d+;/gi, (m) => ENTITIES[m] ?? (ENTITIES[m.toLowerCase()] ?? ""));
}

/**
 * HTML to readable text for the model: scripts/styles/comments removed, block
 * boundaries become newlines, tags gone, entities decoded, whitespace
 * normalized. Deliberately regex-based (no DOM dependency in the main
 * process); source newlines inside a block are insignificant, like in the
 * rendered page.
 */
export function htmlToText(html: string): string {
  const BLOCK = "\u0000";
  const text = decodeEntities(
    html
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
      .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, " ")
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(
        /<\/(p|div|section|article|li|ul|ol|table|tr|h[1-6]|pre|blockquote|figure)>/gi,
        BLOCK
      )
      .replace(/<br\s*\/?>/gi, BLOCK)
      .replace(/<[^>]+>/g, " ")
  ).replace(/\s+/g, " ");
  return text
    .split(BLOCK)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join("\n");
}

// ── Web fetch ───────────────────────────────────────────────────────────────

const FETCH_HEADERS = {
  "User-Agent": "Mozilla/5.0 (compatible; Electrocode/1.0)",
  Accept: "text/html,text/plain,application/json,*/*"
};

/** Fetch a URL and return its text content (HTML converted, truncated). */
export async function fetchWebPage(url: string, options: WebFetchOptions = {}): Promise<WebFetchResult> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Invalid URL: ${url}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Only http(s) URLs are supported, got ${parsed.protocol}`);
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const res = await fetchImpl(url, { signal: options.signal, headers: FETCH_HEADERS });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}${res.statusText ? " " + res.statusText : ""}`);
  }

  const contentType = res.headers.get("content-type") ?? "";
  let text: string;
  if (contentType.includes("application/json")) {
    try {
      text = JSON.stringify(await res.json(), null, 2);
    } catch {
      text = await res.text();
    }
  } else {
    text = await res.text();
  }
  if (contentType.includes("text/html")) text = htmlToText(text);
  else text = text.replace(/[ \t]+\n/g, "\n");

  const trunc = truncateHead(text, {
    maxLines: options.maxLines,
    maxBytes: options.maxBytes
  });
  return {
    url,
    finalUrl: res.url || url,
    status: res.status,
    text: trunc.content,
    truncated: trunc.truncated,
    totalLines: trunc.totalLines,
    outputLines: trunc.outputLines
  };
}

// ── DuckDuckGo provider (default, no key) ───────────────────────────────────

/** DDG's result links are redirects (`//duckduckgo.com/l/?uddg=<url>`); decode them. */
export function extractDdgUrl(raw: string): string {
  const uddg = raw.match(/[?&]uddg=([^&]+)/)?.[1];
  if (uddg) {
    try {
      return decodeURIComponent(uddg);
    } catch {
      /* fall through */
    }
  }
  if (raw.startsWith("//")) return `https:${raw}`;
  return raw;
}

/** Parse DuckDuckGo's `html.duckduckgo.com` result page (see pi-native-search). */
export function parseDdgHtml(html: string, maxResults = 8): WebSearchResult[] {
  const titles: { url: string; title: string }[] = [];
  let m: RegExpExecArray | null;
  const titleRe = /<a[^>]+class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  while ((m = titleRe.exec(html)) && titles.length < maxResults) {
    titles.push({
      url: extractDdgUrl(m[1]!),
      title: decodeEntities(m[2]!.replace(/<[^>]+>/g, "")).trim()
    });
  }
  const snippets: string[] = [];
  const snippetRe = /<a[^>]+class="result__snippet"[^>]*>([\s\S]*?)<\/a>/gi;
  while ((m = snippetRe.exec(html)) && snippets.length < maxResults) {
    snippets.push(decodeEntities(m[1]!.replace(/<[^>]+>/g, "")).trim());
  }
  const results: WebSearchResult[] = [];
  for (let i = 0; i < titles.length; i++) {
    const snippet = snippets[i]?.replace(/\s+/g, " ");
    results.push({ ...titles[i]!, ...(snippet ? { snippet } : {}) });
  }
  return results;
}

export function createDuckDuckGoProvider(): WebSearchProvider {
  return {
    id: "duckduckgo",
    name: "DuckDuckGo",
    async search(query, options = {}) {
      const fetchImpl = options.fetchImpl ?? fetch;
      const res = await fetchImpl(
        `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`,
        { signal: options.signal, headers: FETCH_HEADERS }
      );
      if (!res.ok) throw new Error(`DuckDuckGo search failed: HTTP ${res.status}`);
      return parseDdgHtml(await res.text(), options.maxResults ?? 8);
    }
  };
}

// ── Provider registry (extension point) ─────────────────────────────────────

/**
 * Config a factory may read; keyed providers will pull their API key from the
 * app's credential store (wired when the first keyed provider lands).
 */
export type WebSearchProviderConfig = Record<string, unknown>;

type WebSearchProviderFactory = (config?: WebSearchProviderConfig) => WebSearchProvider;

const providerFactories = new Map<string, WebSearchProviderFactory>();

/** Register (or replace) a search backend. Ids are case-insensitive. */
export function registerWebSearchProvider(id: string, factory: WebSearchProviderFactory): void {
  providerFactories.set(id.toLowerCase(), factory);
}

export function webSearchProviderIds(): string[] {
  return [...providerFactories.keys()].sort();
}

/** Build the search backend named `id` (default `duckduckgo`). */
export function createWebSearchProvider(id: string = "duckduckgo"): WebSearchProvider {
  const factory = providerFactories.get(id.toLowerCase());
  if (!factory) {
    throw new Error(
      `Unknown web search provider "${id}". Known providers: ${webSearchProviderIds().join(", ")}`
    );
  }
  return factory();
}

registerWebSearchProvider("duckduckgo", createDuckDuckGoProvider);

// ── Result formatting ───────────────────────────────────────────────────────

export function formatSearchResults(query: string, results: WebSearchResult[]): string {
  if (results.length === 0) return `No results found for "${query}".`;
  return results
    .map((r, i) => `${i + 1}. **${r.title}**\n   ${r.url}${r.snippet ? `\n   ${r.snippet}` : ""}`)
    .join("\n\n");
}

// ── Tools ───────────────────────────────────────────────────────────────────

export type WebToolsConfig = {
  /** Search backend id (default `duckduckgo`); see settings. */
  provider?: string;
  /** Replace the search backend entirely (tests). */
  searchProvider?: WebSearchProvider;
  /** Injectable fetch for both tools (tests). */
  fetchImpl?: typeof fetch;
};

/**
 * The `electrocode.web` extension: `web_search` + `web_fetch`. Installed once
 * in `Runtime.init` like the coding tools.
 */
export function createWebTools(config: WebToolsConfig = {}): Extension {
  const provider = config.searchProvider ?? createWebSearchProvider(config.provider ?? "duckduckgo");

  const webSearch = defineTool({
    name: "web_search",
    description: `Search the web using ${provider.name}. Returns up to 8 results (numbered title, URL, snippet). Use web_fetch to read a full page.`,
    parameters: Type.Object({
      query: Type.String({ description: "Search query" }),
      maxResults: Type.Optional(
        Type.Number({ description: "Maximum number of results (1-20, default 8)" })
      )
    }),
    async execute(args, _api, context) {
      try {
        const maxResults = Math.min(20, Math.max(1, Math.trunc(args.maxResults ?? 8)));
        const results = await provider.search(args.query, {
          signal: context.abortSignal,
          maxResults,
          fetchImpl: config.fetchImpl
        });
        return {
          output: [{ type: "text", text: formatSearchResults(args.query, results) }],
          details: { provider: provider.id, query: args.query, count: results.length }
        };
      } catch (error) {
        if (context.abortSignal?.aborted) {
          return { isError: true, output: [{ type: "text", text: "Search cancelled." }] };
        }
        return {
          isError: true,
          output: [{ type: "text", text: `Search error: ${(error as Error).message}` }]
        };
      }
    },
    // A search is an idempotent read; a rerun after an interrupted recovery
    // is safe and cheap.
    replay: "safe"
  });

  const webFetch = defineTool({
    name: "web_fetch",
    description: `Fetch a web page's text content (HTML is converted to text). Truncated to ${WEB_MAX_LINES} lines or ${WEB_MAX_BYTES / 1024}KB (whichever is hit first).`,
    parameters: Type.Object({
      url: Type.String({ description: "URL to fetch (http or https)" })
    }),
    async execute(args, _api, context) {
      try {
        const result = await fetchWebPage(args.url, {
          signal: context.abortSignal,
          fetchImpl: config.fetchImpl
        });
        const note = result.truncated
          ? `\n\n[Truncated: showing ${result.outputLines} of ${result.totalLines} lines]`
          : "";
        return {
          output: [{ type: "text", text: result.text + note }],
          details: {
            url: result.url,
            finalUrl: result.finalUrl,
            status: result.status,
            truncated: result.truncated
          }
        };
      } catch (error) {
        if (context.abortSignal?.aborted) {
          return { isError: true, output: [{ type: "text", text: "Fetch cancelled." }] };
        }
        return {
          isError: true,
          output: [{ type: "text", text: `Fetch error: ${(error as Error).message}` }]
        };
      }
    },
    replay: "safe"
  });

  return defineExtension({
    name: "electrocode.web",
    tools: [webSearch, webFetch]
  });
}
