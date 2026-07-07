# Web Search Tool — Implementation Plan (TDD)

Design of record: `docs/web-search-tool-design.md` (reviewed to consensus, approved 2026-07-08).
Delivery: subagent-driven in a fresh session — kickoff in `docs/web-search-tool-kickoff.md`.

TDD throughout: write the test first, watch it fail, implement, green, commit with a precise pathspec (`git add -- <paths>` / `git commit -- <paths>` — shared worktree, NEVER `-A`/`-am`). One conventional commit per green phase. Run the suite from `acp-adapter/` with `bun test` (NOT `node --test`).

All new code lives under `src/websearch/`; wiring touches `src/driver/local-sdk.ts`, `src/session.ts`, `src/frontend/stdio.ts`, `src/frontend/server.ts`. **The reducer is not touched.**

---

## Phase 0 — deps + runtime probe (de-risk the default provider first)

The design's biggest implementation risk is the DDG default (§5): does `duck-duck-scrape` load + work under BOTH Bun and Node? Settle it before building on it.

1. `bun add duck-duck-scrape` (latest 2.2.7). `zod` is already present (4.4.3) — used for the tool schema. **This mutates the shared `package.json` + lockfile** — commit it alone with a precise pathspec (`git add -- package.json bun.lock* && git commit -- … -m "chore(acp-adapter): add duck-duck-scrape for web_search"`); coordinate if a peer is touching deps (shared worktree).
2. Throwaway probe (delete after): `import { search } from "duck-duck-scrape"` + one `search("acp protocol")` under `bun` AND under the repo's node runner. Confirm it imports (the `needle` dep) and returns rows on a residential IP.
   - If it FAILS under a runtime the adapter must support → switch the DDG provider impl to a hand-rolled `fetch("https://html.duckduckgo.com/html/?q=…")` fallback (design §5). **This is NOT "minimal":** DDG wraps result URLs in a `//duckduckgo.com/l/?uddg=<encoded>` redirect that must be URL-decoded, and the row/title/snippet selectors are the fragile HTML the design chose the package to avoid. Use `duck-duck-scrape`'s own parser source as the reference implementation (it handles the `uddg` decode + selectors); budget it as a real unit, not a one-liner. The `SearchProvider` contract + tests are identical either way.
3. **Do NOT commit the probe.** Record the outcome (which impl path chosen) in the Phase 1 commit message.

Gate: know which DDG impl you're building before Phase 1.

---

## Phase 1 — SearchProvider + the three providers (unit-tested, zero network)

Files: `src/websearch/providers/{types,duckduckgo,tavily,brave}.ts`, `test/websearch-providers.test.ts`, `test/fixtures/websearch/{tavily,brave}.json` (+ a DDG fixture per the chosen impl).

1. `types.ts` — `SearchResult { title; url; snippet? }`, `SearchProvider { name; search(query, limit, signal?): Promise<SearchResult[]> }`. Doc: `search` THROWS on transport/HTTP/auth/block — never returns a misleading empty.
2. Each provider takes an injectable client seam (`duck-duck-scrape`'s `search` fn, or a `doFetch = fetch`) so tests inject recorded responses. Constructors: `duckDuckGo({ search? })`, `tavily({ apiKey, doFetch? })`, `brave({ apiKey, doFetch? })`.
3. **Tavily** — `POST https://api.tavily.com/search` `{api_key, query, max_results}`; map `results[]` → `SearchResult`; throw on non-2xx (surface status + body snippet). Fixture: a **real** Tavily `/search` response — Tavily has a free tier; capture one real response (a true independent oracle). If truly keyless at build time, pin the exact doc URL + retrieval date in the fixture and label it doc-derived (do NOT claim "captured" — a doc-transcribed fixture that matches your own reading proves nothing per [[self-consistent-needs-independent-oracle]]).
4. **Brave** — `GET https://api.search.brave.com/res/v1/web/search?q=&count=` + `X-Subscription-Token`; map `web.results[]` → `SearchResult`; throw on non-2xx. Fixture: a **real** free-tier Brave response (same oracle discipline as Tavily).
5. **DuckDuckGo** — map the chosen impl's rows → `SearchResult`. **Block-vs-empty (design §5, review NEW-ISSUE-B):** classify a block-shaped response (challenge markers / HTTP 202/429 / zero rows on a non-trivial query) as a THROWN error, not an empty result. Unit-test both a normal-hits fixture AND a block-shaped fixture → asserts throw.

Tests (behavior, not byte-pinned): each provider maps its fixture → the expected `SearchResult[]`; each throws on its error/block fixture; the injected client receives the right URL/headers/body (assert the request, don't hit network). Commit: `feat(acp-adapter): web-search SearchProvider + DDG/Tavily/Brave (unit-tested)`.

---

## Phase 2 — the built-in web_search tool (unit-tested)

Files: `src/websearch/tool.ts`, `test/websearch-tool.test.ts`.

1. `webSearchTool(provider, { maxResults, timeoutMs }): SdkMcpToolDefinition` via the SDK `tool(name, desc, zodShape, handler)`:
   - `name: "web_search"`; schema `{ query: z.string().min(1).describe(…), max_results: z.number().int().min(1).max(20).optional() }`.
   - **Timeout (review MAJOR — do NOT leave `timeoutMs` unwired):** the handler builds an `AbortController`, `const t = setTimeout(() => ctrl.abort(), timeoutMs)`, composes it with `extra?.signal` if that exists (treat `extra` as `unknown` — feature-detect `.signal`, don't assume it), passes `ctrl.signal` to `provider.search`, and clears the timer in a `finally`. Without this the configured timeout does nothing and a stalled DDG fetch (the known-flaky default) hangs the turn unbounded.
   - handler body: `results = await provider.search(query, clamp(max_results ?? maxResults, 1, 20), ctrl.signal)`.
     - non-empty → `{ content: [{ type:"text", text: formatMarkdown(results) }] }`.
     - empty → `{ content: [{ type:"text", text: 'No results for "<query>".' }] }`.
     - provider throws (incl. abort/timeout) → `{ content: [{ type:"text", text: "Web search failed: " + msg }], isError: true }` (never swallow; the reducer's is_error path fences it).
2. `formatMarkdown(results)` — numbered markdown list, each `N. [title](url)` + indented snippet; title falls back to url when missing.

Tests: stub provider → assert markdown structure (link present, order preserved, count), the empty branch, the isError branch on a throwing provider, title-fallback, AND **a timeout test** (a fake provider whose `search` never resolves → the handler rejects/`isError` within `timeoutMs`, timer cleared). Behavior asserts, not template byte-pins ([[tests-behavior-not-template-text]]).

**Cosmetic (known, no action — implementer awareness):** the reducer titles a generic/MCP tool_call from `input.description ?? name` (tools.ts:188), and our input is `{query, max_results}` with no `description`, so the ACP tool_call title renders as the raw `mcp__websearch__web_search`, not "Web Search". Functional; a nicer title is a follow-up that would touch the reducer (out of scope — the design keeps the reducer untouched).

Commit: `feat(acp-adapter): built-in web_search tool (markdown, is_error, timeout)`.

---

## Phase 3 — config (unit-tested)

Files: `src/websearch/config.ts`, `test/websearch-config.test.ts`.

1. `readWebSearchConfig(env): WebSearchConfig` — mode `off | builtin | external | { unknown: <raw> }` (preserve the raw string so the validator distinguishes explicit-off from a typo — design §7). Also parse provider, apiKey, maxResults (default 5), timeoutMs (default 10000), and the external MCP JSON (`CLAUDE_ACP_WEB_SEARCH_MCP` → parsed `McpServerConfigForProcessTransport`).
2. `webSearchConfigError(cfg): string | undefined` (fail-closed, mirrors `serverConfigError`):
   - `{ unknown }` mode → error (NOT silent-off).
   - `builtin` + `tavily`/`brave` without apiKey → error.
   - `builtin` + unknown provider → error.
   - `external` without a parseable MCP JSON → error.
   - `off` (explicit/unset) → undefined.

Tests: the parse table + EVERY error branch + the typo-vs-off distinction. Commit: `feat(acp-adapter): web-search env config + fail-closed validation`.

---

## Phase 4 — buildWebSearchMcp + wiring (unit-tested)

Files: `src/websearch/index.ts`; edits to `src/driver/local-sdk.ts`, `src/session.ts`, `src/frontend/stdio.ts`, `src/frontend/server.ts`; `test/websearch-wiring.test.ts`.

1. `buildWebSearchMcp(cfg): Record<string, McpServerConfig> | undefined`:
   - `off`/unknown → undefined.
   - `builtin` → `{ websearch: createSdkMcpServer({ name:"websearch", tools:[ webSearchTool(makeProvider(cfg), { maxResults: cfg.maxResults, timeoutMs: cfg.timeoutMs }) ] }) }` (threads BOTH `maxResults` and `timeoutMs` — the timeout is consumed by the Phase-2 handler, not dead config).
   - `external` → `{ websearch: cfg.mcpSpec }` (verbatim passthrough).
2. `createLocalQueryFactory(sdk, mcpServers?)` — add the 2nd param; spread `...(mcpServers ? { mcpServers } : {})` into `sdk.query({ options })`. `undefined` = byte-identical to today.
3. `ServerHooks` gains `mcpServers?: Record<string, McpServerConfig>`. `createSessionManager` passes `createLocalQueryFactory(sdk, hooks?.mcpServers)` (session.ts:195).
4. **`frontend/stdio.ts` (review NEW-ISSUE-A — critical):** today `hooks`/`makeAgent` is built ONLY when telemetry is on (stdio.ts:49-54), inline — there is NO persistent `telemetryHooks` var. Widen: when telemetry **OR** web_search is enabled, construct a base hooks object `{ pipeline: telemetry?.pipeline, transport: "stdio", mcpServers }` (preserve `transport:"stdio"`, tolerate `telemetry` undefined) and pass it via `makeAgent`. Validate config (fail-closed) at startup before serving.
5. **`frontend/server.ts`:** call `buildWebSearchMcp(cfg)` ONCE at `buildServer` scope (like `registry`/`envForSession`, server.ts scope — NOT inside the per-connection `createLegacyAgent` closure, else N `createSdkMcpServer` instances) and close over it; add `mcpServers` into the per-connection hooks object it already builds (server.ts:43). Validate config at startup.

Tests: `buildWebSearchMcp` per mode (undefined/builtin-has-tool/external-verbatim); `createLocalQueryFactory` with a spy `sdk.query` → `options.mcpServers` present iff passed; a stdio-wiring unit asserting hooks carry mcpServers when web_search on + telemetry off (the NEW-ISSUE-A regression guard). Commit: `feat(acp-adapter): wire web_search mcpServers via ServerHooks (both modes)`.

---

## Phase 5 — real-claude gate + live docs

Files: `scenarios/websearch-smoke.ts` (new), `README.md`, reconcile `scenarios/enrichment-smoke.ts` + the reducer "dormant web_search" comment.

1. `scenarios/websearch-smoke.ts` — mirror `enrichment-smoke.ts`: `CLAUDE_ACP_WEB_SEARCH=builtin` (DDG) + isolated `CLAUDE_CONFIG_DIR`/cwd; one live turn asking for live info. **Split the assertion (review — don't conflate wiring with provider success):** (a) the REAL acceptance-1 = an `mcp__websearch__web_search` tool_call frame reached the ACP frames (proves the wiring, robust to a blocked IP); (b) best-effort = it carries non-empty markdown results (proves the provider — ALLOWED to be empty/isError when run from a datacenter IP where DDG is blocked, design §5). Without the split the gate is unfalsifiable from a cloud IP. NOT in CI (billed) — run once on real claude, capture the result in the commit message.
2. **README** — add the capability + the `CLAUDE_ACP_WEB_SEARCH*` config table + the DDG-vs-Tavily/Brave reliability note.
3. **Reconcile** the `scenarios/enrichment-smoke.ts` header + the reducer's "dormant web_search" comment to point at this feature (the dormant `web_search_result → resource_link` mapping stays for the future Anthropic-server-tool path; this feature delivers text via MCP).
4. Commit: `feat(acp-adapter): web_search real-claude gate + docs` (+ a separate docs commit if cleaner).

---

## Closeout (per spec-plan-exec-workflow) — DONE (2026-07-08)

- ✅ Full `bun test` green: **434 pass / 0 fail** (429 existing/new + 5 review-fold); typecheck + lint clean.
- ✅ Independent adversarial **code** review (ecc:typescript-reviewer) over the merged feature: APPROVE, no blocker/major; two advisories folded in `f007dc3`; re-review returned **AGREED — loop closed** (holistic merged-state pass included).
- ✅ Design doc Status → SHIPPED with the commit SHAs (see design §Status / §13 Implementation review); README + roadmap synced; enrichment-smoke + reducer dormant-web_search comments reconciled.
- ✅ 方案 1 external passthrough marked SHIPPED in design §11 (was "future optional" — now delivered); recorded follow-ups (caching, richer blocks, option B/C) left in §11.

As-built commits: `1681e10` dep · `cce5a99` providers · `76b1eee` tool+timeout · `3bda69c` config · `8eca734` wiring · `87ab43c` gate+docs · `f007dc3` review folds.

## Phase dependency / parallelism

Phases 1→2→3 are independent enough to parallelize (provider, tool, config are separate files), but 2 depends on 1's `SearchProvider` type and 4 depends on 1/2/3. Simplest: sequential 0→1→2→3→4→5. If parallelizing, do 1+3 together, then 2, then 4, then 5.

---

## Plan review record (2026-07-08)

Independent adversarial review (same ecc:architect reviewer, full context). Verified the SDK/reducer/permission facts the plan rests on (all confirmed correct: `createSdkMcpServer` output fits `McpServerConfig`; the reducer's generic `default:` branch renders `mcp__websearch__web_search` with no reducer edit; `canUseTool` handles it generically). Findings folded:

- **MAJOR — `CLAUDE_ACP_WEB_SEARCH_TIMEOUT_MS` was dead config** (parsed in Phase 3, wired nowhere; pairs badly with the flaky DDG default → unbounded hang). FIXED: Phase 2 threads `timeoutMs` → handler AbortController + finally + a timeout unit test; Phase 4 `buildWebSearchMcp` passes it.
- **MINOR-MAJOR — acceptance-1 conflated wiring with provider success** (unfalsifiable from a datacenter IP). FIXED: Phase 5 splits into (a) tool_call frame appears = wiring gate, (b) non-empty results = best-effort.
- **MINOR — Tavily/Brave fixtures**: FIXED — capture a REAL free-tier response (true oracle), or pin doc URL+date + label doc-derived; don't overclaim "captured".
- **MINOR — DDG fallback under-specified**: FIXED — named the `uddg` redirect-decode + selector gotchas, pointed at `duck-duck-scrape`'s parser as reference, acknowledged it's not "minimal". Added the `bun add` shared-lockfile pathspec-commit note.
- **MINOR — Phase 4 placement**: FIXED — stdio constructs a base hooks object (no `telemetryHooks` var exists); server.ts builds `buildWebSearchMcp` once at `buildServer` scope, not per-connection.
- **Cosmetic (noted, no action)**: the tool_call title renders as raw `mcp__websearch__web_search` (reducer uses `name`); a nicer title is a reducer-touching follow-up, out of scope.

Overall verdict after folds: READY to hand to a fresh implementation session.
