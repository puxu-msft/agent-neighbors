# Managed Agents and ACP — the hosted/remote backend path

> **STATUS (2026-06-30): Form C is IMPLEMENTED and proven end-to-end.** The MA-backed ACP driver
> ships in [`../src/driver/managed-agents.ts`](../src/driver/managed-agents.ts) (selected via
> `CLAUDE_ACP_BACKEND=managed-agents`); the permission control plane it depends on is the
> `requires_action` machine in [`../../managed-agents-api/cloud-driver/session.ts`](../../managed-agents-api/cloud-driver/session.ts).
> The full 3-deep stack (editor → ACP → adapter → managed-agents-api → real claude) is verified by
> [`../scenarios/ma-e2e.mjs`](../scenarios/ma-e2e.mjs), including the tool-permission round-trip and
> (backend + adapter halves) client-implemented custom tools. The analysis below is preserved as the
> design rationale.
>
> **Known limitations:** `loadSession`/history replay over the MA backend is best-effort — `getSessionMessages`
> returns raw MA events, which `replaySessionHistory` currently maps to an *empty* replay (no crash); `fork`
> throws (no MA primitive); `agent.thinking` text has no MA-spec carrier; deny-resume is fake-verified (allow
> is live-proven). The ACP client's **fs** capability is wired end-to-end as `editor_read_file`/`editor_write_file`
> client tools (live-proven: real claude calls them, routed back over ACP to the editor's filesystem). The ACP
> client's declared **`mcpServers`** configs are deliberately **NOT** consumed (no `--mcp-config` passthrough, no
> adapter-side MCP-client bridge) — capabilities reach the agent only as curated, named tool wrappers, never raw
> MCP-server enumeration. See [`../../docs/decisions/2026-06-30-form-c-mcp-scope.md`](../../docs/decisions/2026-06-30-form-c-mcp-scope.md) ADR-022.

> Architecture/protocol analysis (not reverse-engineering). Where **Cloud Managed Agents** (Anthropic's
> hosted `/v1/sessions` wire) sits relative to **ACP** and to this project, and how the two relate.
> Companion to [`../../../exp/cc-internals/reports/acp-relationship.md`](../../../exp/cc-internals/reports/acp-relationship.md)
> (ACP ↔ local stream-json) — this doc adds the **third edge: ACP ↔ Managed Agents**. MA facts are from
> the extracted `/claude-api` docs (`refs/claude-code-2.1.175/managed-agents-docs/`, local-only) and a
> working local MA backend in [`../../managed-agents-api/`](../../managed-agents-api/) that the official
> SDK drives end-to-end.

## TL;DR

- This project drives **local** Claude: editor → ACP → adapter → Agent SDK → `claude` binary
  (stream-json). **Managed Agents** is the **hosted/remote sibling** of that bottom layer — Anthropic
  runs the agent loop + a sandboxed container in the cloud, and you drive it as a client over
  **HTTP + SSE** (`/v1/sessions`, `…/events`).
- **ACP and Managed Agents are parallel designs at the same layer** (a *session + streaming-events*
  client↔agent protocol) and are **near-isomorphic** — even more so than ACP↔stream-json, because both
  have an explicit `Session` object and a remote (HTTP) transport. But neither speaks the other: ACP is
  the open, vendor-neutral, editor-facing standard; MA is Anthropic's closed, hosted-agent **product
  API** with cloud-infra primitives ACP has no concept of.
- For this project that means a **third backend path**: a `claude-acp` agent that, instead of (or
  besides) spawning a local binary, drives a Managed Agents session (`client.beta.sessions.*`). And
  because [`../../managed-agents-api/`](../../managed-agents-api/) is a local server that *speaks the MA
  wire but executes via local stream-json*, the whole stack can be stood up on one machine, three
  protocols deep.

## Three layers, one spine

```
ACP              open · vendor-neutral · editor↔agent · JSON-RPC/stdio (local) or HTTP/WS (remote)
                 └ the portable, outermost seam — same for Gemini CLI and any ACP agent
Managed Agents   Anthropic-proprietary · client↔hosted-cloud · HTTP + SSE · /v1/sessions
                 └ remote, loop+sandbox hosted by Anthropic, with environments/vaults/memory/deployments
stream-json      Anthropic-proprietary · SDK↔binary · stdio · richest, version-unstable
                 └ the innermost, drives a LOCAL agent loop (this project's current target)
```

`stream-json` and `Managed Agents` are **the same vendor, two deployments**: local-loop-on-your-box vs
hosted-loop-in-cloud. ACP-remote (HTTP/WS) and MA (HTTP/SSE) sit at the **same transport altitude** —
the closest pairing of the three — differing only as *open standard* vs *proprietary product API*.

## ACP ↔ Managed Agents concept map

| Concept | ACP | Managed Agents |
|---|---|---|
| handshake / capabilities | `initialize` | (implicit; `anthropic-beta: managed-agents-2026-04-01` header + agent config) |
| new / resume session | `session/new` · `session/load` | `POST /v1/sessions` (`session_…`) · `GET /v1/sessions/{id}` + `…/events` replay |
| send a turn | `session/prompt {prompt: ContentBlock[]}` | `POST …/events {type:"user.message", content:[blocks]}` |
| streaming assistant text | `session/update: agent_message_chunk` | SSE `agent.message` |
| thinking | `agent_thought_chunk` | `agent.thinking` |
| plan | `session/update: plan` | (no first-class plan event; via tools/system) |
| tool announced | `tool_call {kind, status:pending}` | `agent.tool_use` (+ `agent.mcp_tool_use`) |
| tool progress / result | `tool_call_update {status, content[]}` | `agent.tool_result` (+ `agent.mcp_tool_result`) |
| **permission gate** | `session/request_permission {toolCall, options[]}` → `selected`/`cancelled` | `always_ask` → session **idle `requires_action`** → client `user.tool_confirmation` |
| client-implemented tool | MCP / custom tool round-trip | `agent.custom_tool_use` → idle → `user.custom_tool_result` |
| cancel | `session/cancel` → stopReason `cancelled` | `user.interrupt` → `session.status_idle` |
| **turn end** | resp `stopReason ∈ {end_turn, max_tokens, max_turn_requests, refusal, cancelled}` | `session.status_idle.stop_reason ∈ {end_turn, requires_action, retries_exhausted}` |
| usage / cost | `session/update: usage_update {used, size, cost?{amount,currency}}` | `span.model_request_end.model_usage` (input/output/**cache** tokens, per-model) + session `usage` |
| run lifecycle | (prompt resp / updates) | explicit `session.status_running` / `_idle` / `_rescheduled` / `_terminated`, `session.error` |
| file read/write | `fs/read_text_file` · `fs/write_text_file` | runs **inside the hosted sandbox** (no client fs round-trip) |
| terminal | `terminal/*` | `bash` tool inside the sandbox |
| slash commands | `available_commands_update` | (agent `skills` / `tools` config) |

Deepest convergences: **both use `end_turn`** for a normal turn end; the **permission gate** is the
same shape (`request_permission` ≈ `requires_action` + `tool_confirmation`); and both reuse
Anthropic/MCP content-block JSON.

**MA `stop_reason` → ACP mapping (resolving the `turn end` row).** MA's idle reasons are *not* all
ACP turn-ends — a Form-C adapter maps them as: `end_turn` → ACP `end_turn` (real turn end);
**`requires_action` → NOT a stopReason** — it's the permission/custom-tool *pause*, so the adapter
issues `session/request_permission` (or the custom-tool round-trip) and the ACP prompt **stays open**
(the turn resumes on `user.tool_confirmation`); `retries_exhausted` → ACP `max_turn_requests` (or
`internalError` if surfaced as a hard error). So MA's `requires_action` lands on the *permission*
row, and only `end_turn`/`retries_exhausted` are genuine ACP turn-terminators.

(Pinning MA's `stop_reason` to the object `{type:"end_turn"}` — *not*
the bare string the binary emits — was a real fidelity point in the `claude-remote-3rd/managed-agents-api` backend; it
lands exactly on ACP's `end_turn`.)

## What's genuinely different (not just transport)

1. **Who hosts the agent.** ACP-local: the editor spawns the agent as a subprocess on your machine.
   MA: **Anthropic hosts** the loop + a per-session sandbox container; the client never runs the agent.
2. **Cloud-infra primitives MA has and ACP doesn't.** `environment` (swappable sandbox — incl.
   `self_hosted`: *your* worker long-polls the work queue), `vault` (managed credentials),
   `memory_store` (cross-session memory), `deployment` (cron-scheduled sessions). ACP is "one
   conversation wire"; MA is "hosted agent as a service."
3. **Open vs proprietary / stability.** ACP is public `protocol/v1`, cross-vendor. MA is beta,
   Anthropic-only, version-drifting (same caveat as stream-json).

## Why this matters for `claude-acp` — a third backend, and the full local stack

This project's value prop is **fidelity + operator-grade enrichment** over the lossy official adapter
(see [`overview-design.md`](overview-design.md), [`official-adapter-analysis.md`](official-adapter-analysis.md)). Managed
Agents opens two new directions:

### Form C — MA-backed ACP agent (hosted execution)

A `claude-acp` agent whose backend is a **Managed Agents session** instead of a local binary: ACP
`session/prompt` → `sessions.events.send(user.message)`; MA SSE → ACP `session/update`;
`requires_action`/`tool_confirmation` → `request_permission`; `interrupt` → `session/cancel`;
`status_idle.stop_reason` → ACP `stopReason`. The concept map above *is* the adapter.

- **Gains** ACP can't otherwise reach locally: hosted sandbox isolation, `vault`/`memory_store`,
  cron `deployment`s, `self_hosted` environments — surface these to enhanced clients via `_meta`.
- **Fidelity is actually easier here than over the SDK**: MA already emits structured
  `span.model_request_end.model_usage` (cache tokens, per-model) and explicit `session.status_*`
  lifecycle as first-class events — much of the **dropped richness** the SDK abstracts (see
  [`official-adapter-analysis.md`](official-adapter-analysis.md), a re-derived list, not a fixed "12")
  is native on the MA wire. The enrichment job shifts from *recovering* dropped data to *mapping*
  rich data into ACP + `_meta`.
- **Cost:** remote, proprietary, beta, version-fragile; per-turn billing draws your org limits.

### The three-layer local stack (via `claude-remote-3rd/managed-agents-api`)

[`../../managed-agents-api/`](../../managed-agents-api/) is a local server that speaks the **MA wire**
(`/v1/sessions` + SSE, validated against the official SDK) but **executes via local `claude`
stream-json**. So Form C can run entirely offline-of-Anthropic-cloud:

```
Editor (ACP client)
   ⇅  ACP / JSON-RPC stdio                 ← portable, stable
claude-acp agent  (Form C: MA-backed)
   ⇅  /v1/sessions + SSE  (baseURL→local)  ← Managed Agents wire (this doc)
claude-remote-3rd/managed-agents-api backend
   ⇅  stream-json + control                ← proprietary, richest  (exp/cc-internals)
claude binary
```

This is the literal "three protocols stacked." It's useful as: a **test/mocking substrate** (drive an
ACP agent against a deterministic local MA backend, no cloud cost), a **governance seam** at the MA
altitude (sit between an MA client and execution — exactly what the `claude-remote-3rd/managed-agents-api` server is), or
a path to **swap local↔cloud execution** behind one ACP face by repointing `baseURL`.

## Three interception altitudes (extends `acp-relationship.md`'s two)

`acp-relationship.md` framed two seams (ACP for portability, stream-json for Claude depth). MA adds a
**third, middle seam**:

- **ACP** — cross-vendor governance/portability (same seam for any ACP agent).
- **Managed Agents `/v1/sessions`** — Claude-hosted-fleet governance: session lifecycle, per-model
  usage/cost, custom-tool and permission (`requires_action`) gating, **without** the binary's
  version-fragility. The `claude-remote-3rd/managed-agents-api` server *is* an example of sitting on this seam.
- **stream-json** — deepest Claude-internal telemetry (38 `system` subtypes, `hook_callback`, tengu,
  `total_cost_usd`); most fragile.

Rule of thumb: **portable/cross-vendor → ACP; hosted-fleet + structured cost/lifecycle → Managed
Agents; last-mile Claude-internal depth → stream-json.** Permission-gating is doable at all three.

## Cross-references

- [`../../../exp/cc-internals/reports/acp-relationship.md`](../../../exp/cc-internals/reports/acp-relationship.md)
  — ACP ↔ stream-json (the local-binary edge; concept map + stacking).
- [`../../managed-agents-api/`](../../managed-agents-api/) — working local MA backend (official-SDK
  validated) + [`reverse-engineering/managed-agents-third-party-server.md`](../../managed-agents-api/reverse-engineering/managed-agents-third-party-server.md)
  (the four third-party-server roles; MA endpoints/events/auth).
- [`overview-design.md`](overview-design.md) — the Form A / Form B / hybrid framing this extends with Form C.
- MA wire source of truth: `refs/claude-code-2.1.175/managed-agents-docs/MA-*.md` (local-only).

> Both moving targets: ACP is `protocol/v1`; the MA wire is beta and version-drifting. Re-verify
> against the official SDK / live API before depending on exact fields.
