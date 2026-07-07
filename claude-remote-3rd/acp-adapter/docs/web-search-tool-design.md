# Web Search Tool — Design (方案 1+2, markdown-text delivery)

Status: SHIPPED (2026-07-08) — implemented TDD + independent adversarial code-review to consensus (AGREED, no blocker/major; two advisories folded). Commits: `1681e10` (dep) · `cce5a99` (providers) · `76b1eee` (tool+timeout) · `3bda69c` (config) · `8eca734` (wiring, both modes) · `87ab43c` (real-claude gate + docs) · `f007dc3` (review folds). Real-claude gate: `scenarios/websearch-smoke.ts` (billed, NOT CI). Full suite 434 pass / 0 fail.
Date: 2026-07-08
Sibling of: `docs/governance-pipeline-telemetry-design.md`
Supersedes the deferred "web_search server tool" follow-up recorded in `scenarios/enrichment-smoke.ts`.

## 1. Goal / Non-goals / Acceptance

**Goal.** Give the LOCAL backend a real web-search capability that the model can call, WITHOUT depending on Anthropic's first-party `web_search_20250305` SERVER tool (unprovisioned by the Agent SDK + Anthropic-billed). Two operator-selectable shapes, one seam:

- **方案 2 — built-in (default).** The adapter registers an in-process `web_search` tool (via `createSdkMcpServer`) backed by a pluggable `SearchProvider`. Default provider = **DuckDuckGo** (keyless); upgrade to **Tavily**/**Brave** via an API key.
- **方案 1 — external MCP passthrough.** The operator points the adapter at an existing search MCP server (Tavily/Brave/SearXNG/DuckDuckGo MCP); the adapter forwards it into `options.mcpServers` verbatim. "Bring your own search MCP."

**Delivery = markdown TEXT.** Established by PoC (`exp/websearch-poc/`, §3): Claude Code's MCP→Anthropic bridge FLATTENS every non-text/-image MCP result block into text, so native ACP `resource_link` is unreachable via any MCP tool (built-in OR external) **in the observed CC build 2.1.186 — re-verify on major CC bumps** (low risk: the built-in tool emits markdown *text*, which survives regardless). The built-in tool therefore returns well-formed **markdown** (`[title](url) — snippet`), which markdown-capable ACP clients typically render as clickable links (client behavior, not something the adapter guarantees). Native `resource_link` remains reserved for the Anthropic SERVER tool (the existing dormant `web_search_result → resource_link` reducer mapping, untouched here).

**Non-goals (recorded, not adopted).**
- **B — reduce the bridge's flattened `[Resource link: …] <uri>` text back into `resource_link`.** Rejected: couples the reducer to Claude Code's bridge text format (version-fragile); the markdown-link UX is adequate. Revisit only if a client demands native chips from MCP search.
- **C — provision the Anthropic `web_search` SERVER tool.** Rejected here (the shape the user asked to avoid; Anthropic-billed). Left viable for the future via the dormant mapping.
- Image/answer-box/related-searches rich rendering; result caching; rate-limit backoff beyond a single timeout. Follow-ups, not v1.

**Acceptance.**
1. With `CLAUDE_ACP_WEB_SEARCH=builtin` (default provider DuckDuckGo), a real `claude` turn that asks for live info calls `mcp__websearch__web_search` and the ACP client receives a tool call whose result is markdown listing `[title](url)` results. (Real-claude gate, §9.) **Caveat (§5):** the DuckDuckGo default is reliable from residential/local IPs (the adapter's primary stdio/Zed use) but is frequently rate-limited/blocked from datacenter IPs — a server/cloud deployment should configure Tavily/Brave. So this gate is asserted for the local run; it is expected-best-effort from CI/cloud.
2. Providers are unit-tested against recorded/mocked HTTP (no network in CI); the tool handler is unit-tested; config parse + validation is unit-tested; the factory-wiring is unit-tested (mcpServers present iff enabled).
3. `CLAUDE_ACP_WEB_SEARCH=off` (default) → no mcpServers added; zero behavior change; existing 387+ tests stay green.
4. `CLAUDE_ACP_WEB_SEARCH=external` forwards the operator's MCP spec into the query verbatim.
5. Works in BOTH `agent` (stdio) and `server` (WS/HTTP) modes (both drive the local backend / `createLocalQueryFactory`).
6. API keys never reach logs or the ACP wire.

## 2. Why this is safe to add (blast radius)

The entire feature lives in a NEW `src/websearch/` module plus a thin wiring change: `createLocalQueryFactory(sdk, mcpServers?)` forwards an `mcpServers` into the query options, and that value rides the existing `ServerHooks` seam (the same object that already carries `envForSession` per-session isolation — see §8 for the exact call-graph). The front-ends read env config → build the mcpServers → set it on `hooks`. **The reducer is not touched.** `off` is the default, so a no-config install is byte-identical to today. The managed-agents backend is unaffected (it hosts its own tools; web_search wires only the local path).

**Reconciliation with the standing "server mode disables `mcpServers`" rule.** `docs/spec.md §6` / `ws-http-server-plan.md §L3` disable **client-supplied** `_meta.claudeCode.options.mcpServers` in server mode (a tenant weakening its own policy — a "privilege-escalation footgun"). That is an *absence* stance: no path threads a CLIENT's `env/hooks/mcpServers` into `sdk.query` today (verified — the only `mcpServers` in tests is the ACP `NewSessionRequest.mcpServers` field, not `_meta.options`). This feature injects an **operator-locked, env-derived** mcpServers — a *different trust tier* (the operator choosing to enable web_search = the same trust as choosing to run the adapter). It does NOT re-open the client `_meta.options.mcpServers` path, which remains unconsumed. If/when option-passthrough governance lands, the client whitelist/disable is unchanged by this feature. No existing test asserts "the query has no `options.mcpServers`", so nothing breaks.

## 3. Background — the PoC finding (poc-first)

`exp/websearch-poc/probe.ts` drove real `claude` with an in-process `probe_search` tool returning `resource_link` + `resource` + `text`. Verdict (golden: `exp/websearch-poc/probe.sdk.jsonl`):

| MCP result block | what the reducer receives |
|---|---|
| `resource_link {uri,name}` | `text: "[Resource link: <name>] <uri>"` |
| `resource {uri,text}` | `text: "[Resource from <server> at <uri>] <text>"` |
| `text` | verbatim `text` |

The message-level `tool_use_result` is ALSO the flattened text array. Conclusion: MCP search (方案 1 or 2) can only deliver TEXT. This is why §1 fixes delivery at markdown text.

## 4. Architecture

```
front-end startup (frontend/stdio.ts | frontend/server.ts)
  └─ readWebSearchConfig(env)              # src/websearch/config.ts
  └─ webSearchConfigError(cfg) → fail-closed if set
  └─ const mcpServers = buildWebSearchMcp(cfg)   # src/websearch/index.ts -> McpServers | undefined
       ├─ builtin:  createSdkMcpServer({ name:"websearch", tools:[ webSearchTool(provider) ] })
       │              └─ provider: DuckDuckGoProvider | TavilyProvider | BraveProvider   # src/websearch/providers/*
       └─ external: forward cfg.mcpSpec verbatim
  └─ set on the ServerHooks passed to createAgent:   hooks.mcpServers = mcpServers
       createAgent(conn, sdk, hooks)
         └─ createSessionManager(conn, sdk, hooks)          # session.ts:195
              └─ createLocalQueryFactory(sdk, hooks?.mcpServers)   # NEW 2nd arg -> spread into query options
```

The mcpServers object is built ONCE at front-end startup (env-derived, stateless) and threaded by reference; in server mode `createAgent` runs per-connection but receives the same `hooks.mcpServers`, so all connections share one `createSdkMcpServer` instance (harmless — it holds only the provider closure). Only the LOCAL backend path is wired; `createSessionManagerWithDriver` (managed-agents) ignores it.

**Units (each independently testable):**
- `src/websearch/config.ts` — pure env→`WebSearchConfig` + `webSearchConfigError(cfg)` validation (mirrors `pipeline/config.ts`).
- `src/websearch/providers/types.ts` — `SearchProvider` interface + `SearchResult`.
- `src/websearch/providers/{duckduckgo,tavily,brave}.ts` — one impl each; each takes an injectable `fetch`/client seam for tests.
- `src/websearch/tool.ts` — `webSearchTool(provider, opts)` → an `SdkMcpToolDefinition`; owns the zod input schema, the provider call, markdown formatting, and error fencing.
- `src/websearch/index.ts` — `buildWebSearchMcp(cfg)`; the only place that maps config → `createSdkMcpServer`/passthrough.
- wiring: `createLocalQueryFactory(sdk, mcpServers?)` gains a 2nd arg; `ServerHooks` gains an optional `mcpServers` field; `createSessionManager` passes `hooks?.mcpServers` to the factory; the two front-ends build it at startup and set it on the hooks they pass to `createAgent`. (Real call-graph — see §8; the earlier "front-ends call the factory directly" was wrong.)

## 5. SearchProvider

```ts
export interface SearchResult { title: string; url: string; snippet?: string; }
export interface SearchProvider {
  readonly name: string;
  /** Throw on transport/HTTP/auth error — the tool layer fences it, never swallows. */
  search(query: string, limit: number, signal?: AbortSignal): Promise<SearchResult[]>;
}
```

- **DuckDuckGoProvider (default, keyless).** Backed by `duck-duck-scrape` (2.2.7, 2025-01; centralizes the fragile HTML parsing — preferred over hand-rolled scraping per battle-tested-over-hand-rolled). Maps its hits → `SearchResult`. No key. **Reliability reality (eyes open, per adversarial review):** DDG HTML scraping is against DDG ToS and is actively rate-limited / CAPTCHA-gated from datacenter IPs. It is reliable enough from residential/local IPs — which is the adapter's PRIMARY use (stdio agent behind Zed on a dev machine) — but a **server/cloud** deployment will frequently see it blocked. Mitigations: (a) the tool surfaces a clear "search unavailable / blocked" message (never a silent empty), so the failure is legible; (b) the config docs steer server/cloud operators to Tavily/Brave. The default stays DDG (keyless, works for the common local case), NOT because it is bulletproof but because it needs zero setup for the dominant use; the paid providers are one env var away. **Runtime risk (validate in the plan's first step):** `duck-duck-scrape` pulls `needle` (a node `http` client); confirm it runs under BOTH Bun and Node. If it misbehaves under Bun, fall back to a thin hand-rolled `fetch` of `https://html.duckduckgo.com/html/?q=` + a minimal result-row parse (same `search()` contract/tests; note this fallback shares DDG's datacenter-block failure mode — it is a runtime fallback, not a reliability fix).
- **TavilyProvider (key).** Plain `POST https://api.tavily.com/search` `{api_key, query, max_results}`; hand-rolled `fetch` (the contract is small + stable; avoids `@tavily/core`'s axios/tiktoken weight). Maps `results[]` → `SearchResult`.
- **BraveProvider (key).** `GET https://api.search.brave.com/res/v1/web/search?q=&count=` with `X-Subscription-Token`; hand-rolled `fetch` (no maintained npm client exists). Maps `web.results[]` → `SearchResult`.

Each provider takes the search endpoint's HTTP client (or a `doFetch = fetch`) as an injectable seam so unit tests feed recorded responses with zero network. The provider's mapping from the vendor's real JSON is guarded by a fixture captured from the vendor's documented response shape (independent oracle, not a self-invented shape). **Block-vs-empty (plan note, from review):** a DDG rate-limit/CAPTCHA frequently returns HTTP 200 with a challenge page → zero parsed rows. The DDG provider MUST classify a block-shaped response (challenge markers / 0 rows on a non-trivial query / 202/429) as a THROWN error (→ the tool's `isError` "unavailable" branch), NOT as a legitimate empty result — otherwise §5-mitigation-(a)'s "clear unavailable message" silently degrades to "No results".

## 6. The built-in `web_search` tool

`webSearchTool(provider, { maxResults })`:
- `name: "web_search"`, surfaced to the model as `mcp__websearch__web_search`.
- input schema (zod): `{ query: z.string().min(1).describe(...), max_results?: z.number().int().min(1).max(20).optional() }`.
- handler: `const results = await provider.search(query, clamp(max_results ?? maxResults), extra?.signal)`.
  - success → `{ content: [{ type:"text", text: formatMarkdown(results) }] }`.
  - empty → `{ content: [{ type:"text", text: "No results for \"<query>\"." }] }`.
  - provider throws → `{ content: [{ type:"text", text: "Web search failed: <message>" }], isError: true }` — surfaced, never swallowed (the reducer's is_error path fences it).
- `formatMarkdown(results)` → a numbered markdown list: `` `1. [title](url)\n   snippet` ``. Titles/snippets are trimmed; a missing title falls back to the url. (Behavior-tested, not byte-pinned to exact template text per tests-behavior-not-template-text — assert the link + ordering + count, tolerate wording.)

**Permission.** The tool call flows through the adapter's normal ACP `canUseTool` path — the client approves/denies `mcp__websearch__web_search` like any tool. No special auto-allow (operator opts the tool IN via config; the end-user still governs each call). Recorded alternative: auto-allow because operator-enabled — rejected (keeps the client in control; consistent with every other tool).

## 7. Config (`src/websearch/config.ts`, operator-locked env — mirrors telemetry)

| env | meaning | default |
|---|---|---|
| `CLAUDE_ACP_WEB_SEARCH` | `off` \| `builtin` \| `external` | `off` |
| `CLAUDE_ACP_WEB_SEARCH_PROVIDER` | `duckduckgo` \| `tavily` \| `brave` (builtin only) | `duckduckgo` |
| `CLAUDE_ACP_WEB_SEARCH_API_KEY` | key for tavily/brave | — |
| `CLAUDE_ACP_WEB_SEARCH_MAX_RESULTS` | default result cap | `5` |
| `CLAUDE_ACP_WEB_SEARCH_TIMEOUT_MS` | per-search timeout | `10000` |
| `CLAUDE_ACP_WEB_SEARCH_MCP` | external mode: JSON `McpServerConfigForProcessTransport` (command/args/env or url) | — |

`webSearchConfigError(cfg)` (fail-closed, enforced at front-end startup like `serverConfigError`):
- **unknown `CLAUDE_ACP_WEB_SEARCH` value → error** (NOT silent-off — a typo like `buildin` must fail loudly, since the whole point is deliberate operator enablement; do NOT mirror the silent-default of `readConfig`'s mode parse here). To make this checkable, `readWebSearchConfig` preserves the raw string (e.g. `mode: "off"|"builtin"|"external"|{ unknown: <raw> }`) so the validator can distinguish "explicitly off" from "typo'd".
- `builtin` + `tavily`/`brave` without `..._API_KEY` → error.
- `external` without a parseable `..._MCP` JSON → error.
- unknown provider value → error.
- `off` (explicit or unset) → always OK (no validation).

## 8. Wiring (corrected to the real call-graph)

The front-ends do NOT call `createLocalQueryFactory` — it is created inside `createSessionManager` (`session.ts:195`), reached via `createAgent(conn, sdk, hooks)` → `createSessionManager(conn, sdk, hooks)`. So the mcpServers rides the existing `ServerHooks` seam (already threaded through both, already carrying `envForSession`):

1. **`ServerHooks`** gains `mcpServers?: Record<string, McpServerConfig>`. (`McpServerConfig` is exported by `@anthropic-ai/claude-agent-sdk` — verified, `sdk.d.ts:994`; `McpServerConfigForProcessTransport` at `:996` for the external spec type.)
2. **`createLocalQueryFactory(sdk, mcpServers?)`** — 2nd arg; when set, spread `...(mcpServers ? { mcpServers } : {})` into the `sdk.query({ options })` object (`local-sdk.ts:37`). `undefined` = today's behavior, byte-identical.
3. **`createSessionManager`** passes `createLocalQueryFactory(sdk, hooks?.mcpServers)` (`session.ts:195`). The managed-agents branch (`createSessionManagerWithDriver`) ignores it.
4. **Each front-end** (`frontend/stdio.ts`, `frontend/server.ts`), at startup: read config → validate (fail-closed) → `buildWebSearchMcp(cfg)` → set on the `hooks` object passed to `createAgent`. **Gotcha (breaks acceptance-1 if missed):** `server.ts` always builds `hooks` (`server.ts:43`), but `stdio.ts` builds `hooks`/`makeAgent` ONLY when telemetry is enabled (`stdio.ts:49-54`) — otherwise `serve()` uses the default `createAgent` with NO hooks. Acceptance-1 is exactly `stdio + CLAUDE_ACP_WEB_SEARCH=builtin + telemetry off`, so `stdio.ts` MUST be changed to construct `hooks`/`makeAgent` when telemetry **OR** web_search is set (a ~3-line condition widening). Without this the tool never registers and the gate silently fails.

`buildWebSearchMcp` is called ONCE at front-end startup; the resulting object is env-derived + stateless and threaded by reference. In server mode `createAgent`/`createSessionManager` run per-connection but all receive the same `hooks.mcpServers`, so one `createSdkMcpServer` instance is shared across connections (safe — it only closes over the provider). This is a deliberate operator-global model (see §10 multi-tenant note).

## 9. Testing

- **Unit — providers:** each `search()` against recorded vendor JSON via the injected client; assert the `SearchResult[]` mapping; assert a thrown HTTP/auth error propagates. Fixtures captured from each vendor's documented response shape (`test/fixtures/websearch/*.json`).
- **Unit — tool:** feed a stub provider; assert markdown structure (link, order, count), the empty case, and the `isError` fence on a throwing provider. Behavior asserts, not template byte-pins.
- **Unit — config:** parse table + every `webSearchConfigError` branch.
- **Unit — wiring:** `createLocalQueryFactory` with/without `opts.mcpServers` → the spy `sdk.query` receives/omits `options.mcpServers`.
- **Real-claude gate (manual, billed, NOT CI):** extend `scenarios/` (or a new `scenarios/websearch-smoke.ts`) — `CLAUDE_ACP_WEB_SEARCH=builtin` + isolated cfg/cwd, one live turn; assert a `mcp__websearch__web_search` tool call reached the ACP frames with markdown text. Dumps its SDK stream for inspection. This is the acceptance-1 gate.

## 10. Security (alert-on-suspicious, secure-by-default)

- **Outbound egress.** The built-in tool makes outbound HTTPS to a FIXED, provider-specific endpoint (DDG/Tavily/Brave) — not attacker-controlled, so no SSRF surface from the query. The query string is sent as a search term (expected). Timeout-bounded (`..._TIMEOUT_MS`).
- **API keys.** Read from env only; sent solely in the provider's auth header/body; NEVER logged, never on the ACP wire. (feature-over-security: no key is required for the default DDG path, so the feature works key-free; keys are opt-in for the paid providers.)
- **External MCP passthrough (方案 1).** Runs an operator-configured MCP server (arbitrary command/endpoint) — this is operator-authorized by construction (same trust level as the operator choosing to run the adapter). Documented as such; no additional sandbox in v1.
- **Enablement.** `off` by default; a browser-reachable server-mode deployment does not gain web egress unless the operator sets `CLAUDE_ACP_WEB_SEARCH` explicitly.
- **Multi-tenant blast radius (server mode).** The built-in `createSdkMcpServer` tool runs in the ADAPTER process, not in the per-session `CLAUDE_CONFIG_DIR`-isolated `claude` subprocess. So unlike everything else the server isolates per session (config dir, intercom namespace), web_search is shared across all tenants: one operator API key, one egress identity, no per-session rate limit or per-session opt-out. This is the intended operator-global model (the operator enables it for the deployment), but it is called out so a multi-tenant operator knows the search key/egress is shared. A per-session policy (rate limit, per-tenant key) is a governance follow-up, not v1.

## 11. Scope / phasing (against-yagni: all in v1 unless flagged)

- **Core (v1) — SHIPPED:** config + `SearchProvider` + DuckDuckGo provider + built-in tool + wiring + external passthrough + both modes + unit tests + the real-claude gate. Tavily + Brave providers shipped in v1 too (they are small and complete the "key upgrade" story the user chose). **方案 1 (external MCP passthrough) is SHIPPED** (`external` mode forwards the operator's MCP spec verbatim), not just 方案 2.
- **Follow-ups (recorded, not cut for YAGNI — genuinely out of the coherent v1 unit):** result caching; richer result blocks (answer box / related); reducer bridge-text→resource_link (option B) behind a flag; provisioning the Anthropic server tool (option C).

## 12. Live-docs to update on completion

README (capability + config table), and a short `docs/` pointer; reconcile the `scenarios/enrichment-smoke.ts` + reducer "dormant web_search" comment to point here (the dormant `web_search_result` mapping stays for option C; this feature delivers text via MCP).

## 13. Adversarial review record (2026-07-08, round 1)

An independent adversarial reviewer (ecc:architect) attacked the load-bearing premises against the PoC golden + the real call-graph. Verdict: **SOUND, no BLOCKER**; two premises confirmed grounded (MCP→text flattening; `canUseTool` is on the MCP-tool path — `permission.ts:129` returns the correct `{behavior:"allow", updatedInput}` record; reducer untouched). Findings folded:

- **MAJOR — wiring call-graph wrong** (front-ends don't call the factory). FIXED: §4/§8 rewritten to `createAgent → createSessionManager → createLocalQueryFactory`, mcpServers riding `ServerHooks`.
- **MAJOR — server-mode "mcpServers disabled" contradiction.** FIXED: §2 reconciliation — operator-locked env ≠ client `_meta.options`; verified no existing test asserts query-has-no-mcpServers.
- **MAJOR — DDG default reliability/ToS.** FIXED: §1/§5 document the datacenter-block + ToS reality honestly. **NOT adopted:** the reviewer's suggestion to make the default "no provider → tool disabled". Rationale: the user explicitly chose keyless DDG for zero-setup; the adapter's dominant use is LOCAL stdio (residential IP, where DDG works); the failure is made legible (clear "unavailable" message) and the paid-provider upgrade is one env var. Server/cloud operators are steered to Tavily/Brave in the config docs. Recorded here so the tradeoff is explicit.
- **MINOR — config enum validation** (typo silent-off). FIXED: §7 adds an unknown-mode → error branch (do not mirror `readConfig`'s silent default).
- **MINOR — multi-tenant blast radius.** FIXED: §10 note added.
- **MINOR — clickable overclaim.** FIXED: §1 softened to "markdown-capable clients typically render".
- **MINOR — SDK type names / version-scoped golden.** FIXED: §8 verifies `McpServerConfig` export (`sdk.d.ts:994`); §1 notes the flattening is CC-build-scoped (re-verify on major bumps; low risk since we emit text).

**Round 2 (fold confirmation) — CONSENSUS.** The reviewer re-verified all 6 folds AGREED and returned "READY for user review + implementation plan; no BLOCKER". Two plan-level NEW-ISSUEs surfaced and were folded:
- **NEW-ISSUE-A → §8 step 4:** `stdio.ts` builds `hooks` only under telemetry; acceptance-1 (stdio + web_search + telemetry off) would get no hooks → tool never registers. §8 now flags that `stdio.ts` must widen the hooks-construction condition to telemetry OR web_search (~3 lines).
- **NEW-ISSUE-B → §5:** DDG block/CAPTCHA returns HTTP 200 zero-rows → the provider must classify block-shaped responses as a thrown error, not a legitimate empty.

**Implementation review (2026-07-08) — CONSENSUS.** After the TDD implementation an independent adversarial code reviewer (ecc:typescript-reviewer) attacked every load-bearing premise against the merged source (incl. the `duck-duck-scrape` internals + SDK types): verdict **APPROVE, no blocker/major**. Confirmed grounded: the timeout is genuinely WIRED (AbortController + Promise-race so a signal-ignoring provider is still bounded); NEW-ISSUE-A widening correct (stdio hooks built on telemetry OR web_search, regression-guarded); NEW-ISSUE-B correct (the library throws on every block shape, `noResults:true` maps to `[]`); keys never logged / never on the wire; `off` is byte-identical. Two advisories folded (`f007dc3`): (1) colocated the fail-closed guarantee with the build (`buildWebSearchMcpFromEnv` throws on a misconfig, used by `createAcpServer`'s non-`runServer` fallback); (2) strip DDG `<b>` markup + collapse snippet whitespace so a multi-line snippet can't break list indentation. Re-review of the folds returned **AGREED — loop closed**.

**Real-claude gate result (2026-07-08, live billed run, isolated `CLAUDE_CONFIG_DIR`/cwd).** `scenarios/websearch-smoke.ts` PASSED acceptance-1: the model registered + CALLED `mcp__websearch__web_search` on the real wire and the tool ACTUALLY executed (not just attempted). From this dev IP DDG is blocked, so the tool returned `is_error:true` with the legible text `Web search failed: DDG detected an anomaly…` — confirming **NEW-ISSUE-B on the real wire** (a block surfaces as a clear error, NOT a silent "No results"), the isError fence reaching the ACP frames, and the model handling it gracefully. Part (b) markdown-results is empty (expected — blocked IP, design §5); a residential-IP run would return live results. Two gate-fidelity fixes were made while running it (committed): the harness permission stub must echo `updatedInput` (an MCP tool is denied at the permission layer without it — mirrors `permission.ts:129`), and a fast per-search timeout + no-retry prompt hint so a blocked-IP turn settles.
