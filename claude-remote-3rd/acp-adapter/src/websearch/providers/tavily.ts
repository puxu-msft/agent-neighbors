import type { SearchProvider, SearchResult } from "./types.ts";

/** The injectable HTTP client seam (defaults to the global `fetch`) — tests feed a stub. */
export type FetchFn = typeof fetch;

interface TavilyResult {
  title: string;
  url: string;
  content?: string;
}
interface TavilyResponse {
  results?: TavilyResult[];
}

/**
 * Tavily provider (keyed). `POST https://api.tavily.com/search` with `{api_key, query,
 * max_results}` (design §5). The key rides ONLY in the request body — never logged, never
 * on the ACP wire (§10). Maps `results[]` → `SearchResult`; throws on a non-2xx (surfacing
 * status + a body snippet) so the tool fences it rather than returning a misleading empty.
 */
export function tavily(opts: { apiKey: string; doFetch?: FetchFn }): SearchProvider {
  const doFetch: FetchFn = opts.doFetch ?? fetch;
  return {
    name: "tavily",
    async search(query: string, limit: number, signal?: AbortSignal): Promise<SearchResult[]> {
      const res = await doFetch("https://api.tavily.com/search", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ api_key: opts.apiKey, query, max_results: limit }),
        signal,
      });
      if (!res.ok) {
        const body = (await res.text().catch(() => "")).slice(0, 200);
        throw new Error(`Tavily search failed: HTTP ${res.status} ${body}`.trim());
      }
      const data = (await res.json()) as TavilyResponse;
      return (data.results ?? []).slice(0, limit).map((r) => ({
        title: r.title || r.url,
        url: r.url,
        snippet: r.content || undefined,
      }));
    },
  };
}
