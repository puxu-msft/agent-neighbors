# Spec — enhanced ACP agent/server for Claude

Status: draft v0.1 (post-PoC). Audience: implementers. Builds on
[`overview-design.md`](overview-design.md), [`official-adapter-analysis.md`](official-adapter-analysis.md), the
validated [`../poc/RESULTS.md`](../poc/RESULTS.md), and the protocol foundations in
[`../../../exp/cc-internals/reports/`](../../../exp/cc-internals/reports).

## 1. Goals / non-goals

> **Scope (decided):** **v1 = "the faithful adapter"** — a *forked* stdio agent with fidelity
> (rich usage/cost + low-risk gaps) + a reference helper. Governance, telemetry/audit, the shim,
> server mode, and the Managed-Agents/Local-MA drivers are **v2** (a separate operator product). See
> [`overview-plan.md`](overview-plan.md#mvp-cut-decided). This spec describes the full system; each section is tagged
> **[v1]** / **[v2]**.

**Goals**
- **[v1]** A fully ACP-compliant Claude agent that is **strictly more faithful** than the stock
  adapter (recovers the local-recoverable dropped classes — see
  [`official-adapter-analysis.md`](official-adapter-analysis.md), not a fixed "12").
- **[v2]** Adds **operator capabilities** (telemetry, cost/budget, permission policy, audit, redaction).
- **[v1]** **Graceful degradation**: a neutral ACP client (Zed, etc.) sees correct, standard ACP; an
  *enhanced* client opts into extras via `_meta.claudeCode` + a shipped reference helper.
- **[v1]** Front-end: **agent** (stdio). **[v2]** **server** (ACP-over-WebSocket, multi-session).
- **[v1]** Build by **forking** the stock mapping core (the only way to fix native fields like cost).
  **[v2]** Optional **Form-B shim** for below-SDK depth.

**Non-goals**
- Not a new protocol: we ride ACP + its `_meta` extension mechanism, never break neutral clients.
- Not bypassing Anthropic safety/permissions; governance is **operator-side** policy over agents you run.
- Not shipping extracted binary source (build on public SDK + public ACP SDK + documented protocol).
- **No premature abstraction**: v1 is **Local-SDK concrete**; the `Driver` interface is derived from a
  2nd backend when one is actually built, not designed up front.

## 2. Architecture

```
            ┌───────────────────────── enhanced engine ─────────────────────────┐
ACP client →│ front-end:  agent (stdio NDJSON)  |  server (WS/HTTP, multi-session)│
            │ ── inbound:  ACP → SDK (promptToClaude+)                            │
            │ ── driver:   @anthropic-ai/claude-agent-sdk  ──▶ [Form-B shim?] ──▶ claude binary
            │ ── outbound: SDK → ACP (enriched mapping)                           │
            │ ── middleware pipeline (ordered, pluggable):                        │
            │      governance(permission, budget) · redaction · telemetry · audit │
            └───────────────────────────────────────────────────────────────────┘
```

- **Engine** is transport-agnostic. `agent`/`server` are thin front-ends that hand an ACP
  `Connection` to the engine.
- **Mapping**: extend the stock `toAcpNotifications`/`runConsumer` (fork) — OR consume the raw SDK
  stream (`emitRawSDKMessages`, proven in PoC) and map ourselves. v1: **fork** (most control, keeps
  ACP semantics the editor already understands).
- **Middleware**: a small ordered pipeline that sees every inbound/outbound frame + control
  callback; stages can observe, mutate, inject, deny. (Generalizes `proto-sniff`.)
- **Form-B shim**: optional; when configured, the engine sets `CLAUDE_CODE_EXECUTABLE` to our
  stream-json tap for below-SDK depth + governance of even non-SDK internals.
- **Pluggable `Driver`**: the turn backend is one swappable module — **Local-SDK** (default, →binary,
  optional shim), **Managed-Agents** cloud (Form C), or **Local-MA** (`claude-remote-3rd/sessions`). Everything
  above the driver (mapping, middleware, sinks) is driver-agnostic. See
  [`overview-design.md`](overview-design.md#backend-drivers-pluggable--and-where-managed-agents-fits).
- **Modularity is a requirement, not a nicety** — `Frontend`/`Driver`/`Mapper`/`Middleware`/`Sink`
  are interfaces; one mapping handler per message type (no mega-switch); a pure deterministic mapping
  core replayable against `proto-sniff --jsonl` captures; built-in structured tracing. Rationale:
  correctness-checking, debugging, observability, extensibility (see `overview-design.md` §Modularity).

### 2a. Cross-cutting concerns (named, because they don't fit the linear pipe)
- **Cancellation/interrupt** — one model spanning Frontend (`session/cancel`), Middleware (budget
  breach → `interrupt`), Driver (turn `AbortSignal`), and the permission round-trip (`cancelled`
  outcome). Defined once; threaded, not re-invented per layer.
- **Error taxonomy** — a table mapping each source (ACP error, SDK error, MA HTTP, shim
  version-drift, governance denial) → an ACP error code + optional `_meta.claudeCode.error{kind}`.
  No ad-hoc throws.
- **`SessionStore` seam** — owns per-session state (the reducer state: dedup buffer, usage
  accumulator, `messageIdToUuid`, tool correlation; plus `session/load|resume|fork` history). A
  first-class seam, not "lives in the engine" — load-bearing for rewind/fork and (v2) server mode.
- **[v2] Backpressure** — per-tenant WS send buffers + subprocess fan-out ceiling (server mode).


## 3. Capability negotiation

In `initialize` response, augment `agentCapabilities._meta.claudeCode`:
```jsonc
{ "enhanced": {
    "version": 3,             // integer; +1 on any additive _meta.claudeCode change
    "usage": true,        // rich usage/cost via usage_update._meta
    "events": true,       // dropped system subtypes surfaced
    "subagent": true,     // Task/subagent transparency
    "rewind": true,       // session/fork accepts _meta.claudeCode.rewind (gap 8)
    "governance": true,   // server/operator policy active
    "audit": true,
    "rawSdk": true        // _claude/sdkMessage opt-in available
} }
```
Clients that don't read `_meta` ignore it; enhanced clients gate UI on these flags. The engine MUST
function fully if the client advertises no enhanced capability (pure ACP path).

## 4. `_meta` extension schema

> Full encoding strategy + the loss/trade-off account: [`enrichment-encoding.md`](enrichment-encoding.md)
> (the 6-tier rule for projecting rich Claude info onto ACP).

**ACP gives three sanctioned, opt-in extension axes** (overview: *"Add custom data using `_meta`
fields"*, *"Create custom methods by prefixing their name with underscore (`_`)"*, *"Advertise
custom capabilities during initialization"*; ACP reuses MCP's JSON conventions):
1. **`_meta` sidecar** — an open object for arbitrary custom keys, attachable to messages
   (capabilities, `session/update`, `tool_call`, `usage_update`, `request_permission`, …). Receivers
   ignore unknown keys → carries *optional rich info only interested clients read*. (Empirically
   confirmed: our PoC received `agentCapabilities._meta.claudeCode.promptQueueing`, and the stock
   adapter already uses `_meta._claude/origin`, `_meta._claude/rateLimit`, `_meta.terminal_info`.)
   Namespacing (per ACP/MCP): use a single vendor-namespaced root object `_meta.claudeCode` (ACP's
   nested-vendor form); avoid the reserved keys `traceparent`/`tracestate`/`baggage`; additive +
   versioned. Consumer = a shipped **typed reference helper** (decided), so the schema has a concrete
   reader and isn't write-only.
2. **Custom methods/notifications** — `_`-prefixed JSON-RPC methods (e.g. the stock
   `_claude/sdkMessage` raw feed) for whole new messages a neutral client never invokes.
3. **Custom capabilities in `initialize`** — advertise availability so only interested clients opt
   in (§3).

So the `_meta.claudeCode.*` plan below is the *intended* ACP extension mechanism, not a workaround:
neutral clients ignore it; enhanced clients self-select.

**Namespace:** a single vendor-namespaced root object **`_meta.claudeCode`** (ACP's nested-vendor
form, like its `"zed.dev": {…}` example). This is *our* namespace — it does **not** "align with" the
stock adapter's slash-style keys (`_claude/origin`, `_claude/rateLimit`); we *read* those but our
additions live under `_meta.claudeCode`. **Reserved root `_meta` keys** (`traceparent`, `tracestate`,
`baggage`) are off-limits. Rules: additive only; versioned by `enhanced.version`; every payload
optional and ignorable. Core shapes:

- **Rich usage** on `usage_update` — **split by availability** (mid-stream `usage_update` knows only
  token counts; the rest is turn-final, on the last `usage_update`/prompt response):
  ```jsonc
  "_meta": { "claudeCode": { "usage": {
    "final": false,                                  // false = mid-stream (tokens only)
    "model": "claude-opus-4-8",
    "input_tokens": 32804, "output_tokens": 10,
    "cache_read_input_tokens": 0, "cache_creation_input_tokens": 43051,
    // --- the following are TURN-FINAL only (final:true) ---
    "total_cost_usd": 0.433,
    "service_tier": "standard", "inference_geo": "global",
    "perModel": { "<model>": { "...": "..." } }      // from result.modelUsage
  } } }
  ```
  (The *turn-total* cache split already reaches neutral clients via the `session/prompt` response
  `usage`; what's recovered here is the streaming breakdown + per-model + ungated/incremental cost.)
- **Surfaced events** (dropped subtypes) as their own notification with
  `_meta.claudeCode.event = { kind: "api_retry"|"notification"|"plugin_install"|"rate_limit"|
  "hook_started"|"hook_response"|"task_*"|"model_refusal_fallback"|"mirror_error", data: {...} }`.
  User-relevant ones (notification, mirror_error, rate_limit) ALSO emit an `agent_message_chunk` so
  neutral clients see them.
- **Subagent transparency** (v1.1 gap 5): tool_call/tool_call_update that originate inside a Task
  subagent (`parent_tool_use_id≠null`) are tagged `_meta.claudeCode.subagent = { parentToolUseId,
  agentType, taskId }` so a client can attribute them to the parent Task. The subagent's prose is
  NOT a separate frame: no streamed child text/thinking was observed on the wire (it is delivered
  inside the Task `tool_result` under `_meta.claudeCode.content`, Stage 3.1); the stream path drops
  any streamed subagent prose defensively (so it can't leak as a top-level chunk) — revisit nesting
  only if a future capture shows streamed subagent text. Task completion/usage is surfaced as a
  Tier-3 `task_notification` `_claude/event`.
- **Governance decisions**: on `request_permission`/auto-decisions, `_meta.claudeCode.policy =
  { rule, decision, reason }` for audit visibility.

## 5. Fidelity features (recover the 12 gaps)

| # | Gap (stock drops) | Enhanced behavior |
|---|---|---|
| 1 | per-model usage | forward `result.modelUsage` → `usage._meta.perModel` |
| 2 | cache-token detail | full cache_creation/cache_read in `usage._meta` (PoC-confirmed fields) |
| 3 | cost only turn-end & gated | incremental cost from stream usage; always emit at result; ungate |
| 4 | dropped `system` subtypes | surface per §4 (`_meta.claudeCode.event` + chunk where relevant) |
| 5 | subagent prose dropped | tag subagent tool-calls `_meta.claudeCode.subagent`; prose via the Task result (3.1); completion via `task_notification` event (per §4) |
| 6 | `rate_limit_event` opaque/gated | always surface as event + chunk |
| 7 | `mirror_error` swallowed | client-visible warning (potential data loss) |
| 8 | rewind/fork-by-message unexposed | expose `messageIdToUuid`; support `session/fork`/rewind by message id |
| 9 | `prompt_suggestion`/`auth_status` dropped | surface suggestions via `_meta`; auth status as event |
| 10 | no `delete`/`move` ToolKind | map `rm`/`mv`/delete-edits → `delete`/`move` |
| 11 | content blocks flattened | structured content for search_result/document/web results, not one-line text |
| 12 | no telemetry stream | §7 telemetry sink |

## 6. Governance  **[v2]**

> Config-safety rule: split config into **client-overridable** (model, effort) vs
> **operator-locked** (policy, budget, audit, redaction, shim). Per-session `_meta.claudeCode.options`
> may touch only the former — the stock adapter lets a whole SDK `Options` (incl. `env`/`hooks`/
> `mcpServers`) through per session, which under governance is a **privilege-escalation footgun** (a
> tenant weakening its own policy); whitelist/disable it. Redaction MUST run **before** any persistent
> sink (fail-closed for audit).

- **Permission policy** (over `can_use_tool` → `request_permission`): a pluggable policy evaluated
  before/around the client prompt. Capabilities:
  - allow/deny by tool + matcher (e.g. `Bash(npm test:*)`, path allowlist, deny network tools);
  - **secret/arg scrubbing** of tool input (rewrite `updatedInput`);
  - offer the **missing `reject_always`** option;
  - auto-decide (skip client prompt) per policy, or annotate the client prompt with policy advice.
  - In **server mode**, policy is centralized across sessions/tenants.
- **Budget/quota**: accumulate `result.total_cost_usd` per session/user; on breach →
  `interrupt` + deny further `session/prompt` with a typed error; expose remaining budget via `_meta`.
- **Redaction/DLP**: scrub secrets/PII from tool I/O (and optionally prompt text inbound) via
  configurable matchers, before audit/telemetry and before leaving the process.

## 7. Telemetry & audit  **[v2]**

- **Telemetry sink** (pluggable: file / OTEL / HTTP): per-turn record `{sessionId, model, ttft_ms,
  duration_ms, num_turns, tokens{...}, cost_usd, tools:{name:count}, retries, stopReason}` derived
  from `result` + stream. Reuse OTEL names from the binary where sensible
  (`claude_code.token.usage`, `claude_code.active_time`, …).
- **Audit log** (append-only, optionally hash-chained): every prompt, tool_call+input, tool_result,
  permission decision, at the wire. Redaction applied first. Independent of the editor.

## 8. Server mode (ACP-over-WebSocket)  **[v2 — SHIPPED 2026-07-07; design doc [`ws-http-server/design.md`](ws-http-server/design.md)]**

- Long-lived process exposing ACP over WS/HTTP (ACP's documented remote transport).
- **Session pool**: many concurrent Claude sessions (each its own SDK `query`), keyed by ACP
  `sessionId`; lifecycle `new/load/resume/fork/close/delete`.
- **Auth/multi-tenancy**: bearer/token per connection; tenant → policy/budget/audit scope.
- **Isolation**: per-session cwd + `CLAUDE_CONFIG_DIR` + intercom namespace; resource caps.
- Same engine + middleware as agent mode; only the front-end transport differs.

## 9. Configuration

Layered (env < file < per-session `_meta`):
- `CLAUDE_ACP_MODE = agent|server`, `CLAUDE_ACP_PORT` (server).
- `CLAUDE_ACP_SHIM = on|off` (Form B), `CLAUDE_CODE_EXECUTABLE` (real binary).
- `CLAUDE_ACP_POLICY` (path to permission/budget policy), `CLAUDE_ACP_AUDIT` (sink),
  `CLAUDE_ACP_TELEMETRY` (sink), `CLAUDE_ACP_REDACT` (matchers).
- Pass-through to SDK: model/effort/agent/systemPrompt/mcpServers/hooks via `_meta.claudeCode.options`.

## 10. Compatibility & versioning

- **ACP**: target `protocol/v1`; degrade to plain ACP when enhanced caps absent. Never emit a
  non-`_meta` field a neutral client could choke on.
- **Stock adapter**: if forking, pin a known-good version; track upstream (Apache-2.0) and re-verify
  the mapping each bump. If wrapping via `emitRawSDKMessages`, depend only on that stable-ish hatch.
- **stream-json (Form B)**: version-fragile; gate shim features behind a detected build version;
  fail open (passthrough) on unknown frames.

## 11. Security / trust / legal

- Engine sees plaintext (prompts, tool I/O, secrets in results) → treat logs as secrets; redaction
  before any sink; opt-in raw feeds only.
- Operator-side governance only; do not defeat Anthropic safety.
- Build on public SDKs + documented protocol; do not vendor extracted Anthropic source.

## 12. Testing

- **Unit**: mapping (SDK message → ACP), `_meta` shapes, policy decisions, budget math, redaction.
- **Golden/contract**: feed recorded SDK message streams (capture via `proto-sniff --jsonl`) →
  assert ACP output (incl `_meta`). Fixtures from real captures.
- **E2E**: minimal ACP client (`poc/acp-client.mjs` grown up) drives the agent against a real
  (isolated-namespace) `claude`; assert fidelity + governance.
- **Compat**: run under a neutral ACP client (Zed) — must work with zero `_meta` awareness.
- **Drift**: re-run golden + PoC against each new `claude` build.
