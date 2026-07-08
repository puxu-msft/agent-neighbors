# Web search — the built-in `web_search` tool / 联网搜索——内置 `web_search` 工具

One-line purpose: give the model a real web-search capability **without** provisioning Anthropic's first-party (Anthropic-billed) `web_search` server tool — an in-process tool the model calls, delivered as markdown text, opt-in via env, default off.

一句话目的:在**不**开通 Anthropic 第一方(Anthropic 计费)`web_search` 服务器工具的前提下,给模型一个真正的联网搜索能力——一个由模型调用、以 markdown 文本交付、经环境变量选择启用、默认关闭的进程内工具。

## When to use / 何时使用

Enable this when you want your Claude turns to reach live web results but do NOT want to turn on (and pay Anthropic for) the server-side `web_search_20250305` tool, which the Agent SDK does not provision anyway. It works in **both** `agent` (stdio) and `server` (WS/HTTP) modes — both drive the local backend. Leave it `off` (the default) and behavior is byte-identical to today.

当你希望 Claude 轮次能触达实时网络结果,但**不**想开启(并向 Anthropic 付费)服务器端 `web_search_20250305` 工具(Agent SDK 本就不为它供应)时,启用它。它在 `agent`(stdio)与 `server`(WS/HTTP)**两种**模式下都有效——两者都驱动本地后端。保持 `off`(默认)则行为与今日字节一致。

Two operator-selectable shapes, one seam:

两种由 operator 选择的形态,同一个接缝:

- **`builtin` (default shape when enabled).** The adapter registers an in-process `web_search` tool backed by a pluggable provider — **DuckDuckGo** (keyless) by default, or **Tavily** / **Brave** with an API key.
- **`builtin`(启用后的默认形态)。** 适配器注册一个进程内 `web_search` 工具,背后是可插拔的 provider——默认 **DuckDuckGo**(无密钥),或配 API key 的 **Tavily** / **Brave**。
- **`external`.** Point the adapter at your own existing search MCP server (Tavily/Brave/SearXNG/DuckDuckGo MCP); it is forwarded into the query's `mcpServers` verbatim. "Bring your own search MCP."
- **`external`。** 把适配器指向你自己已有的搜索 MCP 服务器(Tavily/Brave/SearXNG/DuckDuckGo MCP);它被原样转发进查询的 `mcpServers`。「自带搜索 MCP」。

## Delivery = markdown text / 交付即 markdown 文本

Claude Code's MCP→Anthropic bridge flattens every non-text/-image MCP result block into text, so native ACP `resource_link` chips are unreachable via any MCP tool. The built-in tool therefore returns well-formed **markdown** (a numbered list of `[title](url) — snippet`), which markdown-capable ACP clients typically render as clickable links (client behavior, not something the adapter guarantees). The model surfaces the tool as `mcp__websearch__web_search` and may request 1–20 results per call.

Claude Code 的 MCP→Anthropic 桥会把每个非文本/非图像的 MCP 结果块压成文本,故原生 ACP `resource_link` 芯片经任何 MCP 工具都不可达。因此内置工具返回格式良好的 **markdown**(一个 `[title](url) — snippet` 的编号列表),支持 markdown 的 ACP 客户端通常把它渲染成可点击链接(客户端行为,非适配器保证)。模型把该工具呈现为 `mcp__websearch__web_search`,每次调用可请求 1–20 条结果。

## Minimal examples / 最小示例

Default keyless DuckDuckGo, stdio agent:

默认无密钥 DuckDuckGo,stdio 智能体:

```sh
CLAUDE_ACP_WEB_SEARCH=builtin bunx claude-acp
```

Server/cloud deployment with a paid provider (recommended off residential IPs — see gotchas):

服务器/云端部署配付费 provider(建议在非住宅 IP 上使用——见「注意」):

```sh
CLAUDE_ACP_WEB_SEARCH=builtin \
CLAUDE_ACP_WEB_SEARCH_PROVIDER=tavily \
CLAUDE_ACP_WEB_SEARCH_API_KEY=tvly-… \
CLAUDE_ACP_MODE=server CLAUDE_ACP_PORT=8788 CLAUDE_ACP_AUTH_TOKEN=$(openssl rand -hex 32) \
bunx claude-acp
```

Bring-your-own search MCP (external passthrough):

自带搜索 MCP(external 透传):

```sh
CLAUDE_ACP_WEB_SEARCH=external \
CLAUDE_ACP_WEB_SEARCH_MCP='{"command":"npx","args":["-y","tavily-mcp"],"env":{"TAVILY_API_KEY":"tvly-…"}}' \
bunx claude-acp
```

Zed `settings.json` (env on the agent server entry):

Zed `settings.json`(在 agent server 条目上设 env):

```jsonc
{ "agent_servers": { "claude-acp": { "command": "bunx", "args": ["claude-acp"],
    "env": { "CLAUDE_ACP_WEB_SEARCH": "builtin" } } } }
```

## Relevant env vars / 相关环境变量

Defaults below are the exact values from [`../../src/websearch/config.ts`](../../src/websearch/config.ts). For the complete grouped `CLAUDE_ACP_*` index, see [Configuration reference](configuration.md).

下方默认值取自 [`../../src/websearch/config.ts`](../../src/websearch/config.ts) 的精确值。完整的 `CLAUDE_ACP_*` 分组索引见 [Configuration reference](configuration.md)。

| env | default | meaning |
|---|---|---|
| `CLAUDE_ACP_WEB_SEARCH` | `off` | `off` · `builtin` (in-process tool) · `external` (forward your own search MCP). An **unknown value fails closed** at startup — a typo like `buildin` won't silently disable it |
| `CLAUDE_ACP_WEB_SEARCH_PROVIDER` | `duckduckgo` | builtin provider: `duckduckgo` (keyless) · `tavily` · `brave` |
| `CLAUDE_ACP_WEB_SEARCH_API_KEY` | — | required for `tavily`/`brave` (fails closed if missing); read from env only, never logged, never on the ACP wire |
| `CLAUDE_ACP_WEB_SEARCH_MAX_RESULTS` | `5` | default result cap (the model may request 1–20 per call; the tool clamps to that range) |
| `CLAUDE_ACP_WEB_SEARCH_TIMEOUT_MS` | `10000` | per-search timeout in ms (AbortController-bounded — a stalled fetch can't hang the turn) |
| `CLAUDE_ACP_WEB_SEARCH_MCP` | — | `external` mode: a JSON `McpServerConfigForProcessTransport` (`{command,args,env}` or `{url}`) forwarded verbatim. Present-but-unparseable JSON fails closed |

Web-search config is **operator-locked + env-only** — never client-overridable via `_meta` (enabling web egress is the operator's decision, the same trust tier as choosing to run the adapter). It is validated fail-closed at front-end startup.

联网搜索配置**由 operator 锁定且仅经 env**——绝不经 `_meta` 由客户端覆盖(开启网络出站是 operator 的决定,与选择运行适配器同一信任层级)。它在前端启动时 fail-closed 校验。

## Gotchas & security notes / 注意事项与安全说明

- **DuckDuckGo reliability.** The keyless default is reliable from residential/local IPs (the adapter's primary stdio/Zed-on-a-dev-machine use) but is frequently rate-limited/CAPTCHA-blocked from **datacenter IPs**. A server/cloud deployment should set `CLAUDE_ACP_WEB_SEARCH_PROVIDER=tavily` or `brave` with a key. A blocked/failed search surfaces a clear "unavailable" error (`isError: true`), **never** a silent empty result — so a block is legible to the model and the client.
- **DuckDuckGo 可靠性。** 无密钥默认项从住宅/本地 IP(适配器主用场景:开发机上的 stdio/Zed)访问可靠,但从**数据中心 IP** 常被限流/CAPTCHA 封锁。服务器/云端部署应设 `CLAUDE_ACP_WEB_SEARCH_PROVIDER=tavily` 或 `brave` 并配 key。被封锁/失败的搜索会给出清晰的「unavailable」错误(`isError: true`),**绝不**是静默的空结果——故封锁对模型与客户端都清晰可见。
- **API keys never leak.** Keys are read from env only, sent solely in the provider's auth header/body, and never reach logs or the ACP wire.
- **API key 绝不泄漏。** key 仅从 env 读取,只在 provider 的认证 header/body 中发送,绝不进日志或 ACP 线。
- **The client still governs each call.** No special auto-allow: the tool call flows through the client's normal ACP `canUseTool` approval like any other tool. The operator opts the tool *in*; the end-user still approves each call.
- **客户端仍治理每次调用。** 无特殊 auto-allow:该工具调用像其它工具一样走客户端正常的 ACP `canUseTool` 批准。operator 把工具*启用*;终端用户仍批准每次调用。
- **Multi-tenant blast radius (server mode).** The built-in tool runs in the ADAPTER process, not the per-session-isolated `claude` subprocess — so unlike everything else the server isolates per session, web_search is **shared across all tenants**: one operator API key, one egress identity, no per-session rate limit. This is the intended operator-global model; a per-session policy is a governance follow-up.
- **多租户波及面(服务器模式)。** 内置工具运行在**适配器**进程,而非按会话隔离的 `claude` 子进程——故与服务器按会话隔离的一切不同,web_search 是**跨所有租户共享**的:一个 operator API key、一个出站身份、无按会话限流。这是有意的 operator-全局模型;按会话策略是治理层的后续项。
- **`external` passthrough trust.** External mode runs an operator-configured MCP server (arbitrary command/endpoint) — operator-authorized by construction, no additional sandbox in v1.
- **`external` 透传信任。** external 模式运行 operator 配置的 MCP 服务器(任意命令/端点)——按构造即 operator 授权,v1 无额外沙箱。

## See also / 参见

- **Design (authoritative):** [`../web-search-tool-design.md`](../web-search-tool-design.md) — the PoC finding (MCP→text flattening), provider details, the block-vs-empty rule, and the full review record.
- **Runnable example:** [`../../scenarios/websearch-smoke.ts`](../../scenarios/websearch-smoke.ts) — the manual real-`claude` gate (billed, not CI).
- **Sibling pages:** [Capabilities](capabilities.md) · [Server mode](server-mode.md) · [Configuration reference](configuration.md).
