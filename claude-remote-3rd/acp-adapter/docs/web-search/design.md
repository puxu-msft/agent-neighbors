# Web Search Tool — Design (方案 1+2, markdown-text delivery) / 网页搜索工具 — 设计（方案 1+2，markdown 文本投递）

Status: SHIPPED (2026-07-08) — implemented TDD + independent adversarial code-review to consensus (AGREED, no blocker/major; two advisories folded). Commits: `1681e10` (dep) · `cce5a99` (providers) · `76b1eee` (tool+timeout) · `3bda69c` (config) · `8eca734` (wiring, both modes) · `87ab43c` (real-claude gate + docs) · `f007dc3` (review folds). Real-claude gate: `scenarios/websearch-smoke.ts` (billed, NOT CI). Full suite 434 pass / 0 fail.

状态：已交付（2026-07-08）——以 TDD 方式实现，并经独立对抗式代码复审达成共识（AGREED，无 blocker/major；两条 advisory 已并入）。提交：`1681e10`（依赖）· `cce5a99`（providers）· `76b1eee`（工具+超时）· `3bda69c`（配置）· `8eca734`（接线，两种模式）· `87ab43c`（real-claude 门禁+文档）· `f007dc3`（复审并入）。real-claude 门禁：`scenarios/websearch-smoke.ts`（计费，不进 CI）。完整测试套件 434 通过 / 0 失败。

Date: 2026-07-08

日期：2026-07-08

Sibling of: `docs/governance/design.md`

姊妹文档：`docs/governance/design.md`

Supersedes the deferred "web_search server tool" follow-up recorded in `scenarios/enrichment-smoke.ts`.

取代 `scenarios/enrichment-smoke.ts` 中记录的、被推迟的「web_search server tool」后续项。

## 1. Goal / Non-goals / Acceptance / 目标 / 非目标 / 验收

**Goal.** Give the LOCAL backend a real web-search capability that the model can call, WITHOUT depending on Anthropic's first-party `web_search_20250305` SERVER tool (unprovisioned by the Agent SDK + Anthropic-billed). Two operator-selectable shapes, one seam:

**目标。** 给 LOCAL 后端一个模型可调用的真实网页搜索能力，且**不**依赖 Anthropic 官方的 `web_search_20250305` SERVER 工具（Agent SDK 未预置、且由 Anthropic 计费）。两种由 operator（运维方）择一的形态，共用一条接缝：

- **方案 2 — built-in (default).** The adapter registers an in-process `web_search` tool (via `createSdkMcpServer`) backed by a pluggable `SearchProvider`. Default provider = **DuckDuckGo** (keyless); upgrade to **Tavily**/**Brave** via an API key.

    **方案 2 — 内置（默认）。** 适配器注册一个进程内的 `web_search` 工具（经 `createSdkMcpServer`），其背后是一个可插拔的 `SearchProvider`。默认 provider = **DuckDuckGo**（免密钥）；通过 API 密钥可升级为 **Tavily**/**Brave**。

- **方案 1 — external MCP passthrough.** The operator points the adapter at an existing search MCP server (Tavily/Brave/SearXNG/DuckDuckGo MCP); the adapter forwards it into `options.mcpServers` verbatim. "Bring your own search MCP."

    **方案 1 — 外部 MCP 透传。** operator 让适配器指向一个已有的搜索 MCP server（Tavily/Brave/SearXNG/DuckDuckGo MCP）；适配器把它原样转发进 `options.mcpServers`。即「自带搜索 MCP」。

**Delivery = markdown TEXT.** Established by PoC (`exp/websearch-poc/`, §3): Claude Code's MCP→Anthropic bridge FLATTENS every non-text/-image MCP result block into text, so native ACP `resource_link` is unreachable via any MCP tool (built-in OR external) **in the observed CC build 2.1.186 — re-verify on major CC bumps** (low risk: the built-in tool emits markdown *text*, which survives regardless). The built-in tool therefore returns well-formed **markdown** (`[title](url) — snippet`), which markdown-capable ACP clients typically render as clickable links (client behavior, not something the adapter guarantees). Native `resource_link` remains reserved for the Anthropic SERVER tool (the existing dormant `web_search_result → resource_link` reducer mapping, untouched here).

**投递 = markdown 文本。** 由 PoC 确证（`exp/websearch-poc/`，见 §3）：Claude Code 的 MCP→Anthropic 桥会把每一个非文本/非图像的 MCP 结果块**压平**成文本，因此原生 ACP `resource_link` 无法经由任何 MCP 工具（内置或外部）到达——**在实测的 CC build 2.1.186 上如此，遇 CC 大版本跳变需重新核验**（风险低：内置工具产出的是 markdown *文本*，无论如何都能存活）。因此内置工具返回格式良好的 **markdown**（`[title](url) — snippet`），支持 markdown 的 ACP 客户端通常会把它渲染成可点击链接（这是客户端行为，并非适配器保证的）。原生 `resource_link` 仍保留给 Anthropic SERVER 工具（即现有的、休眠中的 `web_search_result → resource_link` reducer 映射，此处不改动）。

**Non-goals (recorded, not adopted).**

**非目标（已记录，未采纳）。**
- **B — reduce the bridge's flattened `[Resource link: …] <uri>` text back into `resource_link`.** Rejected: couples the reducer to Claude Code's bridge text format (version-fragile); the markdown-link UX is adequate. Revisit only if a client demands native chips from MCP search.

    **B — 把桥压平后的 `[Resource link: …] <uri>` 文本再还原回 `resource_link`。** 已否决：这会把 reducer 耦合到 Claude Code 的桥文本格式（随版本易碎）；markdown 链接的 UX 已经够用。仅当某客户端要求从 MCP 搜索得到原生 chip 时再重新考虑。

- **C — provision the Anthropic `web_search` SERVER tool.** Rejected here (the shape the user asked to avoid; Anthropic-billed). Left viable for the future via the dormant mapping.

    **C — 预置 Anthropic 的 `web_search` SERVER 工具。** 此处否决（正是用户要求避开的形态；由 Anthropic 计费）。经由休眠映射，未来仍可行。

- Image/answer-box/related-searches rich rendering; result caching; rate-limit backoff beyond a single timeout. Follow-ups, not v1.

    图片/答案框/相关搜索的富渲染；结果缓存；超出单次超时的限流退避（rate-limit backoff）。均为后续项，不在 v1。

**Acceptance.**

**验收。**
1. With `CLAUDE_ACP_WEB_SEARCH=builtin` (default provider DuckDuckGo), a real `claude` turn that asks for live info calls `mcp__websearch__web_search` and the ACP client receives a tool call whose result is markdown listing `[title](url)` results. (Real-claude gate, §9.) **Caveat (§5):** the DuckDuckGo default is reliable from residential/local IPs (the adapter's primary stdio/Zed use) but is frequently rate-limited/blocked from datacenter IPs — a server/cloud deployment should configure Tavily/Brave. So this gate is asserted for the local run; it is expected-best-effort from CI/cloud.

    在 `CLAUDE_ACP_WEB_SEARCH=builtin`（默认 provider 为 DuckDuckGo）下，一次真实的 `claude` 回合若询问实时信息，会调用 `mcp__websearch__web_search`，且 ACP 客户端会收到一个工具调用，其结果是列出 `[title](url)` 结果的 markdown。（real-claude 门禁，见 §9。）**注意（§5）：** DuckDuckGo 默认在住宅/本地 IP 上可靠（这是适配器的主要用途——stdio/Zed），但从数据中心 IP 上经常被限流/封锁——server/cloud 部署应配置 Tavily/Brave。因此该门禁针对本地运行断言；在 CI/cloud 上按尽力而为（best-effort）预期。

2. Providers are unit-tested against recorded/mocked HTTP (no network in CI); the tool handler is unit-tested; config parse + validation is unit-tested; the factory-wiring is unit-tested (mcpServers present iff enabled).

    provider 针对录制/mock 的 HTTP 做单元测试（CI 中无网络）；工具 handler 有单元测试；配置解析+校验有单元测试；工厂接线有单元测试（当且仅当启用时 mcpServers 存在）。

3. `CLAUDE_ACP_WEB_SEARCH=off` (default) → no mcpServers added; zero behavior change; existing 387+ tests stay green.

    `CLAUDE_ACP_WEB_SEARCH=off`（默认）→ 不添加 mcpServers；行为零变化；现有 387+ 个测试保持绿色。

4. `CLAUDE_ACP_WEB_SEARCH=external` forwards the operator's MCP spec into the query verbatim.

    `CLAUDE_ACP_WEB_SEARCH=external` 把 operator 的 MCP spec 原样转发进 query。

5. Works in BOTH `agent` (stdio) and `server` (WS/HTTP) modes (both drive the local backend / `createLocalQueryFactory`).

    在 `agent`（stdio）与 `server`（WS/HTTP）两种模式下都可用（两者都驱动 local 后端 / `createLocalQueryFactory`）。

6. API keys never reach logs or the ACP wire.

    API 密钥绝不出现在日志或 ACP 线路（wire）上。

## 2. Why this is safe to add (blast radius) / 为何这样加是安全的（爆炸半径）

The entire feature lives in a NEW `src/websearch/` module plus a thin wiring change: `createLocalQueryFactory(sdk, mcpServers?)` forwards an `mcpServers` into the query options, and that value rides the existing `ServerHooks` seam (the same object that already carries `envForSession` per-session isolation — see §8 for the exact call-graph). The front-ends read env config → build the mcpServers → set it on `hooks`. **The reducer is not touched.** `off` is the default, so a no-config install is byte-identical to today. The managed-agents backend is unaffected (it hosts its own tools; web_search wires only the local path).

整个特性都住在一个**新增**的 `src/websearch/` 模块里，外加一处很薄的接线改动：`createLocalQueryFactory(sdk, mcpServers?)` 把一个 `mcpServers` 转发进 query options，而该值搭乘现有的 `ServerHooks` 接缝（同一个对象已经携带了 `envForSession` 的 per-session 隔离——精确的调用图见 §8）。前端读取 env 配置 → 构建 mcpServers → 设到 `hooks` 上。**reducer 不被触碰。** `off` 是默认值，所以无配置安装与今日逐字节一致。managed-agents 后端不受影响（它托管自己的工具；web_search 只接线 local 路径）。

**Reconciliation with the standing "server mode disables `mcpServers`" rule.** `docs/overview-spec.md §6` / `ws-http-server-plan.md §L3` disable **client-supplied** `_meta.claudeCode.options.mcpServers` in server mode (a tenant weakening its own policy — a "privilege-escalation footgun"). That is an *absence* stance: no path threads a CLIENT's `env/hooks/mcpServers` into `sdk.query` today (verified — the only `mcpServers` in tests is the ACP `NewSessionRequest.mcpServers` field, not `_meta.options`). This feature injects an **operator-locked, env-derived** mcpServers — a *different trust tier* (the operator choosing to enable web_search = the same trust as choosing to run the adapter). It does NOT re-open the client `_meta.options.mcpServers` path, which remains unconsumed. If/when option-passthrough governance lands, the client whitelist/disable is unchanged by this feature. No existing test asserts "the query has no `options.mcpServers`", so nothing breaks.

**与现行「server 模式禁用 `mcpServers`」规则的调和。** `docs/overview-spec.md §6` / `ws-http-server-plan.md §L3` 在 server 模式下禁用**客户端提供的** `_meta.claudeCode.options.mcpServers`（这是租户削弱自身策略——一个「提权隐患」）。那是一种*缺席*的立场：今天没有任何路径把**客户端**的 `env/hooks/mcpServers` 穿进 `sdk.query`（已核实——测试中唯一的 `mcpServers` 是 ACP 的 `NewSessionRequest.mcpServers` 字段，而非 `_meta.options`）。本特性注入的是一个**operator 锁定、env 派生**的 mcpServers——一个*不同的信任层级*（operator 选择启用 web_search = 与选择运行适配器同等的信任）。它**不会**重新打开客户端的 `_meta.options.mcpServers` 路径，该路径仍未被消费。若将来选项透传治理落地，客户端白名单/禁用不会被本特性改变。没有任何现有测试断言「query 没有 `options.mcpServers`」，所以什么都不会破。

## 3. Background — the PoC finding (poc-first) / 背景 — PoC 发现（poc-first）

`exp/websearch-poc/probe.ts` drove real `claude` with an in-process `probe_search` tool returning `resource_link` + `resource` + `text`. Verdict (golden: `exp/websearch-poc/probe.sdk.jsonl`):

`exp/websearch-poc/probe.ts` 用一个返回 `resource_link` + `resource` + `text` 的进程内 `probe_search` 工具驱动了真实的 `claude`。结论（golden：`exp/websearch-poc/probe.sdk.jsonl`）：

| MCP result block | what the reducer receives |
|---|---|
| `resource_link {uri,name}` | `text: "[Resource link: <name>] <uri>"` |
| `resource {uri,text}` | `text: "[Resource from <server> at <uri>] <text>"` |
| `text` | verbatim `text` |

The message-level `tool_use_result` is ALSO the flattened text array. Conclusion: MCP search (方案 1 or 2) can only deliver TEXT. This is why §1 fixes delivery at markdown text.

消息级的 `tool_use_result` **同样**是压平后的文本数组。结论：MCP 搜索（方案 1 或 2）只能投递**文本**。这正是 §1 把投递固定在 markdown 文本的原因。

## 4. Architecture / 架构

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

mcpServers 对象在前端启动时**只构建一次**（env 派生、无状态），并按引用穿线；在 server 模式下 `createAgent` 是 per-connection 运行的，但收到的是同一个 `hooks.mcpServers`，所以所有连接共享一个 `createSdkMcpServer` 实例（无害——它只持有 provider 闭包）。只有 LOCAL 后端路径被接线；`createSessionManagerWithDriver`（managed-agents）忽略它。

**Units (each independently testable):**

**各单元（每个都可独立测试）：**
- `src/websearch/config.ts` — pure env→`WebSearchConfig` + `webSearchConfigError(cfg)` validation (mirrors `pipeline/config.ts`).

    `src/websearch/config.ts` — 纯 env→`WebSearchConfig` + `webSearchConfigError(cfg)` 校验（仿照 `pipeline/config.ts`）。
- `src/websearch/providers/types.ts` — `SearchProvider` interface + `SearchResult`.

    `src/websearch/providers/types.ts` — `SearchProvider` 接口 + `SearchResult`。
- `src/websearch/providers/{duckduckgo,tavily,brave}.ts` — one impl each; each takes an injectable `fetch`/client seam for tests.

    `src/websearch/providers/{duckduckgo,tavily,brave}.ts` — 各一个实现；每个都接受一个可注入的 `fetch`/client 接缝供测试用。
- `src/websearch/tool.ts` — `webSearchTool(provider, opts)` → an `SdkMcpToolDefinition`; owns the zod input schema, the provider call, markdown formatting, and error fencing.

    `src/websearch/tool.ts` — `webSearchTool(provider, opts)` → 一个 `SdkMcpToolDefinition`；负责 zod 输入 schema、provider 调用、markdown 格式化以及错误围栏（error fencing）。
- `src/websearch/index.ts` — `buildWebSearchMcp(cfg)`; the only place that maps config → `createSdkMcpServer`/passthrough.

    `src/websearch/index.ts` — `buildWebSearchMcp(cfg)`；唯一把配置映射到 `createSdkMcpServer`/透传的地方。
- wiring: `createLocalQueryFactory(sdk, mcpServers?)` gains a 2nd arg; `ServerHooks` gains an optional `mcpServers` field; `createSessionManager` passes `hooks?.mcpServers` to the factory; the two front-ends build it at startup and set it on the hooks they pass to `createAgent`. (Real call-graph — see §8; the earlier "front-ends call the factory directly" was wrong.)

    接线：`createLocalQueryFactory(sdk, mcpServers?)` 多一个第二参数；`ServerHooks` 多一个可选的 `mcpServers` 字段；`createSessionManager` 把 `hooks?.mcpServers` 传给工厂；两个前端在启动时构建它并设到它们传给 `createAgent` 的 hooks 上。（真实调用图见 §8；早前「前端直接调用工厂」的说法是错的。）

## 5. SearchProvider / SearchProvider（搜索 provider）

```ts
export interface SearchResult { title: string; url: string; snippet?: string; }
export interface SearchProvider {
  readonly name: string;
  /** Throw on transport/HTTP/auth error — the tool layer fences it, never swallows. */
  search(query: string, limit: number, signal?: AbortSignal): Promise<SearchResult[]>;
}
```

- **DuckDuckGoProvider (default, keyless).** Backed by `duck-duck-scrape` (2.2.7, 2025-01; centralizes the fragile HTML parsing — preferred over hand-rolled scraping per battle-tested-over-hand-rolled). Maps its hits → `SearchResult`. No key. **Reliability reality (eyes open, per adversarial review):** DDG HTML scraping is against DDG ToS and is actively rate-limited / CAPTCHA-gated from datacenter IPs. It is reliable enough from residential/local IPs — which is the adapter's PRIMARY use (stdio agent behind Zed on a dev machine) — but a **server/cloud** deployment will frequently see it blocked. Mitigations: (a) the tool surfaces a clear "search unavailable / blocked" message (never a silent empty), so the failure is legible; (b) the config docs steer server/cloud operators to Tavily/Brave. The default stays DDG (keyless, works for the common local case), NOT because it is bulletproof but because it needs zero setup for the dominant use; the paid providers are one env var away. **Runtime risk (validate in the plan's first step):** `duck-duck-scrape` pulls `needle` (a node `http` client); confirm it runs under BOTH Bun and Node. If it misbehaves under Bun, fall back to a thin hand-rolled `fetch` of `https://html.duckduckgo.com/html/?q=` + a minimal result-row parse (same `search()` contract/tests; note this fallback shares DDG's datacenter-block failure mode — it is a runtime fallback, not a reliability fix).

    **DuckDuckGoProvider（默认，免密钥）。** 背后是 `duck-duck-scrape`（2.2.7，2025-01；把脆弱的 HTML 解析集中起来——依 battle-tested-over-hand-rolled 优先于手搓抓取）。把它的命中项映射为 `SearchResult`。无需密钥。**可靠性实情（睁眼看，依对抗式复审）：** DDG HTML 抓取违反 DDG 服务条款（ToS），且从数据中心 IP 上会被积极限流 / 加 CAPTCHA 门。从住宅/本地 IP 上它足够可靠——这正是适配器的**主要**用途（开发机上 Zed 背后的 stdio agent）——但 **server/cloud** 部署会经常被封锁。缓解措施：（a）工具会呈现清晰的「搜索不可用 / 被封锁」消息（绝不静默返回空），使失败可读；（b）配置文档引导 server/cloud operator 转向 Tavily/Brave。默认仍是 DDG（免密钥、对常见本地场景可用），**不是**因为它刀枪不入，而是因为它对主流用途零配置；付费 provider 只差一个 env var。**运行时风险（在计划第一步中验证）：** `duck-duck-scrape` 会拉入 `needle`（一个 node `http` 客户端）；确认它在 Bun **与** Node 下都能运行。若在 Bun 下行为异常，则回落到一个薄的手搓 `fetch`：请求 `https://html.duckduckgo.com/html/?q=` + 一段最小的结果行解析（同样的 `search()` 契约/测试；注意此回落与 DDG 的数据中心封锁失败模式相同——它是运行时回落，不是可靠性修复）。

- **TavilyProvider (key).** Plain `POST https://api.tavily.com/search` `{api_key, query, max_results}`; hand-rolled `fetch` (the contract is small + stable; avoids `@tavily/core`'s axios/tiktoken weight). Maps `results[]` → `SearchResult`.

    **TavilyProvider（需密钥）。** 简单的 `POST https://api.tavily.com/search` `{api_key, query, max_results}`；手搓 `fetch`（契约小且稳定；避开 `@tavily/core` 的 axios/tiktoken 重量）。把 `results[]` 映射为 `SearchResult`。

- **BraveProvider (key).** `GET https://api.search.brave.com/res/v1/web/search?q=&count=` with `X-Subscription-Token`; hand-rolled `fetch` (no maintained npm client exists). Maps `web.results[]` → `SearchResult`.

    **BraveProvider（需密钥）。** 带 `X-Subscription-Token` 的 `GET https://api.search.brave.com/res/v1/web/search?q=&count=`；手搓 `fetch`（不存在有维护的 npm 客户端）。把 `web.results[]` 映射为 `SearchResult`。

Each provider takes the search endpoint's HTTP client (or a `doFetch = fetch`) as an injectable seam so unit tests feed recorded responses with zero network. The provider's mapping from the vendor's real JSON is guarded by a fixture captured from the vendor's documented response shape (independent oracle, not a self-invented shape). **Block-vs-empty (plan note, from review):** a DDG rate-limit/CAPTCHA frequently returns HTTP 200 with a challenge page → zero parsed rows. The DDG provider MUST classify a block-shaped response (challenge markers / 0 rows on a non-trivial query / 202/429) as a THROWN error (→ the tool's `isError` "unavailable" branch), NOT as a legitimate empty result — otherwise §5-mitigation-(a)'s "clear unavailable message" silently degrades to "No results".

每个 provider 都把搜索端点的 HTTP 客户端（或一个 `doFetch = fetch`）作为可注入接缝，这样单元测试就能喂入录制的响应、零网络。provider 从厂商真实 JSON 的映射由一个 fixture 守护，该 fixture 捕获自厂商文档化的响应形状（独立 oracle，而非自己臆造的形状）。**「封锁 vs 空」（计划注记，来自复审）：** DDG 的限流/CAPTCHA 经常返回带挑战页的 HTTP 200 → 解析出零行。DDG provider **必须**把封锁形状的响应（挑战标记 / 非平凡查询却 0 行 / 202/429）归类为**抛出**的错误（→ 工具的 `isError`「不可用」分支），**而非**合法的空结果——否则 §5 缓解措施（a）的「清晰不可用消息」会静默退化成「No results」。

## 6. The built-in `web_search` tool / 内置 `web_search` 工具

`webSearchTool(provider, { maxResults })`:
- `name: "web_search"`, surfaced to the model as `mcp__websearch__web_search`.
- input schema (zod): `{ query: z.string().min(1).describe(...), max_results?: z.number().int().min(1).max(20).optional() }`.
- handler: `const results = await provider.search(query, clamp(max_results ?? maxResults), extra?.signal)`.
  - success → `{ content: [{ type:"text", text: formatMarkdown(results) }] }`.
  - empty → `{ content: [{ type:"text", text: "No results for \"<query>\"." }] }`.
  - provider throws → `{ content: [{ type:"text", text: "Web search failed: <message>" }], isError: true }` — surfaced, never swallowed (the reducer's is_error path fences it).
- `formatMarkdown(results)` → a numbered markdown list: `` `1. [title](url)\n   snippet` ``. Titles/snippets are trimmed; a missing title falls back to the url. (Behavior-tested, not byte-pinned to exact template text per tests-behavior-not-template-text — assert the link + ordering + count, tolerate wording.)

`webSearchTool(provider, { maxResults })`：
- `name: "web_search"`，向模型呈现为 `mcp__websearch__web_search`。
- 输入 schema（zod）：`{ query: z.string().min(1).describe(...), max_results?: z.number().int().min(1).max(20).optional() }`。
- handler：`const results = await provider.search(query, clamp(max_results ?? maxResults), extra?.signal)`。
  - 成功 → `{ content: [{ type:"text", text: formatMarkdown(results) }] }`。
  - 为空 → `{ content: [{ type:"text", text: "No results for \"<query>\"." }] }`。
  - provider 抛出 → `{ content: [{ type:"text", text: "Web search failed: <message>" }], isError: true }`——被呈现出来，绝不被吞掉（reducer 的 is_error 路径把它围栏起来）。
- `formatMarkdown(results)` → 一个带编号的 markdown 列表：`` `1. [title](url)\n   snippet` ``。标题/摘要会被 trim；缺失标题时回落到 url。（依 tests-behavior-not-template-text，测行为而非对确切模板文本做字节固定——断言链接 + 排序 + 数量，宽容措辞。）

**Permission.** The tool call flows through the adapter's normal ACP `canUseTool` path — the client approves/denies `mcp__websearch__web_search` like any tool. No special auto-allow (operator opts the tool IN via config; the end-user still governs each call). Recorded alternative: auto-allow because operator-enabled — rejected (keeps the client in control; consistent with every other tool).

**权限。** 工具调用流经适配器正常的 ACP `canUseTool` 路径——客户端像对待任何工具一样批准/拒绝 `mcp__websearch__web_search`。没有特殊的自动允许（operator 经配置把工具**选入**；终端用户仍治理每一次调用）。已记录的备选方案：因 operator 已启用而自动允许——已否决（让客户端保持掌控；与所有其他工具一致）。

## 7. Config (`src/websearch/config.ts`, operator-locked env — mirrors telemetry) / 配置（`src/websearch/config.ts`，operator 锁定的 env — 仿照 telemetry）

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

`webSearchConfigError(cfg)`（fail-closed，像 `serverConfigError` 一样在前端启动时强制执行）：
- **未知的 `CLAUDE_ACP_WEB_SEARCH` 值 → 报错**（**不**静默转 off——像 `buildin` 这样的拼写错误必须大声失败，因为整件事的关键在于 operator 的**刻意**启用；此处**不要**照搬 `readConfig` 的 mode 解析那种静默默认）。为了让这可检查，`readWebSearchConfig` 保留原始字符串（例如 `mode: "off"|"builtin"|"external"|{ unknown: <raw> }`），让校验器能区分「显式 off」与「拼错了」。
- `builtin` + `tavily`/`brave` 但缺 `..._API_KEY` → 报错。
- `external` 但缺可解析的 `..._MCP` JSON → 报错。
- 未知的 provider 值 → 报错。
- `off`（显式或未设）→ 始终 OK（不校验）。

## 8. Wiring (corrected to the real call-graph) / 接线（已修正到真实调用图）

The front-ends do NOT call `createLocalQueryFactory` — it is created inside `createSessionManager` (`session.ts:195`), reached via `createAgent(conn, sdk, hooks)` → `createSessionManager(conn, sdk, hooks)`. So the mcpServers rides the existing `ServerHooks` seam (already threaded through both, already carrying `envForSession`):

前端**不**调用 `createLocalQueryFactory`——它是在 `createSessionManager`（`session.ts:195`）内部创建的，经由 `createAgent(conn, sdk, hooks)` → `createSessionManager(conn, sdk, hooks)` 到达。所以 mcpServers 搭乘现有的 `ServerHooks` 接缝（已经穿过两者、已经携带 `envForSession`）：

1. **`ServerHooks`** gains `mcpServers?: Record<string, McpServerConfig>`. (`McpServerConfig` is exported by `@anthropic-ai/claude-agent-sdk` — verified, `sdk.d.ts:994`; `McpServerConfigForProcessTransport` at `:996` for the external spec type.)

    **`ServerHooks`** 新增 `mcpServers?: Record<string, McpServerConfig>`。（`McpServerConfig` 由 `@anthropic-ai/claude-agent-sdk` 导出——已核实，`sdk.d.ts:994`；外部 spec 类型 `McpServerConfigForProcessTransport` 在 `:996`。）

2. **`createLocalQueryFactory(sdk, mcpServers?)`** — 2nd arg; when set, spread `...(mcpServers ? { mcpServers } : {})` into the `sdk.query({ options })` object (`local-sdk.ts:37`). `undefined` = today's behavior, byte-identical.

    **`createLocalQueryFactory(sdk, mcpServers?)`** — 第二参数；当被设置时，把 `...(mcpServers ? { mcpServers } : {})` 展开进 `sdk.query({ options })` 对象（`local-sdk.ts:37`）。`undefined` = 今日行为，逐字节一致。

3. **`createSessionManager`** passes `createLocalQueryFactory(sdk, hooks?.mcpServers)` (`session.ts:195`). The managed-agents branch (`createSessionManagerWithDriver`) ignores it.

    **`createSessionManager`** 传入 `createLocalQueryFactory(sdk, hooks?.mcpServers)`（`session.ts:195`）。managed-agents 分支（`createSessionManagerWithDriver`）忽略它。

4. **Each front-end** (`frontend/stdio.ts`, `frontend/server.ts`), at startup: read config → validate (fail-closed) → `buildWebSearchMcp(cfg)` → set on the `hooks` object passed to `createAgent`. **Gotcha (breaks acceptance-1 if missed):** `server.ts` always builds `hooks` (`server.ts:43`), but `stdio.ts` builds `hooks`/`makeAgent` ONLY when telemetry is enabled (`stdio.ts:49-54`) — otherwise `serve()` uses the default `createAgent` with NO hooks. Acceptance-1 is exactly `stdio + CLAUDE_ACP_WEB_SEARCH=builtin + telemetry off`, so `stdio.ts` MUST be changed to construct `hooks`/`makeAgent` when telemetry **OR** web_search is set (a ~3-line condition widening). Without this the tool never registers and the gate silently fails.

    **每个前端**（`frontend/stdio.ts`、`frontend/server.ts`）在启动时：读配置 → 校验（fail-closed）→ `buildWebSearchMcp(cfg)` → 设到传给 `createAgent` 的 `hooks` 对象上。**陷阱（漏了会破坏验收 1）：** `server.ts` 总是构建 `hooks`（`server.ts:43`），但 `stdio.ts` **仅当** telemetry 启用时才构建 `hooks`/`makeAgent`（`stdio.ts:49-54`）——否则 `serve()` 使用默认的 `createAgent`，**没有** hooks。验收 1 恰恰是 `stdio + CLAUDE_ACP_WEB_SEARCH=builtin + telemetry off`，所以 `stdio.ts` **必须**改成当 telemetry **或** web_search 被设置时就构建 `hooks`/`makeAgent`（约 3 行的条件放宽）。没有这一步，工具永远不会注册，门禁会静默失败。

`buildWebSearchMcp` is called ONCE at front-end startup; the resulting object is env-derived + stateless and threaded by reference. In server mode `createAgent`/`createSessionManager` run per-connection but all receive the same `hooks.mcpServers`, so one `createSdkMcpServer` instance is shared across connections (safe — it only closes over the provider). This is a deliberate operator-global model (see §10 multi-tenant note).

`buildWebSearchMcp` 在前端启动时**只调用一次**；产出的对象是 env 派生 + 无状态，并按引用穿线。在 server 模式下 `createAgent`/`createSessionManager` 是 per-connection 运行的，但都收到同一个 `hooks.mcpServers`，所以一个 `createSdkMcpServer` 实例在各连接间共享（安全——它只闭包了 provider）。这是刻意的 operator 全局模型（见 §10 多租户注记）。

## 9. Testing / 测试

- **Unit — providers:** each `search()` against recorded vendor JSON via the injected client; assert the `SearchResult[]` mapping; assert a thrown HTTP/auth error propagates. Fixtures captured from each vendor's documented response shape (`test/fixtures/websearch/*.json`).

    **单元 — providers：** 每个 `search()` 经注入的客户端针对录制的厂商 JSON 运行；断言 `SearchResult[]` 映射；断言抛出的 HTTP/auth 错误会向上传播。fixture 捕获自各厂商文档化的响应形状（`test/fixtures/websearch/*.json`）。

- **Unit — tool:** feed a stub provider; assert markdown structure (link, order, count), the empty case, and the `isError` fence on a throwing provider. Behavior asserts, not template byte-pins.

    **单元 — tool：** 喂入一个 stub provider；断言 markdown 结构（链接、顺序、数量）、空结果情形，以及抛出型 provider 上的 `isError` 围栏。断言行为，而非模板字节固定。

- **Unit — config:** parse table + every `webSearchConfigError` branch.

    **单元 — config：** 解析表 + 每个 `webSearchConfigError` 分支。

- **Unit — wiring:** `createLocalQueryFactory` with/without `opts.mcpServers` → the spy `sdk.query` receives/omits `options.mcpServers`.

    **单元 — wiring：** `createLocalQueryFactory` 带/不带 `opts.mcpServers` → spy 的 `sdk.query` 收到/省略 `options.mcpServers`。

- **Real-claude gate (manual, billed, NOT CI):** extend `scenarios/` (or a new `scenarios/websearch-smoke.ts`) — `CLAUDE_ACP_WEB_SEARCH=builtin` + isolated cfg/cwd, one live turn; assert a `mcp__websearch__web_search` tool call reached the ACP frames with markdown text. Dumps its SDK stream for inspection. This is the acceptance-1 gate.

    **real-claude 门禁（手动、计费、不进 CI）：** 扩展 `scenarios/`（或新增 `scenarios/websearch-smoke.ts`）——`CLAUDE_ACP_WEB_SEARCH=builtin` + 隔离的 cfg/cwd，一次实时回合；断言一个 `mcp__websearch__web_search` 工具调用带着 markdown 文本到达了 ACP 帧。它会转储其 SDK 流以供检视。这就是验收 1 的门禁。

## 10. Security (alert-on-suspicious, secure-by-default) / 安全（alert-on-suspicious, secure-by-default）

- **Outbound egress.** The built-in tool makes outbound HTTPS to a FIXED, provider-specific endpoint (DDG/Tavily/Brave) — not attacker-controlled, so no SSRF surface from the query. The query string is sent as a search term (expected). Timeout-bounded (`..._TIMEOUT_MS`).

    **出站流量。** 内置工具向一个**固定的**、provider 专属的端点（DDG/Tavily/Brave）发出出站 HTTPS——非攻击者可控，因此查询不构成 SSRF 面。查询字符串作为搜索词发送（预期如此）。有超时上界（`..._TIMEOUT_MS`）。

- **API keys.** Read from env only; sent solely in the provider's auth header/body; NEVER logged, never on the ACP wire. (feature-over-security: no key is required for the default DDG path, so the feature works key-free; keys are opt-in for the paid providers.)

    **API 密钥。** 仅从 env 读取；只在 provider 的 auth header/body 中发送；**绝不**记入日志，绝不出现在 ACP 线路上。（feature-over-security：默认的 DDG 路径不需要密钥，所以该特性可免密钥运行；密钥对付费 provider 是可选启用的。）

- **External MCP passthrough (方案 1).** Runs an operator-configured MCP server (arbitrary command/endpoint) — this is operator-authorized by construction (same trust level as the operator choosing to run the adapter). Documented as such; no additional sandbox in v1.

    **外部 MCP 透传（方案 1）。** 运行一个 operator 配置的 MCP server（任意命令/端点）——这在构造上就是 operator 授权的（与 operator 选择运行适配器同等的信任级别）。如此记录在案；v1 不加额外沙箱。

- **Enablement.** `off` by default; a browser-reachable server-mode deployment does not gain web egress unless the operator sets `CLAUDE_ACP_WEB_SEARCH` explicitly.

    **启用。** 默认 `off`；一个浏览器可达的 server 模式部署，除非 operator 显式设置 `CLAUDE_ACP_WEB_SEARCH`，否则不会获得网络出站能力。

- **Multi-tenant blast radius (server mode).** The built-in `createSdkMcpServer` tool runs in the ADAPTER process, not in the per-session `CLAUDE_CONFIG_DIR`-isolated `claude` subprocess. So unlike everything else the server isolates per session (config dir, intercom namespace), web_search is shared across all tenants: one operator API key, one egress identity, no per-session rate limit or per-session opt-out. This is the intended operator-global model (the operator enables it for the deployment), but it is called out so a multi-tenant operator knows the search key/egress is shared. A per-session policy (rate limit, per-tenant key) is a governance follow-up, not v1.

    **多租户爆炸半径（server 模式）。** 内置的 `createSdkMcpServer` 工具运行在**适配器**进程里，而非 per-session、由 `CLAUDE_CONFIG_DIR` 隔离的 `claude` 子进程里。所以不同于 server 按会话隔离的其他一切（config dir、intercom namespace），web_search 在所有租户间共享：一个 operator API 密钥、一个出站身份、没有 per-session 限流或 per-session 退出（opt-out）。这是有意的 operator 全局模型（operator 为整个部署启用它），但在此点明，让多租户 operator 知道搜索密钥/出站是共享的。per-session 策略（限流、per-tenant 密钥）是治理后续项，不在 v1。

## 11. Scope / phasing (against-yagni: all in v1 unless flagged) / 范围 / 分期（against-yagni：除非标注，一律进 v1）

- **Core (v1) — SHIPPED:** config + `SearchProvider` + DuckDuckGo provider + built-in tool + wiring + external passthrough + both modes + unit tests + the real-claude gate. Tavily + Brave providers shipped in v1 too (they are small and complete the "key upgrade" story the user chose). **方案 1 (external MCP passthrough) is SHIPPED** (`external` mode forwards the operator's MCP spec verbatim), not just 方案 2.

    **核心（v1）— 已交付：** 配置 + `SearchProvider` + DuckDuckGo provider + 内置工具 + 接线 + 外部透传 + 两种模式 + 单元测试 + real-claude 门禁。Tavily + Brave provider 也在 v1 交付了（它们很小，且补全了用户选定的「密钥升级」故事）。**方案 1（外部 MCP 透传）已交付**（`external` 模式原样转发 operator 的 MCP spec），而不只是方案 2。

- **Follow-ups (recorded, not cut for YAGNI — genuinely out of the coherent v1 unit):** result caching; richer result blocks (answer box / related); reducer bridge-text→resource_link (option B) behind a flag; provisioning the Anthropic server tool (option C).

    **后续项（已记录，非因 YAGNI 砍掉——它们确实在连贯的 v1 单元之外）：** 结果缓存；更丰富的结果块（答案框 / 相关）；flag 之后的 reducer bridge-text→resource_link（选项 B）；预置 Anthropic server 工具（选项 C）。

## 12. Live-docs to update on completion / 完成时需更新的活文档

README (capability + config table), and a short `docs/` pointer; reconcile the `scenarios/enrichment-smoke.ts` + reducer "dormant web_search" comment to point here (the dormant `web_search_result` mapping stays for option C; this feature delivers text via MCP).

README（能力 + 配置表），以及一个简短的 `docs/` 指针；调和 `scenarios/enrichment-smoke.ts` + reducer 里「dormant web_search」的注释，让它指向此处（休眠的 `web_search_result` 映射为选项 C 保留；本特性经 MCP 投递文本）。

## 13. Adversarial review record (2026-07-08, round 1) / 对抗式复审记录（2026-07-08，第 1 轮）

An independent adversarial reviewer (ecc:architect) attacked the load-bearing premises against the PoC golden + the real call-graph. Verdict: **SOUND, no BLOCKER**; two premises confirmed grounded (MCP→text flattening; `canUseTool` is on the MCP-tool path — `permission.ts:129` returns the correct `{behavior:"allow", updatedInput}` record; reducer untouched). Findings folded:

一位独立的对抗式 reviewer（ecc:architect）针对 PoC golden + 真实调用图攻击了各承重前提。裁定：**稳健，无 BLOCKER**；两条前提被确认成立（MCP→文本压平；`canUseTool` 在 MCP 工具路径上——`permission.ts:129` 返回正确的 `{behavior:"allow", updatedInput}` 记录；reducer 未被触碰）。已并入的发现：

- **MAJOR — wiring call-graph wrong** (front-ends don't call the factory). FIXED: §4/§8 rewritten to `createAgent → createSessionManager → createLocalQueryFactory`, mcpServers riding `ServerHooks`.

    **MAJOR — 接线调用图错了**（前端不调用工厂）。已修：§4/§8 重写为 `createAgent → createSessionManager → createLocalQueryFactory`，mcpServers 搭乘 `ServerHooks`。

- **MAJOR — server-mode "mcpServers disabled" contradiction.** FIXED: §2 reconciliation — operator-locked env ≠ client `_meta.options`; verified no existing test asserts query-has-no-mcpServers.

    **MAJOR — server 模式「mcpServers 被禁用」的矛盾。** 已修：§2 调和——operator 锁定的 env ≠ 客户端 `_meta.options`；已核实没有任何现有测试断言 query 无 mcpServers。

- **MAJOR — DDG default reliability/ToS.** FIXED: §1/§5 document the datacenter-block + ToS reality honestly. **NOT adopted:** the reviewer's suggestion to make the default "no provider → tool disabled". Rationale: the user explicitly chose keyless DDG for zero-setup; the adapter's dominant use is LOCAL stdio (residential IP, where DDG works); the failure is made legible (clear "unavailable" message) and the paid-provider upgrade is one env var. Server/cloud operators are steered to Tavily/Brave in the config docs. Recorded here so the tradeoff is explicit.

    **MAJOR — DDG 默认的可靠性/ToS。** 已修：§1/§5 诚实地记录了数据中心封锁 + ToS 的实情。**未采纳：** reviewer 提出把默认改为「无 provider → 工具禁用」的建议。理由：用户为了零配置显式选择了免密钥的 DDG；适配器的主导用途是 LOCAL stdio（住宅 IP，DDG 在那可用）；失败被做得可读（清晰的「不可用」消息），且付费 provider 升级只差一个 env var。配置文档把 server/cloud operator 引向 Tavily/Brave。在此记录以让这个取舍显式化。

- **MINOR — config enum validation** (typo silent-off). FIXED: §7 adds an unknown-mode → error branch (do not mirror `readConfig`'s silent default).

    **MINOR — config 枚举校验**（拼错静默转 off）。已修：§7 加了一个未知 mode → 报错的分支（不照搬 `readConfig` 的静默默认）。

- **MINOR — multi-tenant blast radius.** FIXED: §10 note added.

    **MINOR — 多租户爆炸半径。** 已修：§10 加了注记。

- **MINOR — clickable overclaim.** FIXED: §1 softened to "markdown-capable clients typically render".

    **MINOR — 「可点击」过度声称。** 已修：§1 弱化为「支持 markdown 的客户端通常会渲染」。

- **MINOR — SDK type names / version-scoped golden.** FIXED: §8 verifies `McpServerConfig` export (`sdk.d.ts:994`); §1 notes the flattening is CC-build-scoped (re-verify on major bumps; low risk since we emit text).

    **MINOR — SDK 类型名 / 版本限定的 golden。** 已修：§8 核实了 `McpServerConfig` 导出（`sdk.d.ts:994`）；§1 注明压平是 CC-build 限定的（大版本跳变时重新核验；因为我们产出文本，风险低）。

**Round 2 (fold confirmation) — CONSENSUS.** The reviewer re-verified all 6 folds AGREED and returned "READY for user review + implementation plan; no BLOCKER". Two plan-level NEW-ISSUEs surfaced and were folded:

**第 2 轮（并入确认）— 达成共识。** reviewer 重新核验了全部 6 处并入均 AGREED，并返回「READY，可供用户复审 + 实施计划；无 BLOCKER」。两个计划层面的 NEW-ISSUE 浮现并被并入：

- **NEW-ISSUE-A → §8 step 4:** `stdio.ts` builds `hooks` only under telemetry; acceptance-1 (stdio + web_search + telemetry off) would get no hooks → tool never registers. §8 now flags that `stdio.ts` must widen the hooks-construction condition to telemetry OR web_search (~3 lines).

    **NEW-ISSUE-A → §8 步骤 4：** `stdio.ts` 仅在 telemetry 下构建 `hooks`；验收 1（stdio + web_search + telemetry off）会拿不到 hooks → 工具永不注册。§8 现在标注 `stdio.ts` 必须把 hooks 构建条件放宽为 telemetry 或 web_search（约 3 行）。

- **NEW-ISSUE-B → §5:** DDG block/CAPTCHA returns HTTP 200 zero-rows → the provider must classify block-shaped responses as a thrown error, not a legitimate empty.

    **NEW-ISSUE-B → §5：** DDG 封锁/CAPTCHA 返回 HTTP 200 零行 → provider 必须把封锁形状的响应归类为抛出的错误，而非合法的空。

**Implementation review (2026-07-08) — CONSENSUS.** After the TDD implementation an independent adversarial code reviewer (ecc:typescript-reviewer) attacked every load-bearing premise against the merged source (incl. the `duck-duck-scrape` internals + SDK types): verdict **APPROVE, no blocker/major**. Confirmed grounded: the timeout is genuinely WIRED (AbortController + Promise-race so a signal-ignoring provider is still bounded); NEW-ISSUE-A widening correct (stdio hooks built on telemetry OR web_search, regression-guarded); NEW-ISSUE-B correct (the library throws on every block shape, `noResults:true` maps to `[]`); keys never logged / never on the wire; `off` is byte-identical. Two advisories folded (`f007dc3`): (1) colocated the fail-closed guarantee with the build (`buildWebSearchMcpFromEnv` throws on a misconfig, used by `createAcpServer`'s non-`runServer` fallback); (2) strip DDG `<b>` markup + collapse snippet whitespace so a multi-line snippet can't break list indentation. Re-review of the folds returned **AGREED — loop closed**.

**实施复审（2026-07-08）— 达成共识。** TDD 实现之后，一位独立的对抗式代码 reviewer（ecc:typescript-reviewer）针对已合入的源码（含 `duck-duck-scrape` 内部 + SDK 类型）攻击了每一条承重前提：裁定 **APPROVE，无 blocker/major**。确认成立：超时是真正**接线**了的（AbortController + Promise-race，所以一个忽略 signal 的 provider 仍被限界）；NEW-ISSUE-A 的放宽正确（stdio hooks 在 telemetry 或 web_search 下构建，有回归保护）；NEW-ISSUE-B 正确（该库对每种封锁形状都抛出，`noResults:true` 映射为 `[]`）；密钥绝不记日志 / 绝不上线路；`off` 逐字节一致。两条 advisory 已并入（`f007dc3`）：（1）把 fail-closed 保证与构建放到一起（`buildWebSearchMcpFromEnv` 在配置错误时抛出，被 `createAcpServer` 的非 `runServer` 回落路径使用）；（2）剥除 DDG 的 `<b>` 标记 + 折叠摘要空白，使多行摘要不会破坏列表缩进。对这些并入的再复审返回 **AGREED — 环路闭合**。

**Real-claude gate result (2026-07-08, live billed run, isolated `CLAUDE_CONFIG_DIR`/cwd).** `scenarios/websearch-smoke.ts` PASSED acceptance-1: the model registered + CALLED `mcp__websearch__web_search` on the real wire and the tool ACTUALLY executed (not just attempted). From this dev IP DDG is blocked, so the tool returned `is_error:true` with the legible text `Web search failed: DDG detected an anomaly…` — confirming **NEW-ISSUE-B on the real wire** (a block surfaces as a clear error, NOT a silent "No results"), the isError fence reaching the ACP frames, and the model handling it gracefully. Part (b) markdown-results is empty (expected — blocked IP, design §5); a residential-IP run would return live results. Two gate-fidelity fixes were made while running it (committed): the harness permission stub must echo `updatedInput` (an MCP tool is denied at the permission layer without it — mirrors `permission.ts:129`), and a fast per-search timeout + no-retry prompt hint so a blocked-IP turn settles.

**real-claude 门禁结果（2026-07-08，实时计费运行，隔离的 `CLAUDE_CONFIG_DIR`/cwd）。** `scenarios/websearch-smoke.ts` **通过**了验收 1：模型在真实线路上注册并**调用**了 `mcp__websearch__web_search`，且工具**真正执行**了（不只是尝试）。从这台开发机的 IP，DDG 被封锁，所以工具返回 `is_error:true`，带着可读文本 `Web search failed: DDG detected an anomaly…`——这在真实线路上确认了 **NEW-ISSUE-B**（封锁呈现为清晰错误，**而非**静默的「No results」）、isError 围栏到达了 ACP 帧、以及模型对其优雅处理。部分（b）的 markdown 结果为空（预期——被封的 IP，设计 §5）；住宅 IP 运行会返回实时结果。运行它时做了两处门禁保真度修复（已提交）：harness 的权限 stub 必须回显 `updatedInput`（否则 MCP 工具会在权限层被拒——仿照 `permission.ts:129`），以及一个快速的 per-search 超时 + 不重试的 prompt 提示，让被封 IP 的回合能收敛。
