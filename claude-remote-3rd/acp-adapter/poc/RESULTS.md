# PoC results — validating the enhanced-ACP design

Goal: de-risk the [design](../docs/overview-design.md) before speccing. Run the **stock** adapter
(`refs/claude-agent-acp`, built) as an ACP agent, driven by a minimal hand-rolled ACP client
([`acp-client.mjs`](acp-client.mjs)), capturing **three views of one turn** ("Say hi in 3 words"):

1. **ACP view** — what an editor sees (`session/update` + prompt response).
2. **raw-via-ACP** — `_claude/sdkMessage` ext-notifications when `emitRawSDKMessages` is on (Form A
   escape hatch).
3. **raw-under-wire** — the stream-json captured by a `CLAUDE_CODE_EXECUTABLE` proto-sniff shim
   ([`claude-shim.sh`](claude-shim.sh)) sitting *under* the stock adapter (Form B).

## Results

**(1) ACP view (lossy):**
```
session/update: available_commands_update, usage_update, agent_message_chunk×3, usage_update×2
response: {stopReason:"end_turn", usage:{inputTokens,outputTokens,cachedReadTokens,cachedWriteTokens,totalTokens}}
```
Collapsed token usage; **no `total_cost_usd`**, no per-model, no `service_tier`/`inference_geo`/`speed`,
no `system` subtypes.

**(2) raw-via-ACP — `emitRawSDKMessages: true` (via `_meta.claudeCode.emitRawSDKMessages`):**
```
19 _claude/sdkMessage notifications:
  system:hook_started, system:hook_response, system:session_state_changed, system:init,
  system:status, stream_event, user, assistant, result
```
✅ **Form A escape hatch works** — an ACP client can opt into the *complete* raw SDK stream
(including `result` with cost/usage and every `system` subtype) over standard ACP ext-notifications.
> Gotcha (cost us one run): the flag is `_meta.claudeCode.emitRawSDKMessages`, **not** nested under
> `.options`. Read at `acp-agent.ts:3349`.

**(3) raw-under-wire — `CLAUDE_CODE_EXECUTABLE=claude-shim.sh` under the stock adapter:**
```
system subtypes on wire: hook_started, hook_response, init, session_state_changed, status
result.total_cost_usd: 0.43333875
result.usage keys: input_tokens, cache_creation_input_tokens, cache_read_input_tokens,
                   output_tokens, server_tool_use, service_tier, cache_creation,
                   inference_geo, iterations, speed
```
✅ **Form B works** — the shim was spawned by the stock adapter's SDK and captured the full
stream-json the adapter then *collapses*. The dropped richness is real and measured: cost ($0.433),
cache-creation vs cache-read split, service tier, inference geo, speed, iterations.

## Conclusions (carried into the spec)

1. The stock adapter **runs and speaks ACP**; the **data-plane** lossiness is **measured, not
   hypothetical**.
2. **Fidelity is achievable** — but **by forking** the mapping core, not wrapping: ungating cost /
   fixing native fields can't be done by augmenting the stock's already-emitted frames.
   `emitRawSDKMessages` is proven as a Tier-0 raw passthrough, not the production fidelity source.
3. **Form B works and reaches deeper** (the actual wire, below even the SDK) — the right seam for
   v2 governance/telemetry and for governing a *stock* adapter we don't control.

> **⚠️ NOT exercised — control plane.** The prompt was "Say hi" → **no tool ran**, so the
> `can_use_tool → request_permission` round-trip, deny/`updatedInput`, and `interrupt` were **never
> triggered** (the client has an auto-allow handler that never fired; the shim sits under the SDK so
> it'd see `can_use_tool` only if a tool ran). So this PoC de-risks the **data plane only**. The
> control-plane mapping — which the entire (v2) governance pillar depends on — is **still
> unvalidated**; add a tool-using capture (a `Read`/`Bash` prompt) before Stage 5. "Fully de-risked"
> would be an overclaim.

## Reproduce

```sh
( cd ../../refs/claude-agent-acp && npm ci && npm run build )   # build stock adapter (local)
node acp-client.mjs ../../refs/claude-agent-acp/dist/index.js /tmp/acp-poc "Say hi in 3 words."
# view (3): /tmp/acp-poc/under.out.jsonl  (proto-sniff capture under the adapter)
```
Isolated via `CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE=test-acp-poc`. Needs a logged-in `claude`.
