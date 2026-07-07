import type { FetchFn } from "./tavily.ts";
import type { SearchProvider, SearchResult } from "./types.ts";

interface BraveResult {
  title: string;
  url: string;
  description?: string;
}
interface BraveResponse {
  web?: { results?: BraveResult[] };
}

/**
 * Brave provider (keyed). `GET https://api.search.brave.com/res/v1/web/search?q=&count=`
 * with the `X-Subscription-Token` header (design §5; no maintained npm client exists, so
 * hand-rolled `fetch`). The key rides ONLY in the request header — never logged, never on
 * the ACP wire (§10). Maps `web.results[]` → `SearchResult`; throws on a non-2xx.
 */
export function brave(opts: { apiKey: string; doFetch?: FetchFn }): SearchProvider {
  const doFetch: FetchFn = opts.doFetch ?? fetch;
  return {
    name: "brave",
    async search(query: string, limit: number, signal?: AbortSignal): Promise<SearchResult[]> {
      const url = new URL("https://api.search.brave.com/res/v1/web/search");
      url.searchParams.set("q", query);
      url.searchParams.set("count", String(limit));
      const res = await doFetch(url.toString(), {
        method: "GET",
        headers: { Accept: "application/json", "X-Subscription-Token": opts.apiKey },
        signal,
      });
      if (!res.ok) {
        const body = (await res.text().catch(() => "")).slice(0, 200);
        throw new Error(`Brave search failed: HTTP ${res.status} ${body}`.trim());
      }
      const data = (await res.json()) as BraveResponse;
      return (data.web?.results ?? []).slice(0, limit).map((r) => ({
        title: r.title || r.url,
        url: r.url,
        snippet: r.description || undefined,
      }));
    },
  };
}
