import { search as ddgSearch, SafeSearchType, type SearchResults } from "duck-duck-scrape";
import type { SearchProvider, SearchResult } from "./types.ts";

/**
 * The subset of `duck-duck-scrape`'s `search` we depend on — injected in tests so the
 * provider mapping is exercised with zero network. The real `search` centralizes DDG's
 * fragile HTML parsing (battle-tested-over-hand-rolled, design §5).
 */
export type DdgSearchFn = (
  query: string,
  options?: { safeSearch?: SafeSearchType },
) => Promise<SearchResults>;

/**
 * DuckDuckGo provider (default, keyless). `duck-duck-scrape` THROWS on a DDG block
 * ("DDG detected an anomaly…") or server error (`is506`) — we let those propagate, which
 * IS the block classifier the design requires (NEW-ISSUE-B): a block never reaches the
 * `noResults`/`results` shape. `noResults:true` is therefore a GENUINE empty → `[]`.
 *
 * Reliability caveat (design §5): DDG HTML scraping is reliable from residential/local
 * IPs (the adapter's primary stdio/Zed use) but frequently rate-limited/blocked from
 * datacenter IPs; server/cloud deployments should configure Tavily/Brave.
 */
export function duckDuckGo(opts: { search?: DdgSearchFn } = {}): SearchProvider {
  const doSearch: DdgSearchFn = opts.search ?? (ddgSearch as DdgSearchFn);
  return {
    name: "duckduckgo",
    async search(query: string, limit: number, signal?: AbortSignal): Promise<SearchResult[]> {
      if (signal?.aborted) {
        throw new Error("Web search aborted");
      }
      // `needle` (duck-duck-scrape's client) does not honor an AbortSignal; the tool
      // layer's timeout race bounds this call. A block/anomaly THROWS here — propagate it.
      const res = await doSearch(query, { safeSearch: SafeSearchType.OFF });
      if (res.noResults) {
        return [];
      }
      return res.results.slice(0, limit).map((r) => ({
        title: r.title || r.url,
        url: r.url,
        // DDG leaves highlight markup (`<b>…</b>`) in the description — strip it so the
        // snippet is clean text for the markdown result (not literal tags).
        snippet: stripBold(r.description) || undefined,
      }));
    },
  };
}

/** Remove DuckDuckGo's `<b>`/`</b>` highlight markup from a snippet. */
function stripBold(s: string | undefined): string {
  return (s ?? "").replace(/<\/?b>/gi, "");
}
