# Design — enhanced ACP agent/server for Claude

Goal: a **fully-featured** ACP agent for Claude that beats the official adapter on fidelity
(surfaces the 12 dropped classes — see [`official-adapter-analysis.md`](official-adapter-analysis.md))
and adds **operator-grade** capabilities (telemetry, cost, governance, audit), while staying
**ACP-compatible** for neutral clients. Two deployment forms; a recommended hybrid; plus the
agent-vs-server axis.

## Two delivery forms

### Form A — drop-in enriched ACP agent (editor-facing enrichment)

A `claude-agent-acp`-compatible executable (same stdio ACP contract) that the editor configures as
its Claude agent. Built by **forking/extending** the official adapter (Apache-2.0; it exports
`runAcp`/`ClaudeAcpAgent`/`toAcpNotifications` as a library). It fills the lossy gaps and rides
`_meta` for Claude-specific extras (neutral clients ignore them; enhanced clients light up).

- **Pros:** the editor/ACP client *sees* the richer stream; portable; one process; clean license.
- **Cons:** bounded by what the **Agent SDK** exposes (the SDK still abstracts a little); enrichment
  must be ACP-expressible (or `_meta`).

### Form B — invisible `CLAUDE_CODE_EXECUTABLE` shim (sub-adapter capture/governance)

A stdio wrapper around the `claude` binary (our `proto-sniff`/`cli-proxy` lineage), inserted via
`CLAUDE_CODE_EXECUTABLE`. The editor still talks to the *stock* adapter; we sit on the stream-json
**underneath** it.

- **Pros:** sees **everything** — even what the SDK abstracts (raw control plane, every `system`
  subtype, hook_callback, tengu); zero ACP changes; can enforce policy below the adapter.
- **Cons:** enrichment goes to **our** side-channel (telemetry/audit/governance), not into the
  editor's ACP view; must tolerate stream-json version drift.

### Recommended: hybrid (A ∘ B)

A thin **fork (A)** for editor-facing fidelity, whose own `CLAUDE_CODE_EXECUTABLE` points at our
**shim (B)** for the deepest data + a uniform governance/telemetry sink. The official code makes both
low-friction (library exports + `CLAUDE_CODE_EXECUTABLE` + `emitRawSDKMessages` + `_meta`). Start
with A using `emitRawSDKMessages` (the sanctioned raw feed) so we don't even need B for v1 fidelity;
add B when we need below-SDK depth or to govern a *stock* adapter we don't control.

## Agent vs server (the deployment axis)

ACP runs **local** (stdio subprocess of the editor) or **remote** (HTTP/WebSocket). Two shapes:

- **Agent (stdio):** one process per editor; the default ACP local mode. Form A/B as above.
- **Server (WS/HTTP):** a long-lived multi-session, possibly multi-client **ACP-over-WebSocket**
  endpoint. Editors (or a fleet supervisor — cf. neighbors) connect remotely; the server manages a
  pool of Claude sessions, centralizes cost/budget/governance/audit, and can fan out. This is where
  "server" (vs "agent") earns its name: shared policy, shared telemetry, multi-tenant.

The core (ACP↔Claude translation + enrichment) is transport-agnostic; `agent` and `server` are two
front-ends over the same engine.

## What "enhanced" means — feature set

Grouped; each maps to a gap or a new operator capability.

### Fidelity (recover the 12 dropped classes)
- **Rich usage/cost** via `usage_update._meta.claudeCode.usage`: per-model breakdown, cache
  read/creation tokens, incremental (not just turn-end) cost, `total_cost_usd`.
- **Surface dropped `system` subtypes**: `api_retry`, `notification`, `plugin_install`,
  `rate_limit_event`, hook lifecycle (`hook_started/progress/response`), `task_*`,
  `model_refusal_fallback` → `agent_message_chunk` (when user-relevant) and/or
  `_meta.claudeCode.event`.
- **Subagent (Task) transparency**: surface child reasoning/output (nested tool_call content or
  `_meta.claudeCode.subagent`), not just the parent tool_call.
- **`mirror_error` / data-loss** → a real client-visible warning.
- **ToolKind correctness**: emit `delete`/`move`; structured content for search/fetch/document.
- **Rewind/fork-by-message**: expose the plumbed `messageIdToUuid` mapping.

### Operator capabilities (our position enables)
- **Telemetry sink**: structured per-turn metrics (cost, tokens, ttft, tool counts, retries) to a
  pluggable exporter (file/OTEL/HTTP). Centralized in server mode.
- **Budget/quota governance**: per-session/user cost caps from accumulated `total_cost_usd` →
  `interrupt` (or deny further turns) on breach.
- **Tool-permission policy**: a central policy layer over `can_use_tool`/`request_permission`
  (allowlists, path sandboxing, secret-scrub of tool input, deny network) independent of the
  client's choices — and it can offer the missing `reject_always`.
- **Audit log**: tamper-evident transcript (prompts, tool calls + inputs, results, decisions) at the
  wire, independent of the editor.
- **Redaction / DLP**: scrub secrets/PII from tool I/O and (optionally) prompts.

### Capability negotiation
Advertise `agentCapabilities._meta.claudeCode.enhanced = { usage, events, subagent, governance,
audit, version }` in `initialize` so enhanced clients opt in; everything degrades gracefully to
plain ACP.

## Engine shape (transport-agnostic core)

```
                 ┌────────────────── enhanced engine ──────────────────┐
ACP front-end ──▶│ ACP↔Claude translate (fork of official mapping)      │
(stdio | WS)     │   + enrichment (fill gaps, _meta)                    │──▶ Claude Agent SDK ──▶ [shim?] ──▶ claude binary
                 │   + governance (permission/budget policy)            │
                 │   + telemetry/audit (sinks)                          │
                 └─────────────────────────────────────────────────────┘
```

- **Front-end**: `agent` (stdio NDJSON, like stock) or `server` (ACP-over-WS).
- **Translate**: reuse/extend the official `toAcpNotifications` mapping (or our own off
  `emitRawSDKMessages`).
- **Enrichment / governance / telemetry**: middleware stages over the bidirectional message stream
  — the same conceptual pipeline as `proto-sniff`, now productized.
- **Driver**: the Claude Agent SDK; optionally with a `CLAUDE_CODE_EXECUTABLE` shim (Form B) for
  below-SDK depth.

## Open design questions (resolve during spec)
- v1 fidelity source: `emitRawSDKMessages` (simplest, SDK-bounded) vs a Form-B shim (deepest)?
- `_meta` schema/namespace stability (`_meta.claudeCode.*`) and a typed client helper.
- Server-mode auth/multi-tenancy and session isolation.
- How much to *fork* vs *wrap* the official adapter (track upstream vs own the mapping).
