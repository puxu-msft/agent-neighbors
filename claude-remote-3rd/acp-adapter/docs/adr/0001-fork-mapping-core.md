# ADR 0001 — Fork the stock mapping core (not wrap)

Status: accepted (Stage 1) · Date: 2026-06

## Context

`claude-acp` exists to be a strictly more-faithful ACP agent for Claude than the official
`@agentclientprotocol/claude-agent-acp`, which is a lowest-common-denominator translator: it
no-ops a set of Claude-specific richness classes and, critically, **gates native fields** — e.g. it
suppresses `total_cost_usd` when `lastAssistantTotalUsage === null`, and never emits per-model usage,
the streaming cache breakdown, dropped `system` subtypes, or `delete`/`move` ToolKinds.

Two ways to be more faithful were considered:

- **Wrap** — keep running the stock adapter and post-process / augment the ACP frames it already
  emits (e.g. via `emitRawSDKMessages` as a side channel).
- **Fork** — own the SDK-message → ACP mapping ourselves, re-mapping from the Agent-SDK stream.

## Decision

**Fork the stock mapping core** (`runConsumer` + `toAcpNotifications` + `streamEventToAcpNotifications`
+ `toolInfoFromToolUse`) — the part we actually own — and leave the other ~4000 lines of the stock
adapter (session lifecycle, MCP setup, settings resolution, NES, elicitation, turn-queue concurrency)
behind. The mapping core is reimplemented as a **deterministic stateful reducer**
`(state, sdkMessage) → frames[]` under [`src/reducer/`](../../src/reducer/).

## Why wrap cannot work

Wrapping post-processes frames the stock has **already emitted**. It cannot un-gate a field the stock
chose to drop: once `toAcpNotifications` suppresses cost (or collapses per-model usage into a single
token total), that information is gone from the ACP frame — a wrapper sees only the lossy result, not
the SDK `result`/`stream` usage it was derived from. Fixing native fields requires re-mapping from the
SDK stream itself, which is exactly what forking gives us. `emitRawSDKMessages` remains useful only as
a **Tier-0 raw passthrough** for maximally-Claude-aware clients — not as the production fidelity
source.

## Consequences

- **We own the mapping** and can ungate/incrementalize cost (Stage 2), surface dropped events and
  `delete`/`move` kinds (Stage 3), and add per-model/streaming usage — none reachable by wrapping.
- **Standing upstream-tracking tax.** Forking means stock/protocol drift is our problem; the Stage-8
  drift suite + a runtime `claude` build-version detector are the guard. Stage 1 pins behavioral
  parity with golden tests against real captures so divergence is caught early.
- **Determinism is a first-class property.** The reducer is pure/replayable (no I/O) with explicitly
  named per-session state (streamed-vs-consolidated dedup buffer, usage accumulator, `toolUseCache`
  for tool_use→tool_result correlation, `messageIdToUuid`). The live `query()` driving + permission
  round-trip live in the thin agent shell ([`src/agent.ts`](../../src/agent.ts)) around it.
- **Apache-2.0.** The stock adapter is Apache-2.0, so forking/extending it is clean; we build only on
  public surfaces and vendor nothing from `refs/`.

## Validated by

Golden tests replay both Stage-0 fixtures through the reducer and assert stock-equivalent ACP
behavior (frame sequence/types/key-fields + neutral usage); the permission round-trip is verified
against the real `can_use_tool` capture; a live e2e confirmed the agent drives a real claude turn with
zero stdout pollution.
