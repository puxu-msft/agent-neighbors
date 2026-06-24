# ACP (Agent Client Protocol) vs the Claude Agent-SDK ↔ binary protocol

> Part of `exp/cc-internals/`. Empirical grep evidence is from the locally extracted build
> (`refs/claude-code-2.1.92/` — **dir mislabeled; content is 2.1.175**, local-only/gitignored).
> ACP facts are from the official spec (sources at the end), not memory.

How the **Agent Client Protocol** relates to the proprietary stream-json protocol we reverse-engineered
in [`agent-sdk-protocol.md`](agent-sdk-protocol.md).

## TL;DR

- **ACP** (Zed's *Agent Client Protocol*, agentclientprotocol.com) is an **open, vendor-neutral**
  standard for **editor ↔ coding-agent** comms: JSON-RPC 2.0 over stdio (local) or HTTP/WS (remote),
  reusing MCP's JSON representations. Editor = *client*, coding agent = *agent*.
- Our **stream-json + control** protocol is Anthropic's **proprietary, internal** **SDK ↔ binary**
  channel — Claude-specific, richer, version-unstable.
- They are **parallel designs at the same layer** (local JSON-RPC-ish agent protocol over stdio)
  with near-isomorphic concepts, **but** ACP is the open editor-facing standard and stream-json is
  the closed SDK-facing internal.
- **The Claude binary does NOT speak ACP natively** (verified below). ACP support for Claude Code is
  **external**, via an adapter (Zed's `claude-code-acp`) that wraps the Agent SDK — so in a real ACP
  setup the two protocols **stack**: ACP on top, our stream-json underneath.

## Empirical: no native ACP in the binary

grep of the 2.1.175 extract (`bundle.js` + `strings-n6.txt`):

```
agent-client-protocol   0      session/prompt   0      session/update   0
agentClientProtocol     0      session/new      0      request_permission 0
```

`CLAUDE_CODE_ENTRYPOINT` known values: `sdk-ts`, `sdk-cli`, `local-agent`, `claude-desktop-3p`, TUI
— **no `acp`**. (`zed` hits are the `-ized/-zed` word-ending, not the editor.) The binary's
editor/agent surfaces are exactly two: the **IDE MCP-over-WS** channel and the **SDK stream-json**
channel (see [`ide-cli-ipc-channels.md`](ide-cli-ipc-channels.md)). Therefore ACP ⇄ Claude is done
by an adapter, not the binary.

## What ACP is (verified)

- **Defined by** the Agent Client Protocol project (Zed Industries); analogy to LSP ("LSP for
  coding agents"). Re-uses MCP JSON representations where possible.
- **Transport:** local agents run as **sub-processes of the editor**, JSON-RPC 2.0 over **stdio**;
  remote agents over HTTP/WebSocket.
- **Roles:** **client = editor/IDE**, **agent = coding agent**. The client spawns the agent.
- **Turn:** client → `session/prompt {sessionId, prompt: ContentBlock[]}`; agent streams
  `session/update` notifications; the `session/prompt` **response** carries `stopReason ∈
  {end_turn, max_tokens, max_turn_requests, refusal, cancelled}`.
- **`session/update` variants** (discriminator `sessionUpdate`): `agent_message_chunk`,
  `agent_thought_chunk`, `plan`, `tool_call` (`toolCallId,title,kind,status:pending`),
  `tool_call_update` (`status: in_progress|completed|failed|cancelled`, `content[]`),
  `usage_update` (`used,size`, optional `cost{amount,currency}`), `available_commands_update`,
  `user_message_chunk`.
- **Permission:** agent MAY call `session/request_permission {sessionId, toolCall, options:
  PermissionOption[]}`; each option `{optionId, name, kind ∈ allow_once|allow_always|reject_once|
  reject_always}`; client responds `{outcome: "selected", optionId}` or `{outcome: "cancelled"}`.
- **Tool kinds:** `read, edit, delete, move, search, execute, think, fetch, other`.
- **Cancel:** `session/cancel {sessionId}` (notification); agent must wind down and still return
  `stopReason: cancelled` (not an error).
- Other method groups: `initialize`/`authenticate`, `session/new`·`session/load`, `fs/read_text_file`·
  `fs/write_text_file`, `terminal/*`, session-modes.

## Two protocols, same layer — different audience & stability

| | **ACP** | **stream-json + control** (ours) |
|---|---|---|
| Nature | open, vendor-neutral **standard** | Anthropic **proprietary, internal** |
| Audience | **editor ↔ agent** (any editor, any agent) | **SDK ↔ binary** (Claude only) |
| Stability | public, versioned (`protocol/v1`), cross-vendor | semi-internal, drifts per release |
| Exposure | neutral subset (abstracts vendor internals) | Claude internals: per-turn cost/usage, 38 `system` subtypes, hook bridging, tengu |
| Native in CC binary | **no** (adapter only) | **yes** (this *is* the binary's SDK channel) |

## Concept mapping (ACP ↔ stream-json)

| Concept | ACP | stream-json (ours) |
|---|---|---|
| handshake / capabilities | `initialize` | control `initialize` + `system:init` |
| auth | `authenticate` | (binary handles auth internally) |
| new / resume session | `session/new` · `session/load` | session on spawn (`session_id`); control `rewind_files` |
| send a turn | `session/prompt {prompt: ContentBlock[]}` | `user` frame `{message:{role,content}}` |
| streaming assistant text | `session/update: agent_message_chunk` | `stream_event` (content_block_delta) → `assistant` |
| thinking | `session/update: agent_thought_chunk` | `stream_event` thinking delta / `system:thinking` |
| plan | `session/update: plan` | plan via tools / `system` |
| tool announced | `session/update: tool_call` (kind, status=pending) | `assistant` message `tool_use` block |
| tool progress / result | `session/update: tool_call_update` | `user` frame `tool_result` / `system` |
| **permission gate** | `session/request_permission {toolCall, options}` → `selected`/`cancelled` | control **`can_use_tool`** → `{behavior: allow\|deny, updatedInput?, updatedPermissions?}` |
| persistent allow | option kind `allow_always` | response `updatedPermissions` (addRules/setMode) |
| cancel | `session/cancel` → stopReason `cancelled` | control **`interrupt {reason?}`** |
| turn end | `session/prompt` resp `{stopReason}` | **`result {subtype: success\|error_*}`** |
| usage / cost | `session/update: usage_update {used,size,cost?}` | `result.usage` + `total_cost_usd` + `modelUsage` (richer: cache tokens, per-model) |
| file read/write | `fs/read_text_file` · `fs/write_text_file` | IDE MCP channel / control `read_file` |
| terminal | `terminal/*` | tools (Bash) |
| slash commands | `session/update: available_commands_update` | `system: commands_changed` |

The parallels are deep (both even reuse MCP types), down to permission semantics:
ACP's `allow_once` vs `allow_always` ≈ our `can_use_tool` one-shot allow vs a response that also
returns `updatedPermissions` to persist a rule.

## How they stack in practice

```
Editor (ACP client)
   ⇅  ACP / JSON-RPC over stdio        ← open, stable, vendor-neutral
claude-code-acp  (adapter)
   │  uses @anthropic-ai/claude-agent-sdk
   ▼
Agent SDK
   ⇅  stream-json + control            ← proprietary, richer, version-unstable  (OUR protocol)
claude binary
```

The adapter does exactly the mapping table above: ACP `session/prompt`→`user`, stream-json
`stream_event`→ACP `agent_message_chunk`, `can_use_tool`→`session/request_permission`,
`interrupt`→`session/cancel`, `result.stopReason`→ACP `stopReason`, etc.

## Implications for the MITM / governance work

Two interception seams at **different altitudes** — complementary, not competing:

- **Intercept at ACP** when you want **portability + stability**: it's public, versioned, and the
  *same* seam works for Gemini CLI and other ACP agents. Being an ACP proxy/client is a **first-class
  role**, not a hack. You get `request_permission` (permission gating), `session/update` (observe),
  `usage_update` (coarse cost incl. optional `{amount,currency}`), `session/cancel` — all standardized.
- **Intercept at stream-json** (our `cli-proxy`/`proto-sniff`) when you want **Claude-specific
  depth**: per-turn `total_cost_usd` + cache-token `usage` + `modelUsage`, the 38 `system` subtypes,
  `hook_callback` internals, tengu analytics — things ACP abstracts away or only coarsely exposes.
  Cost: proprietary and version-fragile.

Rule of thumb: **cross-vendor governance / orchestration → ACP layer; Claude-internal telemetry &
hook governance → stream-json layer.** Permission-gating is doable at both.

> Correction to an earlier remark: ACP *does* carry cost — `usage_update.cost {amount, currency}`
> (optional). It's just coarser than stream-json's `total_cost_usd` + per-model + cache breakdown.

## The other "ACP" (disambiguation)

IBM/BeeAI's **Agent *Communication* Protocol** is a different thing: agent↔agent orchestration over
HTTP/REST. It does not overlap this editor↔local-agent stdio problem space; the only commonality is
the acronym and the goal of standardizing agent interaction.

## Sources

- agentclientprotocol.com (overview, transport, roles, MCP reuse)
- agentclientprotocol.com/protocol/v1/prompt-turn.md (`session/prompt`, `session/update` variants,
  `stopReason`, `session/cancel`)
- agentclientprotocol.com/protocol/v1/tool-calls.md (`session/request_permission`, options, tool
  kinds/statuses)
- Plus: initialization / session-setup / file-system / terminals pages (method groups)
- Empirical: `refs/claude-code-2.1.92/` extract (build 2.1.175) — no ACP identifiers present.

Fetched 2026-06-24. ACP is `protocol/v1`; the stream-json side is a moving, unversioned internal —
re-verify both before depending on exact fields.
