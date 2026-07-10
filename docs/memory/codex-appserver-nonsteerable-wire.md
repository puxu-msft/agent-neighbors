---
name: codex-appserver-nonsteerable-wire
description: "Codex app-server steer-during-compact error envelope + tokenUsage/compacted wire facts (billed-probe confirmed, CLI 0.139.0)"
metadata: 
  node_type: memory
  type: reference
  originSessionId: 2854016a-0dde-4d6a-b9ca-a6ecb5718b12
---

Billed-probe (2026-07-04, Codex CLI 0.139.0 app-server v2) confirmed wire facts for codex-broker's compaction guard (#1), NOT knowable from the generated schema:

- **Steering a compact turn** (`turn/steer` against an app-server-started `thread/compact/start` turn) is REJECTED with: `error.message` = `"cannot steer a compact turn"`, `error.rpcCode` = **-32600**. The structured `activeTurnNotSteerable` marker lives at **`error.data.data.codexErrorInfo`** = `{"activeTurnNotSteerable":{"turnKind":"compact"}}` — i.e. nested ONE level deeper than the obvious `error.data.codexErrorInfo` (that path is `undefined`). The transport wraps `message.error` as `error.data`, and the JSON-RPC error itself carries a nested `data.codexErrorInfo`.
- A `isNonSteerable` guard must read `error.data.data.codexErrorInfo` for the `activeTurnNotSteerable` key; a message-regex fallback must match `"cannot steer a compact turn"` (the schema-derived `/non-steerable/` regex does NOT match the real message).
- `thread/tokenUsage/updated` DOES fire, with `tokenUsage.modelContextWindow` non-null (observed 258400) and `tokenUsage.total.totalTokens` populated — so a total/contextWindow threshold policy is viable.
- `thread/compacted` did NOT fire on compaction (it is deprecated in the schema; real completion signal is a `contextCompaction` ThreadItem). Don't rely on a `thread/compacted`-derived event.

Probe kept as `codex-broker/scenarios/probe-nonsteerable.mjs` ($0-skip unless `CODEX_BROKER_E2E_BILL=1`). See [[codex-broker-enhancements-2-1-3]].
