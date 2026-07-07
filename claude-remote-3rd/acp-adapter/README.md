# claude-acp — enhanced ACP agent/server for Claude

A fully-featured **Agent Client Protocol** agent that drives Claude Code, built to be *richer and
more faithful* than the official lossy adapter — surfacing the Claude-specific information (cost,
cache tokens, per-model usage, dropped `system` subtypes, hook lifecycle, subagent reasoning, …)
that the stock `@agentclientprotocol/claude-agent-acp` discards, while staying ACP-compatible for
neutral clients via `_meta`.

> **Status:** **v1 implemented** — Stages 0–3 + 8 have landed (forked reducer mapping core + baseline
> parity, rich usage/cost `_meta` + reference helper, events/tool-kinds/data-loss, and the v1 release
> close: neutral-client compat, drift guard, LICENSE/NOTICE, `bunx` packaging). v1 = "the faithful
> adapter": a **forked**, more-faithful stdio agent with a **reference client helper** that consumes
> the `_meta`. Stages 3.1 (structured content via `_meta`) and 3.2 (native ACP
> ContentBlocks) have also landed. **Form C (the Managed-Agents execution backend) has shipped** — the
> agent can drive a self-hosted `/v1/sessions` backend via `CLAUDE_ACP_BACKEND=managed-agents` (see Usage
> + ADR-021/022). **Server mode (Stage 7) has shipped** — a long-lived multi-connection listener at
> transport parity across stdio / ws / http (`CLAUDE_ACP_MODE=server`; bearer auth + per-session
> isolation + a cross-connection session registry; see below + [`docs/ws-http-server-plan.md`](docs/ws-http-server-plan.md)).
> Remaining v2: governance / telemetry-audit / the Form-B shim. Implementation follows
> [`docs/plan.md`](docs/plan.md#mvp-cut-decided). **Governance slice 1 (the middleware pipeline +
> telemetry sink) has shipped** — an async capability-tiered pipeline with a content-free per-turn
> telemetry stage over an OTEL/HTTP sink (operator-locked, fail-open, flush-on-shutdown;
> `CLAUDE_ACP_TELEMETRY=server|all` + a sink endpoint; see
> [`docs/governance-pipeline-telemetry-design.md`](docs/governance-pipeline-telemetry-design.md)).

## Why

The official adapter is a *lowest-common-denominator* translator (see
[`docs/official-adapter-analysis.md`](docs/official-adapter-analysis.md)): correct ACP, but it
no-ops a set of Claude-specific richness classes (one `// Todo: process via status api` comment
covers 5 of them; others are uncommented no-ops). Our reverse-engineering of the Agent-SDK↔binary
protocol tells us *exactly* what is dropped, which parts are recoverable from the local wire, and how
to encode them. The fix is a **fork of the stock mapping core** (wrapping can't fix native fields
like the gated cost). Two seams the official code leaves open also enable the v2 directions:

- it spawns the binary via `pathToClaudeCodeExecutable: $CLAUDE_CODE_EXECUTABLE ?? claudeCliPath()`
  → a **stream-json shim** can sit underneath it;
- it exports its internals as a library (`runAcp`, `ClaudeAcpAgent`, `toAcpNotifications`) and has
  an `emitRawSDKMessages` escape hatch + `_meta.claudeCode.options` passthrough → a **fork/extend**
  path is clean.

See [`docs/design.md`](docs/design.md) for the two delivery forms (A: drop-in enriched agent /
B: invisible `CLAUDE_CODE_EXECUTABLE` shim) and the recommended hybrid.

## Foundations (referenced, not duplicated)

The reverse-engineering this builds on lives in [`../../exp/cc-internals/`](../../exp/cc-internals/) (the
RE archive — kept there, per separation of "research" vs "product"):

- [`../../exp/cc-internals/reports/agent-sdk-protocol.md`](../../exp/cc-internals/reports/agent-sdk-protocol.md)
  — the complete Agent-SDK↔binary stream-json wire protocol (data + control plane).
- [`../../exp/cc-internals/reports/acp-relationship.md`](../../exp/cc-internals/reports/acp-relationship.md)
  — how ACP relates to that protocol (concept mapping, the stacking architecture).
- [`../../exp/cc-internals/tools/proto-sniff.mjs`](../../exp/cc-internals/tools/proto-sniff.mjs),
  [`cli-proxy.mjs`](../../exp/cc-internals/tools/cli-proxy.mjs) — the stdio-tee/sniffer tools the
  shim form reuses.

Reference material (local-only, git-ignored): the official adapter source in
`../../refs/claude-agent-acp/` and the binary extract in `../../refs/claude-code-2.1.175/`.

## Layout

```
docs/
  official-adapter-analysis.md   what the stock adapter maps & drops (the baseline we beat)
  design.md                      forms A/B + recommended architecture
  managed-agents-and-acp.md      ACP ↔ Managed Agents (hosted backend) + the 3-layer stack (Form C)
  enrichment-encoding.md         how rich Claude info maps onto ACP + _meta (the scheme & its losses)
  spec.md                        detailed spec of the enhanced agent/server
  plan.md                        multi-stage implementation plan (v1 = faithful adapter; v2 deferred)
  implementation-prompts.md      paste-ready per-stage prompts for fresh sessions
poc/                             validating experiment (run stock adapter via ACP + shim)
src/                             implementation: index.ts (stdio entry) · serve.ts (ACP wiring) ·
                                 agent.ts (drives the SDK query() through the reducer) ·
                                 turn.ts (turn driver + canUseTool→request_permission) ·
                                 capabilities.ts (_meta.claudeCode.enhanced) · meta-schema.ts (the
                                 _meta.claudeCode payload contract) · reducer/ (the forked,
                                 deterministic SDK-message→ACP mapping core) · helper/ (typed
                                 reference client helper that decodes/renders the _meta) ·
                                 lib.ts (library barrel)
test/                            bun:test suite + the reusable TestAcpClient; test/fixtures/ golden corpus
docs/adr/                        architecture decision records (0001 = fork the mapping core)
exp/                             preserved PoCs (re-runnable; not shipped) — e.g. stage-3.2 native blocks
```

## Usage

Run the agent (a stdio ACP agent over Bun):

```sh
bunx claude-acp        # or, from a checkout: bun src/index.ts
```

Point any ACP client at that command. **Neutral clients (e.g. Zed)** need zero
configuration beyond the command — configure it as the Claude agent and standard
ACP works; the `_meta.claudeCode` enrichment is ignored harmlessly. Example Zed
`settings.json`:

```jsonc
{ "agent_servers": { "claude-acp": { "command": "bunx", "args": ["claude-acp"] } } }
```

### Server mode (WS / HTTP) — a listening, multi-connection agent

By default the adapter is an **`agent`**: one stdio ACP connection per subprocess (the block
above). Set `CLAUDE_ACP_MODE=server` to instead run a **long-lived listener** that serves the SAME
engine over the SDK's WebSocket and streamable-HTTP/SSE transports, to many connections at once — for
remote/hosted editors, or several clients against one running agent. The wire semantics are identical
across all three transports (stdio · ws · http), asserted by the 3-transport parity suite.

```sh
CLAUDE_ACP_MODE=server CLAUDE_ACP_PORT=8788 CLAUDE_ACP_AUTH_TOKEN=$(openssl rand -hex 32) bunx claude-acp
```

Clients connect with the SDK's own transports — `createWebSocketStream("ws://…")` or
`createHttpStream("http://…")` — sending `Authorization: Bearer <token>` on every request.

| env | default | meaning |
|---|---|---|
| `CLAUDE_ACP_MODE` | `agent` | `server` opens a WS/HTTP listener; `agent` is the stdio subprocess |
| `CLAUDE_ACP_HOST` | `127.0.0.1` | bind address. **Loopback by default**; a non-loopback bind is a browser-reachable code-execution surface and requires a bearer token (front it with a reverse proxy + `wss://`) |
| `CLAUDE_ACP_PORT` | — | TCP port (required in server mode) |
| `CLAUDE_ACP_AUTH_TOKEN` | — | bearer token required on every connection; checked at the entry **before** the SDK. Server mode **fails closed** without it |
| `CLAUDE_ACP_ALLOW_NO_AUTH` | `0` | set `1` to run with NO token on a trusted loopback network (escape hatch; an unauthenticated port drives real `claude` tool execution) |
| `CLAUDE_ACP_ALLOWED_ORIGINS` | — | comma-separated `Origin`/`Host` allowlist (defeats DNS-rebinding / a malicious web page POSTing to `localhost`) |
| `CLAUDE_ACP_MAX_SESSIONS` | `8` | global ceiling on concurrent `claude` subprocesses across all connections; at capacity an idle session is LRU-evicted |
| `CLAUDE_ACP_SESSION_IDLE_TTL_MS` | `1800000` (30 min) | tear down a session idle this long, reclaiming its subprocess (`0` disables). A reconnecting client re-materialises state via `session/load` |
| `CLAUDE_ACP_SESSION_CONFIG_DIR_BASE` | — | per-session `CLAUDE_CONFIG_DIR` isolation: `<base>/<sessionId>` (history/auth/transcripts isolated between sessions) |
| `CLAUDE_ACP_SESSION_NAMESPACE_PREFIX` | — | per-session intercom namespace: `<prefix>-<sessionId>` |
| `CLAUDE_ACP_TELEMETRY` | `server` | governance telemetry: `off` · `server` (ws/http only) · `all` (incl. stdio). Runs only once a sink endpoint is set (operator opt-in); a bare server/stdio with no endpoint boots telemetry-free |
| `CLAUDE_ACP_TELEMETRY_SINK` | `otlp` | `otlp` (OTEL metrics + OTLP log) or `http` (NDJSON POST). One content-free per-turn record; no prompt/tool-arg/assistant content ever leaves |
| `CLAUDE_ACP_TELEMETRY_OTLP_ENDPOINT` / `_HTTP_ENDPOINT` | — | sink endpoint (per `_SINK`). **HTTPS-required** unless `_ALLOW_INSECURE=1`; a present-but-invalid endpoint **fails closed** at startup |
| `CLAUDE_ACP_TELEMETRY_HEADERS` | — | static export headers, `k=v,k=v` (bearer/tenant) |
| `CLAUDE_ACP_TELEMETRY_ALLOW_INSECURE` | `0` | set `1` to permit a cleartext `http://` sink endpoint on a trusted network |
| `CLAUDE_ACP_TELEMETRY_BUFFER_MAX` | `1000` | ring-buffer cap; on overflow the oldest record is dropped + counted (fail-open — a dead collector never blocks a turn) |

**Security posture:** loopback-default bind · bearer required (fail-closed) · `Origin`/`Host`
allowlist · TLS deferred to a reverse proxy (safe only because of the loopback default) · client-set
`_meta.claudeCode.options` privilege fields (`env`/`hooks`/`mcpServers`) are ignored in server mode.
**Lifecycle:** each connection gets its own sessions (disposed when it closes); a global subprocess
ceiling with idle eviction bounds process count; a per-`sessionId` single-owner lock prevents two
connections resuming one transcript into two subprocesses; **reconnect** = a fresh connection +
`session/load` (state replays from the on-disk transcript). Design + rationale:
[`docs/ws-http-server-design.md`](docs/ws-http-server-design.md); phased plan + as-built:
[`docs/ws-http-server-plan.md`](docs/ws-http-server-plan.md).

By default the agent drives a **local** `claude` (the Agent SDK in-process). No backend config is needed for normal use.

### Web search (built-in `web_search` tool)

Give the model a real web-search capability WITHOUT provisioning Anthropic's first-party
(Anthropic-billed) `web_search` server tool. Opt-in via env (works in **both** `agent`/stdio
and `server` modes; `off` by default → zero behavior change). Results are delivered as
**markdown text** — a markdown-capable ACP client typically renders `[title](url)` as a
clickable link. Design + rationale: [`docs/web-search-tool-design.md`](docs/web-search-tool-design.md).

| env | default | meaning |
|---|---|---|
| `CLAUDE_ACP_WEB_SEARCH` | `off` | `off` · `builtin` (in-process tool) · `external` (forward your own search MCP). An **unknown value fails closed** at startup (a typo won't silently disable it) |
| `CLAUDE_ACP_WEB_SEARCH_PROVIDER` | `duckduckgo` | builtin provider: `duckduckgo` (keyless) · `tavily` · `brave` |
| `CLAUDE_ACP_WEB_SEARCH_API_KEY` | — | required for `tavily`/`brave` (fails closed if missing); read from env only, never logged, never on the ACP wire |
| `CLAUDE_ACP_WEB_SEARCH_MAX_RESULTS` | `5` | default result cap (the model may request 1–20 per call) |
| `CLAUDE_ACP_WEB_SEARCH_TIMEOUT_MS` | `10000` | per-search timeout (AbortController-bounded — a stalled fetch can't hang the turn) |
| `CLAUDE_ACP_WEB_SEARCH_MCP` | — | `external` mode: a JSON MCP server spec (`{command,args,env}` or `{url}`) forwarded verbatim |

**Provider reliability:** the keyless **DuckDuckGo** default is reliable from residential/local
IPs (the adapter's primary stdio/Zed-on-a-dev-machine use) but is frequently rate-limited/blocked
from **datacenter IPs** — a server/cloud deployment should set `CLAUDE_ACP_WEB_SEARCH_PROVIDER=tavily`
or `brave` with a key. A blocked/failed search surfaces a clear "unavailable" message (never a silent
empty). The tool call still flows through the client's normal `canUseTool` approval like any other tool.

### Running against a Managed-Agents backend (Form C)

The same agent can execute through a self-hosted **Managed Agents `/v1/sessions`** backend (e.g.
[`../managed-agents-api/`](../managed-agents-api/)) instead of the local Agent SDK — see
[`docs/managed-agents-and-acp.md`](docs/managed-agents-and-acp.md) and ADR-021
([`../docs/decisions/2026-06-30-form-c-mcp-scope.md`](../docs/decisions/2026-06-30-form-c-mcp-scope.md)).

1. Start the backend (it serves `:8787`, backed by a real local `claude`):
   ```sh
   cd ../managed-agents-api && bun install && bun run start
   ```
2. Point the agent at it via env, then launch as usual:

   | env | default | meaning |
   |---|---|---|
   | `CLAUDE_ACP_BACKEND` | `local` | set to `managed-agents` to use the MA backend |
   | `CLAUDE_ACP_MA_BASE_URL` | — | the MA backend base URL, e.g. `http://localhost:8787` (required for `managed-agents`) |
   | `CLAUDE_ACP_API_KEY` | `sk-acp` | `x-api-key` sent to the backend (no-op'd by the local impersonator) |
   | `CLAUDE_ACP_BETA` | `managed-agents-2026-04-01` | `anthropic-beta` header |

   ```sh
   CLAUDE_ACP_BACKEND=managed-agents CLAUDE_ACP_MA_BASE_URL=http://localhost:8787 bunx claude-acp
   ```
   Or in the editor config (Zed):
   ```jsonc
   { "agent_servers": { "claude-acp": { "command": "bunx", "args": ["claude-acp"],
       "env": { "CLAUDE_ACP_BACKEND": "managed-agents", "CLAUDE_ACP_MA_BASE_URL": "http://localhost:8787" } } } }
   ```

Tool permissions (`session/request_permission`) and the editor's **fs** capability (surfaced to the
agent as curated `editor_read_file`/`editor_write_file` custom tools) work over the MA backend; the
full stack (editor → ACP → adapter → managed-agents-api → real claude) is exercised by
[`scenarios/ma-e2e.mjs`](scenarios/ma-e2e.mjs) (`--live` for a real-claude run). `fork` and full
`loadSession` history replay are not supported on the MA backend; raw `mcpServers` are intentionally
not consumed (ADR-022).

**Enhanced clients** opt into the enrichment by reading `agentCapabilities._meta.claudeCode.enhanced`
and using the shipped reference helper:

```ts
import { decodeUsageMeta, summarizeTurn, decodeEventMeta, decodeEventNotification } from "claude-acp";

// On each usage_update frame → rich cost/cache/per-model the stock adapter drops:
const usage = decodeUsageMeta(frame);            // { final, total_cost_usd, perModel, … } | undefined
const line = summarizeTurn(framesThisTurn);      // "usage(final) … cost $0.0216 · standard/global · models: …"

// Surfaced events:
const ev = decodeEventMeta(frame);               // Tier-4 (on a chat chunk)
const ev3 = decodeEventNotification(notifParams);// Tier-3 (on a `_claude/event` notification)
```

The full enrichment contract is [`docs/meta-schema-reference.md`](docs/meta-schema-reference.md).

### Steering, setModel & forced interrupt (Phase E)

A `session/prompt` sent **while a turn is in flight is not rejected** — it is pushed onto the live
input and `claude` decides steer-vs-FIFO. Client guidance:

```ts
import { decodeSteered, isSteeredResponse } from "claude-acp";

// A prompt's PromptResponse may settle `cancelled` + steered when a follow-up superseded it:
const steered = decodeSteered(promptResponse); // { steered: true; byPromptUuid?; … } | undefined
```

- **The early prompt's outcome is unpredictable (B1):** the SAME action (a 2nd prompt while busy)
  settles the earlier prompt as `end_turn` (FIFO / atomic turn) OR `cancelled` + `_meta.claudeCode.steered`
  (merge / tool turn), depending on whether `claude` was mid-tool. Handle both. `stopReason` stays the
  standard `"cancelled"` (a neutral client sees a valid cancel); the steer nuance rides in `_meta`.
- **Merged usage (B2):** the merged interaction's usage is attributed to the superseding turn; the
  superseded turn reports no usage. A steered turn's `usage_update.used` dips-then-climbs (RC-7) — a
  display artifact; the merged total is correct.
- **setModel:** switch the model mid-session via the ACP `session/set_config_option` "model" config
  option (advertised via a `config_option_update` after the first prompt, if the client advertised
  `clientCapabilities.session.configOptions`). Takes effect on the NEXT turn.
- **Forced interrupt-and-redirect:** attach `_meta.claudeCode.interrupt: true` to a prompt to stop the
  current turn NOW (don't wait for a tool boundary) then run the new prompt — the interrupted turn
  settles a plain `cancelled` (NOT steered).

As-built architecture (the turn-state machine, gate split, orphan bookkeeping, wire contract):
[`docs/steering-setmodel-as-built.md`](docs/steering-setmodel-as-built.md).

## Neutral-client compatibility & drift

- **Neutral compatibility** is a hard invariant: every standard ACP field is correct on its own and
  all extras live only under `_meta.claudeCode` / the `_claude/event` notification. A client that
  strips all `_meta` still gets coherent, complete ACP — proven by `test/neutral-compat.test.ts`
  (every fixture frame stays valid standard ACP with `_meta` removed).
- **Upstream-tracking tax (forking).** The mapping is pinned to a `claude` build (the one the golden
  fixtures were captured on — `FIXTURE_CLAUDE_BUILD`). The agent detects the live build from
  `system:init` and logs a one-line **drift warning** to stderr when it differs. The **drift suite**
  is the golden test set: re-capture the corpus against a new build
  (`bun test/fixtures/capture.ts`) and run `bun test` — green means the mapping still holds; failures
  localize the drift. Budget ongoing re-verification per build. (Re-capture is a maintainer task: it
  drives the **stock** adapter in the git-ignored `refs/` RE checkout, so it isn't reproducible from a
  published package.)

## Development

Targets **Bun** — the product ships as a `bunx` package: `bunx claude-acp` executes the TypeScript
`bin` (`src/index.ts`) directly under Bun, no build step. The stdio smoke test spawns the agent on
Bun (the ship runtime); `tsc --noEmit` is type-check only.

```sh
bun install
bun test             # handshake smoke test (subprocess on Bun) + in-process unit/connection tests
bun run typecheck    # tsc --noEmit (also type-checks the test sources)
bun run lint
bun test/fixtures/capture.ts   # regenerate the golden fixture corpus (needs a logged-in claude)
```

Implementation status follows [`docs/plan.md`](docs/plan.md): **Stage 0 (scaffold + harness)**,
**Stage 1 (forked reducer mapping core + baseline parity)**, **Stage 2 (rich usage/cost via
`_meta.claudeCode.usage` + a reference helper)**, and **Stage 3 (events / tool-kinds / data-loss)**
are in — the deterministic reducer reproduces the stock adapter's ACP behavior on the golden
fixtures, recovers the usage/cost the stock drops, surfaces dropped `system` subtypes
(Tier-4 user-relevant ones as a gated chat line + `_meta.claudeCode.event`; Tier-3 as a
neutral-invisible `_claude/event` notification), turns `mirror_error` into a data-loss warning, and
maps `Bash rm/mv` → `delete`/`move` ToolKinds. `enhanced.usage` and `enhanced.events` are advertised
on. **Stage 8 (v1 release)** — neutral-client compat proof, the published reference helper, the
`claude` build-version drift guard, LICENSE/NOTICE (Apache-2.0 fork), and `bunx` packaging — is in.
v1 is feature-complete; Stages 3.1 + 3.2 (structured content) are in; v2 (governance / server) remains.

> Stage-3 scope: **structured content** (gap 11) is in. **Stage 3.1** (design A) passes the per-tool
> structured `tool_use_result` the stock flattens-and-drops through losslessly under
> `_meta.claudeCode.content`, with the flattened text kept as the neutral `content[]`/`rawOutput`
> floor. **Stage 3.2** then adds native ACP ContentBlocks so neutral clients render the
> ACP-expressible kinds: Read **image** → native `image` (parity fix), WebFetch page → native
> `resource` (enhancement; a documented field-level golden divergence), and Bash result ```console
> fencing; `rawOutput` is now the raw `tool_result.content` passed through (stock-faithful). **Two
> Stage-3.2 gaps are now closed:** **`is_error` fencing** (error tool-result text wrapped in plain ```
> fences, stock parity, precedence over the Bash ```console rendering — **real-wire verified** via a
> golden fixture captured from real claude 2.1.186) and **web-search → native `resource_link`** (each
> `web_search_result` `{title,url}` → a native ACP `resource_link`, an enhancement over the stock's
> flattened `${title} (${url})` text; unit-tested — shapes from the SDK types, a live capture didn't
> invoke web_search). Still deferred (no oracle/shape/
> fixture): document → `resource` — its structured data still rides under `_meta`. **v1.1 gap-5 subagent transparency** is in: a Task
> subagent's inner tool calls are tagged `_meta.claudeCode.subagent = {parentToolUseId, agentType,
> taskId}`, its completion surfaces as a `task_notification` event, and its prose rides in the Task
> result's `_meta.claudeCode.content` (Stage 3.1). **v1.1 gap-8 rewind/fork-by-message** is in (core):
> an ACP client can `session/fork` (whole-session) or **fork at a chosen message** via
> `_meta.claudeCode.rewind.{messageId}` (→ `forkSession({upToMessageId})`), plus `session/load` (history
> replay), `session/resume`, and **in-place rewind** (`session/resume` + `_meta.rewind` →
> `resumeSessionAt` conversation truncation); the ACP session id is unified with the SDK session id for
> cross-process reconnect. Deferred: file-state rewind only. See
> [`docs/gap-8-rewind-fork.md`](docs/gap-8-rewind-fork.md). The reference helper decodes usage, both
> event channels, structured content, and the subagent tag.

> **Shipped — long-lived per-session query** (extend `query()` to session granularity + record all
> message ids; the live `Query` handle + v2 server-mode foundation). The LOCAL backend now runs ONE
> long-lived `query()` per session drained by a streaming consumer; prompts push onto a `Pushable` and
> await their turn's settle; cancel via interrupt + a 30s backstop; in-place rewind via
> quiesce+recreation; `dispose()`→teardown-all on connection close. Managed-Agents keeps its per-turn
> model behind an `ExecutionBackend` seam. Phases A–D done (commits `2810205`, `f96b6f4`, `bbb5e92`,
> `dcb2912`). **Phase E shipped — steering + setModel** (in-flight steer/queue: a 2nd `session/prompt`
> while a turn is in flight is pushed onto the live input, not rejected — `claude` merges it mid-tool
> (the earlier turn settles wire `cancelled` + `_meta.claudeCode.steered`) or sequences it (FIFO);
> `setModel` via the ACP `session/set_config_option` "model" config option (late-advertised after the
> first init); forced interrupt-and-redirect via `_meta.claudeCode.interrupt`. `rewindFiles` +
> checkpointing remain deferred). Design + as-built:
> [`docs/long-lived-query-plan.md`](docs/long-lived-query-plan.md) (plan-of-record) +
> [`docs/long-lived-query-phase-c-cutover.md`](docs/long-lived-query-phase-c-cutover.md) (cutover
> design + review log) +
> [`docs/steering-setmodel-as-built.md`](docs/steering-setmodel-as-built.md) (Phase E as-built:
> the multi-turn turn-state machine, the gate split, the setModel source-of-truth, the orphan
> bookkeeping across steer/cancel/interrupt/recreation + the client-facing wire contract).

> Stage-1 scope notes (carried forward): the leading `available_commands_update` (a session-setup
> frame whose descriptions aren't on the SDK wire) and the PostToolUse hook-diff `tool_call_update`
> are not reproduced; SDK `stop_reason` values pass through un-mapped (fixtures settle `end_turn`).
> Known stock-parity deltas for tools NOT in the golden fixtures (the fork's `toolInfoFromToolUse`
> covers the common built-ins + a generic fallback): `Bash` empty-command title is `Bash` not
> `Terminal`; `Grep`/`Task`/`Agent` route through the generic fallback rather than their bespoke
> stock titles; `TodoWrite`/`Task*` emit a `think` tool_call instead of being folded into a `plan`.
> The permission-request **interleave ordering** (request fires between the consolidated
> `tool_call_update` and the `tool_result` update) is driven by the live SDK callback, not the pure
> reducer, and is not asserted by a test. Subagent-nesting fidelity, richer `stop_reason` mapping, the
> remaining tool titles, and `plan` surfacing are Stage 1.1 / Stage 3 follow-ups.

## Legal / handling

Build only on **public** surfaces: `@agentclientprotocol/sdk`, the public Claude Agent SDK, the
public ACP spec, and our *documented understanding* of the stream-json protocol. **Do not** vendor
or ship the extracted Anthropic binary source (that stays local in `../../refs/`). The official
adapter is Apache-2.0, so forking/extending it is clean; respect its license/notices if used.
