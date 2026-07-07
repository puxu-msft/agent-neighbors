import { tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import type { SearchProvider, SearchResult } from "./providers/types.ts";

/**
 * The built-in `web_search` tool (design §6), surfaced to the model as
 * `mcp__websearch__web_search`. Owns the zod input schema, the provider call, markdown
 * formatting, `is_error` fencing, and the WIRED per-search timeout.
 *
 * Delivery is markdown TEXT (design §1/§3): Claude Code's MCP→Anthropic bridge flattens
 * every non-text MCP block to text, so `resource_link` is unreachable via MCP. A
 * markdown-capable ACP client typically renders `[title](url)` as a clickable link.
 */
export function webSearchTool(
  provider: SearchProvider,
  opts: { maxResults: number; timeoutMs: number },
) {
  return tool(
    "web_search",
    "Search the web for current information. Returns a markdown list of results, each a " +
      "[title](url) with a short snippet. Use for live/recent facts the model may not know.",
    {
      query: z.string().min(1).describe("The search query."),
      max_results: z
        .number()
        .int()
        .min(1)
        .max(20)
        .optional()
        .describe("Maximum number of results to return (1-20)."),
    },
    async (
      args,
      extra,
    ): Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }> => {
      const query = args.query;
      const limit = clamp(args.max_results ?? opts.maxResults, 1, 20);

      // Wire the configured timeout: an AbortController + setTimeout bounds the call even
      // when the provider ignores the signal (DuckDuckGo's `needle` client) — we RACE the
      // provider promise against the abort so a stalled fetch can't hang the turn unbounded
      // (review MAJOR: timeoutMs must not be dead config). Compose with any upstream signal
      // the SDK passed (feature-detected — `extra` is typed `unknown`). Timer cleared in
      // `finally`, so a fast success leaves no dangling timer.
      const ctrl = new AbortController();
      const timer = setTimeout(
        () => ctrl.abort(new Error(`Web search timed out after ${opts.timeoutMs}ms`)),
        opts.timeoutMs,
      );
      const upstream = (extra as { signal?: AbortSignal } | undefined)?.signal;
      if (upstream instanceof AbortSignal) {
        if (upstream.aborted) {
          ctrl.abort(upstream.reason);
        } else {
          upstream.addEventListener("abort", () => ctrl.abort(upstream.reason), { once: true });
        }
      }

      try {
        const results = await raceAbort(provider.search(query, limit, ctrl.signal), ctrl.signal);
        if (results.length === 0) {
          return { content: [{ type: "text", text: `No results for "${query}".` }] };
        }
        return { content: [{ type: "text", text: formatMarkdown(results) }] };
      } catch (err) {
        // Never swallow: surface the failure as an is_error result (the reducer's is_error
        // path fences it) so a block/timeout is legible, not a silent empty (design §5).
        const msg = err instanceof Error ? err.message : String(err);
        return { content: [{ type: "text", text: `Web search failed: ${msg}` }], isError: true };
      } finally {
        clearTimeout(timer);
      }
    },
  );
}

/** A numbered markdown list — each `N. [title](url)` with an indented snippet line. Titles
 *  are trimmed; a missing title falls back to the url. Snippet interior whitespace/newlines
 *  are collapsed to single spaces so a multi-line snippet can't break the list indentation. */
function formatMarkdown(results: SearchResult[]): string {
  return results
    .map((r, i) => {
      const title = collapse(r.title || r.url);
      const line = `${i + 1}. [${title}](${r.url})`;
      const snippet = r.snippet ? collapse(r.snippet) : "";
      return snippet ? `${line}\n   ${snippet}` : line;
    })
    .join("\n");
}

/** Collapse runs of whitespace (incl. newlines) to a single space and trim. */
function collapse(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

function clamp(n: number, lo: number, hi: number): number {
  if (!Number.isFinite(n)) {
    return lo;
  }
  return Math.max(lo, Math.min(hi, Math.floor(n)));
}

/** Race a promise against an AbortSignal — rejects with the signal's reason if it aborts
 *  first (bounds a provider that ignores the signal). Resolves/rejects with the promise
 *  otherwise, detaching the abort listener either way. */
function raceAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      reject(abortReason(signal));
      return;
    }
    const onAbort = (): void => reject(abortReason(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error("Web search aborted");
}
