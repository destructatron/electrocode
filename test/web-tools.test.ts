// Web tools: DuckDuckGo parsing, HTML→text, truncation, the pluggable
// search-provider registry, and the web_search/web_fetch tools — all with
// injected fetch, so the suite never touches the network.
import { describe, expect, it } from "vitest";
import {
  createDuckDuckGoProvider,
  createWebSearchProvider,
  createWebTools,
  decodeEntities,
  extractDdgUrl,
  fetchWebPage,
  formatSearchResults,
  htmlToText,
  parseDdgHtml,
  registerWebSearchProvider,
  truncateHead,
  webSearchProviderIds,
  type WebSearchResult
} from "../src/main/web-tools.js";

// ── fetch stubs ─────────────────────────────────────────────────────────────

type StubResponse = {
  status: number;
  ok: boolean;
  statusText: string;
  url: string;
  contentType: string;
  body: string;
};

function stubResponse(opts: Partial<StubResponse> = {}): Response {
  const status = opts.status ?? 200;
  const body = opts.body ?? "";
  return {
    status,
    ok: opts.ok ?? status < 400,
    statusText: opts.statusText ?? (status === 404 ? "Not Found" : "OK"),
    url: opts.url ?? "https://example.com/",
    headers: {
      get: (name: string) =>
        name.toLowerCase() === "content-type" ? (opts.contentType ?? "") : null
    },
    text: async () => body,
    json: async () => JSON.parse(body || "null")
  } as unknown as Response;
}

function stubFetch(handler: (url: string, init?: RequestInit) => StubResponse | Promise<StubResponse>) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const out = await handler(url, init);
    return stubResponse(out);
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

// DDG result page shaped like html.duckduckgo.com (result__a + result__snippet).
const DDG_HTML = `<html><body>
  <div class="result">
    <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fpage&amp;rut=1">Example&nbsp;Title</a>
    <a class="result__snippet">A <b>snippet</b> with &amp; entities.</a>
  </div>
  <div class="result">
    <a class="result__a" href="https://docs.example.org/guide">Direct Link</a>
    <a class="result__snippet">Second snippet</a>
  </div>
  <div class="result">
    <a class="result__a" href="https://third.example.net">Third</a>
    <a class="result__snippet">Third snippet</a>
  </div>
</body></html>`;

// ── truncation ──────────────────────────────────────────────────────────────

describe("truncateHead", () => {
  it("returns whole content under the limits", () => {
    const r = truncateHead("a\nb\nc");
    expect(r.content).toBe("a\nb\nc");
    expect(r.truncated).toBe(false);
    expect(r.truncatedBy).toBeNull();
    expect(r.totalLines).toBe(3);
    expect(r.outputLines).toBe(3);
  });

  it("keeps the head at the line limit", () => {
    const r = truncateHead("1\n2\n3\n4\n5", { maxLines: 3 });
    expect(r.content).toBe("1\n2\n3");
    expect(r.truncated).toBe(true);
    expect(r.truncatedBy).toBe("lines");
    expect(r.totalLines).toBe(5);
    expect(r.outputLines).toBe(3);
  });

  it("keeps the head at the byte limit without partial lines", () => {
    const r = truncateHead("aa\nbb\ncc\ndd", { maxBytes: 5 }); // aa + \n + bb = 5
    expect(r.content).toBe("aa\nbb");
    expect(r.truncated).toBe(true);
    expect(r.truncatedBy).toBe("bytes");
  });

  it("yields empty output when the first line alone exceeds the byte limit", () => {
    const r = truncateHead("abcdefgh", { maxBytes: 5 });
    expect(r.content).toBe("");
    expect(r.truncated).toBe(true);
    expect(r.truncatedBy).toBe("bytes");
  });

  it("handles empty content", () => {
    const r = truncateHead("");
    expect(r.content).toBe("");
    expect(r.totalLines).toBe(0);
    expect(r.truncated).toBe(false);
  });
});

// ── HTML → text ─────────────────────────────────────────────────────────────

describe("htmlToText", () => {
  it("removes scripts/styles and maps block boundaries to newlines", () => {
    const html = `<html><head><style>.x{color:red}</style></head><body>
      <script>var x = 1;</script>
      <h1>Title</h1><p>First
      paragraph</p><p>Second</p>
    </body></html>`;
    const text = htmlToText(html);
    expect(text).toBe("Title\nFirst paragraph\nSecond");
    expect(text).not.toContain("var x");
    expect(text).not.toContain("color:red");
  });

  it("decodes entities and collapses whitespace", () => {
    const text = htmlToText(`<p>a &amp; b<br/>c   d</p>`);
    expect(text).toBe("a & b\nc d");
  });
});

describe("decodeEntities", () => {
  it("decodes named and numeric entities", () => {
    expect(decodeEntities("a&amp;b&#65;")).toBe("a&bA");
    expect(decodeEntities("&quot;quoted&quot; and &#39;single&#39;")).toBe('"quoted" and \'single\'');
  });
});

// ── DuckDuckGo parsing ──────────────────────────────────────────────────────

describe("extractDdgUrl", () => {
  it("decodes uddg redirect links", () => {
    expect(extractDdgUrl("//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fx")).toBe(
      "https://example.com/x"
    );
  });
  it("prefixes protocol-relative urls", () => {
    expect(extractDdgUrl("//example.com/y")).toBe("https://example.com/y");
  });
  it("passes direct urls through", () => {
    expect(extractDdgUrl("https://example.com/z")).toBe("https://example.com/z");
  });
});

describe("parseDdgHtml", () => {
  it("parses titles, decoded urls, and paired snippets", () => {
    const results = parseDdgHtml(DDG_HTML);
    expect(results).toHaveLength(3);
    expect(results[0]).toEqual({
      title: "Example Title",
      url: "https://example.com/page",
      snippet: "A snippet with & entities."
    });
    expect(results[1].title).toBe("Direct Link");
    expect(results[1].url).toBe("https://docs.example.org/guide");
    expect(results[1].snippet).toBe("Second snippet");
    expect(results[2].title).toBe("Third");
  });

  it("honors maxResults", () => {
    expect(parseDdgHtml(DDG_HTML, 2)).toHaveLength(2);
  });

  it("returns [] for a page with no results", () => {
    expect(parseDdgHtml("<html><body>no results</body></html>")).toEqual([]);
  });
});

describe("createDuckDuckGoProvider", () => {
  it("searches through the injected fetch and parses results", async () => {
    const { fetchImpl, calls } = stubFetch(() => ({
      contentType: "text/html",
      body: DDG_HTML
    }));
    const provider = createDuckDuckGoProvider();
    const results = await provider.search("example query", { fetchImpl });
    expect(calls[0].url).toBe("https://html.duckduckgo.com/html/?q=example%20query");
    expect(results.map((r) => r.title)).toContain("Example Title");
    expect(results).toHaveLength(3);
  });

  it("throws on HTTP errors", async () => {
    const { fetchImpl } = stubFetch(() => ({ status: 429 }));
    await expect(createDuckDuckGoProvider().search("x", { fetchImpl })).rejects.toThrow(
      /DuckDuckGo search failed: HTTP 429/
    );
  });
});

// ── web fetch ───────────────────────────────────────────────────────────────

describe("fetchWebPage", () => {
  it("converts HTML to text", async () => {
    const { fetchImpl } = stubFetch(() => ({
      contentType: "text/html",
      body: "<html><body><h1>Hello</h1><p>World &amp; friends</p><script>nope</script></body></html>",
      url: "https://example.com/"
    }));
    const r = await fetchWebPage("https://example.com/", { fetchImpl });
    expect(r.text).toBe("Hello\nWorld & friends");
    expect(r.status).toBe(200);
    expect(r.truncated).toBe(false);
    expect(r.finalUrl).toBe("https://example.com/");
  });

  it("pretty-prints JSON", async () => {
    const { fetchImpl } = stubFetch(() => ({
      contentType: "application/json",
      body: '{"a":1}'
    }));
    const r = await fetchWebPage("https://api.example.com/data", { fetchImpl });
    expect(r.text).toBe('{\n  "a": 1\n}');
  });

  it("passes plain text through", async () => {
    const { fetchImpl } = stubFetch(() => ({
      contentType: "text/plain",
      body: "just text"
    }));
    const r = await fetchWebPage("https://example.com/plain.txt", { fetchImpl });
    expect(r.text).toBe("just text");
  });

  it("throws on non-ok responses", async () => {
    const { fetchImpl } = stubFetch(() => ({ status: 404 }));
    await expect(fetchWebPage("https://example.com/missing", { fetchImpl })).rejects.toThrow(
      /HTTP 404/
    );
  });

  it("rejects non-http(s) URLs", async () => {
    const { fetchImpl } = stubFetch(() => ({}));
    await expect(fetchWebPage("file:///etc/passwd", { fetchImpl })).rejects.toThrow(
      /Only http\(s\) URLs/
    );
    await expect(fetchWebPage("not a url", { fetchImpl })).rejects.toThrow(/Invalid URL/);
  });

  it("reports truncation", async () => {
    const { fetchImpl } = stubFetch(() => ({
      contentType: "text/plain",
      body: "l1\nl2\nl3\nl4\nl5"
    }));
    const r = await fetchWebPage("https://example.com/", { fetchImpl, maxLines: 2 });
    expect(r.text).toBe("l1\nl2");
    expect(r.truncated).toBe(true);
    expect(r.totalLines).toBe(5);
    expect(r.outputLines).toBe(2);
  });
});

// ── provider registry (extension point) ─────────────────────────────────────

describe("web search provider registry", () => {
  it("lists the built-in provider and defaults to duckduckgo", () => {
    expect(webSearchProviderIds()).toContain("duckduckgo");
    expect(createWebSearchProvider().id).toBe("duckduckgo");
    expect(createWebSearchProvider("DUCKDUCKGO").id).toBe("duckduckgo"); // case-insensitive
  });

  it("throws a helpful error for unknown ids", () => {
    expect(() => createWebSearchProvider("nope")).toThrow(/Unknown web search provider "nope"/);
  });

  it("accepts registered third-party backends (tavily-style)", async () => {
    const hits: WebSearchResult[] = [{ title: "t", url: "https://tavily.example" }];
    registerWebSearchProvider("tavily", () => ({
      id: "tavily",
      name: "Tavily",
      requiresApiKey: true,
      search: async () => hits
    }));
    const provider = createWebSearchProvider("tavily");
    expect(provider.name).toBe("Tavily");
    expect(await provider.search("q")).toEqual(hits);
  });
});

// ── tools ───────────────────────────────────────────────────────────────────

describe("createWebTools", () => {
  it("exposes web_search and web_fetch on the electrocode.web extension", () => {
    const extension = createWebTools();
    expect(extension.name).toBe("electrocode.web");
    expect(extension.tools?.map((t) => t.name)).toEqual(["web_search", "web_fetch"]);
  });

  it("web_search returns formatted results for the model", async () => {
    const { fetchImpl } = stubFetch(() => ({ contentType: "text/html", body: DDG_HTML }));
    const [webSearch] = createWebTools({ fetchImpl }).tools!;
    const result = await webSearch.execute(
      { query: "example" },
      {} as never,
      { abortSignal: undefined } as never
    );
    expect(result.isError).toBeFalsy();
    const text = (result.output?.[0] as { text: string }).text;
    expect(text).toContain("1. **Example Title**");
    expect(text).toContain("https://example.com/page");
    expect(text).toContain("A snippet with & entities.");
    expect(result.details).toEqual({ provider: "duckduckgo", query: "example", count: 3 });
  });

  it("web_search reports provider failures as error output", async () => {
    const { fetchImpl } = stubFetch(() => ({ status: 403 }));
    const [webSearch] = createWebTools({ fetchImpl }).tools!;
    const result = await webSearch.execute(
      { query: "example" },
      {} as never,
      { abortSignal: undefined } as never
    );
    expect(result.isError).toBe(true);
    expect((result.output?.[0] as { text: string }).text).toMatch(/Search error: DuckDuckGo/);
  });

  it("web_fetch returns page text and appends a truncation note", async () => {
    const { fetchImpl } = stubFetch((url) => ({
      contentType: "text/plain",
      body: Array.from({ length: 2001 }, (_, i) => `line ${i + 1}`).join("\n"),
      url
    }));
    const [, webFetch] = createWebTools({ fetchImpl }).tools!;
    const result = await webFetch.execute(
      { url: "https://example.com/long" },
      {} as never,
      { abortSignal: undefined } as never
    );
    expect(result.isError).toBeFalsy();
    const text = (result.output?.[0] as { text: string }).text;
    expect(text).toContain("line 1");
    expect(text).toContain("[Truncated: showing 2000 of 2001 lines]");
    expect((result as { details: { url: string; status: number; truncated: boolean } }).details)
      .toMatchObject({ url: "https://example.com/long", status: 200, truncated: true });
  });

  it("web_fetch reports fetch failures as error output", async () => {
    const { fetchImpl } = stubFetch(() => ({ status: 500 }));
    const [, webFetch] = createWebTools({ fetchImpl }).tools!;
    const result = await webFetch.execute(
      { url: "https://example.com/down" },
      {} as never,
      { abortSignal: undefined } as never
    );
    expect(result.isError).toBe(true);
    expect((result.output?.[0] as { text: string }).text).toMatch(/Fetch error: HTTP 500/);
  });

  it("uses a registered alternative backend when selected", async () => {
    registerWebSearchProvider("fake-search", () => ({
      id: "fake-search",
      name: "Fake",
      search: async () => [{ title: "Fake Hit", url: "https://fake.example" }]
    }));
    const extension = createWebTools({ provider: "fake-search" });
    const [webSearch] = extension.tools!;
    const result = await webSearch.execute(
      { query: "anything" },
      {} as never,
      { abortSignal: undefined } as never
    );
    expect(result.details).toMatchObject({ provider: "fake-search", count: 1 });
  });
});

describe("formatSearchResults", () => {
  it("says no results for an empty list", () => {
    expect(formatSearchResults("x", [])).toBe('No results found for "x".');
  });
  it("numbers and indents like the pi-native-search output", () => {
    const text = formatSearchResults("q", [
      { title: "T", url: "https://u", snippet: "s" },
      { title: "T2", url: "https://u2" }
    ]);
    expect(text).toBe("1. **T**\n   https://u\n   s\n\n2. **T2**\n   https://u2");
  });
});
