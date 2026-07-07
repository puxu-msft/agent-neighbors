import { describe, expect, it } from "bun:test";
import { webSearchTool } from "../src/websearch/tool.ts";
import type { SearchProvider, SearchResult } from "../src/websearch/providers/types.ts";

// The built-in web_search tool: behavior asserts (link present, order, count, empty
// branch, isError fence, title fallback, and the WIRED timeout) — NOT byte-pinned to the
// exact template wording (tests-behavior-not-template-text). The provider is a stub so
// the tool logic is isolated from any network.

type CallResult = { content: Array<{ type: string; text: string }>; isError?: boolean };

function stubProvider(
  impl: (q: string, limit: number, signal?: AbortSignal) => Promise<SearchResult[]>,
): SearchProvider {
  return { name: "stub", search: impl };
}

async function run(
  provider: SearchProvider,
  opts: { maxResults?: number; timeoutMs?: number },
  args: { query: string; max_results?: number },
  extra?: unknown,
): Promise<CallResult> {
  const def = webSearchTool(provider, {
    maxResults: opts.maxResults ?? 5,
    timeoutMs: opts.timeoutMs ?? 10_000,
  });
  return (await def.handler(args as never, extra ?? {})) as CallResult;
}

const text = (r: CallResult): string => r.content.map((c) => c.text).join("\n");

describe("webSearchTool", () => {
  it("exposes the tool name + a query schema", () => {
    const def = webSearchTool(
      stubProvider(async () => []),
      { maxResults: 5, timeoutMs: 10_000 },
    );
    expect(def.name).toBe("web_search");
    expect(def.inputSchema).toHaveProperty("query");
  });

  it("formats hits as a numbered markdown list of [title](url), order + count preserved", async () => {
    const results: SearchResult[] = [
      { title: "First", url: "https://a.test/1", snippet: "snippet one" },
      { title: "Second", url: "https://b.test/2", snippet: "snippet two" },
    ];
    const r = await run(
      stubProvider(async () => results),
      {},
      { query: "acp" },
    );
    expect(r.isError).toBeFalsy();
    const t = text(r);
    expect(t).toContain("[First](https://a.test/1)");
    expect(t).toContain("[Second](https://b.test/2)");
    expect(t).toContain("snippet one");
    // order preserved: First appears before Second
    expect(t.indexOf("First")).toBeLessThan(t.indexOf("Second"));
    // numbered
    expect(t).toMatch(/1\.\s*\[First\]/);
    expect(t).toMatch(/2\.\s*\[Second\]/);
  });

  it("falls back to the url as the link text when the title is missing", async () => {
    const r = await run(
      stubProvider(async () => [{ title: "", url: "https://notitle.test/x" }]),
      {},
      { query: "acp" },
    );
    expect(text(r)).toContain("[https://notitle.test/x](https://notitle.test/x)");
  });

  it("returns a clear no-results message on a genuine empty (not isError)", async () => {
    const r = await run(
      stubProvider(async () => []),
      {},
      { query: "zzznotathing" },
    );
    expect(r.isError).toBeFalsy();
    expect(text(r).toLowerCase()).toContain("no results");
    expect(text(r)).toContain("zzznotathing");
  });

  it("fences a provider throw as isError (never swallowed)", async () => {
    const r = await run(
      stubProvider(async () => {
        throw new Error("DDG detected an anomaly");
      }),
      {},
      { query: "acp" },
    );
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("anomaly");
  });

  it("clamps max_results into [1,20] before calling the provider", async () => {
    let seenLimit = -1;
    const r = await run(
      stubProvider(async (_q, limit) => {
        seenLimit = limit;
        return [];
      }),
      { maxResults: 5 },
      { query: "acp", max_results: 999 },
    );
    expect(seenLimit).toBe(20);
    expect(r.isError).toBeFalsy();
  });

  it("WIRES timeoutMs: a hanging provider yields isError within the timeout (timer cleared)", async () => {
    const start = Date.now();
    // never resolves → only the wired AbortController+timeout can unblock the handler
    const r = await run(
      stubProvider(() => new Promise<SearchResult[]>(() => {})),
      { timeoutMs: 30 },
      { query: "acp" },
    );
    const elapsed = Date.now() - start;
    expect(r.isError).toBe(true);
    expect(text(r).toLowerCase()).toMatch(/tim(e|ed) ?out/);
    expect(elapsed).toBeLessThan(2_000); // unblocked by the timeout, not hung
  });

  it("collapses snippet newlines/whitespace so a multi-line snippet can't break the list", async () => {
    const r = await run(
      stubProvider(async () => [
        { title: "T", url: "https://a.test/1", snippet: "line one\n  line two\t more" },
      ]),
      {},
      { query: "acp" },
    );
    const t = text(r);
    // the snippet line has no interior newline (would break the numbered-list indentation)
    const snippetLine = t.split("\n").find((l) => l.includes("line one"));
    expect(snippetLine).toBeDefined();
    expect(snippetLine).toContain("line one line two more");
  });

  it("passes an AbortSignal to the provider", async () => {
    let gotSignal = false;
    await run(
      stubProvider(async (_q, _l, signal) => {
        gotSignal = signal instanceof AbortSignal;
        return [];
      }),
      {},
      { query: "acp" },
    );
    expect(gotSignal).toBe(true);
  });
});
