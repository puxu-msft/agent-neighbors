/**
 * The pluggable search backend behind the built-in `web_search` tool (design §5).
 * One `SearchProvider` per vendor (DuckDuckGo default, Tavily/Brave keyed). Each takes
 * an injectable HTTP/client seam so unit tests feed recorded responses with zero network.
 */

/** A single web result, normalized across vendors. */
export interface SearchResult {
  title: string;
  url: string;
  snippet?: string;
}

export interface SearchProvider {
  readonly name: string;
  /**
   * Run a search and return up to `limit` results.
   *
   * MUST THROW on any transport / HTTP / auth / rate-limit / block error — it must
   * NEVER return a misleading empty. A block that masqueraded as "no results" would
   * silently degrade the tool's "search unavailable" message into a bland "No results"
   * (design §5 / review NEW-ISSUE-B). A GENUINE zero-hit query returns `[]`.
   *
   * `signal` is honored where the underlying client supports it (Tavily/Brave `fetch`);
   * the tool layer additionally races the whole call against a timeout so a provider
   * that ignores the signal (DuckDuckGo's `needle` client) is still bounded.
   */
  search(query: string, limit: number, signal?: AbortSignal): Promise<SearchResult[]>;
}
