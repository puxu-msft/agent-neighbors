import { describe, expect, it } from "bun:test";
import { duckDuckGo, type DdgSearchFn } from "../src/websearch/providers/duckduckgo.ts";
import { tavily } from "../src/websearch/providers/tavily.ts";
import { brave } from "../src/websearch/providers/brave.ts";
import type { SearchResults } from "duck-duck-scrape";
import tavilyFixture from "./fixtures/websearch/tavily.json" with { type: "json" };
import braveFixture from "./fixtures/websearch/brave.json" with { type: "json" };
import ddgFixture from "./fixtures/websearch/ddg.json" with { type: "json" };

// Providers are unit-tested against recorded/doc-derived vendor shapes with the HTTP
// client (or duck-duck-scrape's `search`) INJECTED — zero network (design §9). Asserts:
// the vendor-JSON → SearchResult[] mapping, the request the client receives, and that a
// transport/HTTP/block error THROWS (never a misleading empty — NEW-ISSUE-B).

type FetchInit = Parameters<typeof fetch>[1];

/** A fetch stub that records the request and returns a canned Response. */
function stubFetch(response: Response): {
  fetch: typeof fetch;
  calls: Array<{ url: string; init: FetchInit }>;
} {
  const calls: Array<{ url: string; init: FetchInit }> = [];
  const f = (async (url: string | URL | Request, init?: FetchInit) => {
    calls.push({ url: String(url), init });
    return response;
  }) as unknown as typeof fetch;
  return { fetch: f, calls };
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("duckDuckGo provider", () => {
  it("maps the library's SearchResults rows → SearchResult[] and respects the limit", async () => {
    const fake: DdgSearchFn = async () => ddgFixture as unknown as SearchResults;
    const p = duckDuckGo({ search: fake });
    const rows = await p.search("acp protocol", 1);
    expect(p.name).toBe("duckduckgo");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({
      title: "Agent Client Protocol",
      url: "https://agentclientprotocol.com/",
      // DDG highlight markup (<b>…</b>) is stripped from the snippet.
      snippet: "The ACP protocol specification for editor-agent communication.",
    });
  });

  it("returns [] on a GENUINE empty (noResults:true), not a throw", async () => {
    const fake: DdgSearchFn = async () =>
      ({ noResults: true, vqd: "4-0", results: [] }) as unknown as SearchResults;
    const p = duckDuckGo({ search: fake });
    expect(await p.search("asldkfjqwoeiruzzz", 5)).toEqual([]);
  });

  it("PROPAGATES a block/anomaly throw (NEW-ISSUE-B: block must not masquerade as empty)", async () => {
    const fake: DdgSearchFn = async () => {
      throw new Error(
        "DDG detected an anomaly in the request, you are likely making requests too quickly.",
      );
    };
    const p = duckDuckGo({ search: fake });
    await expect(p.search("acp protocol", 5)).rejects.toThrow(/anomaly/);
  });
});

describe("tavily provider", () => {
  it("POSTs the documented body and maps results[] → SearchResult[]", async () => {
    const { fetch, calls } = stubFetch(json(tavilyFixture));
    const p = tavily({ apiKey: "tvly-secret", doFetch: fetch });
    const rows = await p.search("who is messi", 5);

    expect(p.name).toBe("tavily");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.tavily.com/search");
    expect(calls[0]!.init?.method).toBe("POST");
    const sentBody = JSON.parse(String(calls[0]!.init?.body));
    expect(sentBody).toMatchObject({
      api_key: "tvly-secret",
      query: "who is messi",
      max_results: 5,
    });

    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({
      title: "Lionel Messi Facts | Britannica",
      url: "https://www.britannica.com/facts/Lionel-Messi",
      snippet:
        "Lionel Messi, in full Lionel Andres Messi, is an Argentine-born football (soccer) player.",
    });
  });

  it("THROWS on a non-2xx response (surfaces status)", async () => {
    const { fetch } = stubFetch(new Response("unauthorized", { status: 401 }));
    const p = tavily({ apiKey: "bad", doFetch: fetch });
    await expect(p.search("q", 5)).rejects.toThrow(/401/);
  });
});

describe("brave provider", () => {
  it("GETs with q+count and the subscription-token header, maps web.results[] → SearchResult[]", async () => {
    const { fetch, calls } = stubFetch(json(braveFixture));
    const p = brave({ apiKey: "brave-secret", doFetch: fetch });
    const rows = await p.search("python frameworks", 3);

    expect(p.name).toBe("brave");
    expect(calls).toHaveLength(1);
    const u = new URL(calls[0]!.url);
    expect(u.origin + u.pathname).toBe("https://api.search.brave.com/res/v1/web/search");
    expect(u.searchParams.get("q")).toBe("python frameworks");
    expect(u.searchParams.get("count")).toBe("3");
    const headers = new Headers(calls[0]!.init?.headers);
    expect(headers.get("X-Subscription-Token")).toBe("brave-secret");

    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({
      title: "Python Web Frameworks",
      url: "https://example.com/python-frameworks",
      snippet: "A survey of Python web frameworks including Django and Flask.",
    });
  });

  it("THROWS on a non-2xx response (surfaces status)", async () => {
    const { fetch } = stubFetch(new Response("rate limited", { status: 429 }));
    const p = brave({ apiKey: "brave", doFetch: fetch });
    await expect(p.search("q", 5)).rejects.toThrow(/429/);
  });
});
