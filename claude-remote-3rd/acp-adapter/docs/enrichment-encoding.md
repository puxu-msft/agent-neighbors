# Enrichment encoding — mapping Claude's rich info onto ACP (the scheme & its losses)

How the enhanced agent projects Claude's richer stream-json information onto ACP's narrower,
vendor-neutral vocabulary **plus** the `_meta` extension channel — the "best scheme" we adopt, and
an honest account of what is lost or traded off. Concrete field names are PoC-confirmed
([`../poc/RESULTS.md`](../poc/RESULTS.md)) / ACP-spec-confirmed
([`../../../exp/cc-internals/reports/acp-relationship.md`](../../../exp/cc-internals/reports/acp-relationship.md)).

> **For how to consume enrichment as a client, see the usage guide → [`guide/capabilities.md`](guide/capabilities.md) + [`guide/meta-schema.md`](guide/meta-schema.md); this doc is the encoding rationale/tradeoffs.** / 作为客户端如何消费增强,见用法指南 → [`guide/capabilities.md`](guide/capabilities.md) + [`guide/meta-schema.md`](guide/meta-schema.md);本文是编码方案的取舍与理由。

## The core problem

ACP is a **fixed, vendor-neutral, editor-facing** vocabulary: a closed set of `session/update`
variants, 9 `ToolKind`s, a fixed `ContentBlock` set, 5 `stopReason`s, and `usage_update{used, size,
cost?{amount,currency}}`. Claude's stream-json is **open and Claude-specific**: per-model usage,
cache economics, service tier/geo/speed, ~38 `system` subtypes, subagent trees, an open tool set,
hook lifecycle, finer result subtypes. We are projecting a **larger space onto a smaller one + an
ignorable sidecar (`_meta`)**. The art is choosing, per datum, *which* projection minimizes loss
without ever breaking a neutral client.

## The scheme: a 6-tier encoding rule

For each piece of information, pick the **highest tier that fits** (1 = most faithful for everyone):

| Tier | Encoding | Use when | Who sees it |
|---|---|---|---|
| **1. Native** | a faithful ACP field exists | text, tokens→`used`, cost→`cost{amount,currency}`, tool→`tool_call`, plan, cancel | everyone |
| **2. Native + `_meta` (dual-fill)** | ACP field exists but is **lossy** | usage breakdown, stopReason detail, tool kind/intent | neutral gets best-effort; enhanced recovers full |
| **3. `_meta`-only event** | no native home, **enhanced-only** relevance | hook lifecycle, policy decisions, per-model split, subagent metadata | enhanced only |
| **4. Dual event (`_meta` + neutral chunk)** | no native home but **user**-relevant | `notification`, `mirror_error` (data loss), `rate_limit` | everyone (as a chat line) + enhanced (structured) |
| **5. Out-of-band sink** | **operator**-relevant, not editor | telemetry, audit | nobody on ACP (goes to file/OTEL/HTTP) |
| **6. Drop** | no value | signature-only/redacted thinking, keep_alive, internal frames | nobody |

Plus a **Tier 0 backstop**: `emitRawSDKMessages` → `_claude/sdkMessage` (PoC-proven, 19/19 msgs).
A maximally-Claude-aware client can subscribe to the *complete* raw stream — lossless but
unstructured and version-coupled. We offer it as opt-in, never as the default.

**Invariants (non-negotiable):**
- Never emit a **non-standard top-level field** a neutral client could choke on — extras live only
  under `_meta`.
- **Neutral correctness first**: the native ACP fields must be right on their own.
- `_meta.claudeCode.*` is **additive, optional, versioned** (`enhanced.version`); changing it is a
  breaking change for enhanced clients.
- **Gate noise**: not every internal event earns a neutral chunk (Tier 4 is selective).

## Worked mappings

- **Usage / cost** → Tier 2. Native: `usage_update.used` = context-occupancy proxy (`totalTokens`),
  `size` = context window, `cost = {amount: total_cost_usd, currency:"USD"}`. `_meta.claudeCode.usage`
  = the fuller vector — **but split by availability**: *mid-stream* (`usage_update` during the turn)
  only the token counts are known; the rest (`service_tier`, `inference_geo`, `speed`, `iterations`,
  `total_cost_usd`, per-model `modelUsage`, full `cache_creation`/`cache_read`) is **turn-final only**
  (`result`), so it rides the *final* `usage_update` / the prompt response, tagged `final:true`. Note
  the stock already exposes the cache split to neutral clients in the **`session/prompt` response
  `usage`** — so the recovered value here is the *streaming* breakdown + per-model + cost-ungating,
  not the turn-total cache split.
- **stopReason** → Tier 2. Native: collapse Claude's `result.subtype` onto the 5 ACP values
  (success→`end_turn`/`max_tokens`; `error_max_*`→`max_turn_requests`; cancelled→`cancelled`;
  refusal→`refusal`). `_meta.claudeCode.terminal` = `{subtype, is_error, api_error_status, stop_reason}`
  for the precise reason.
- **Dropped `system` subtypes** → Tier 3 or 4. Hook lifecycle / `model_refusal_fallback` →
  `_meta.claudeCode.event` (Tier 3). `notification` / `mirror_error` / `rate_limit_event` → Tier 4
  (a gated `agent_message_chunk` *and* `_meta`).
- **Subagent (Task)** → Tier 3 (+native). Native: keep the parent `tool_call`. Surface child
  text/thinking as **nested content** under it, tagged `_meta.claudeCode.subagent{taskId,agentType}`.
- **Tools** → Tier 1/2. Map to the closest `ToolKind`; when the kind is approximate or the tool is
  an MCP/custom tool, keep `_meta.claudeCode.tool{realName, server}` so intent survives.
- **Content blocks** → Tier 1/2/6. Faithful blocks (text/image/diff) → native. `document`/
  `search_result`/web results → structured native where ACP allows, else a neutral text summary +
  `_meta.claudeCode.content` (Tier 2). `redacted_thinking`/signatures → drop (Tier 6).
- **Telemetry / audit** → Tier 5. Never on the ACP wire (operator data; would pollute the editor).

## Losses & trade-offs (the honest account)

### A. Structural losses (impedance mismatch — unavoidable)
1. **Flattening for neutral clients.** In the streaming `usage_update`, a neutral client sees `used`
   as *one* number and `stopReason` as *one of five* — it **cannot** render per-model cost, the
   *streaming* cache breakdown, or the exact terminal reason. (The turn-total cache split *does*
   reach neutral clients via the `session/prompt` response `usage`; the loss is mid-stream + per-model
   + precise outcome.) The recovered fidelity exists only for `_meta`-aware clients → **a two-tier
   experience by construction**.
2. **Tool/content semantic narrowing.** Claude's open tool set and content types collapse onto 9
   kinds + a fixed block set; MCP/custom tools degrade to `other`, exotic content to text. `_meta`
   preserves the truth but neutral UIs lose the intent (e.g. a delete renders as generic execute
   unless we detect and map it).
3. **Causal/temporal precision weakens.** stream-json's tight links (which usage delta belongs to
   which block; which `api_retry` preceded which message) flatten into ACP's independent
   notification stream. We can re-attach some via `_meta`, but cross-notification causality is not
   first-class in ACP.
4. **Streaming dedup risk.** Claude emits raw SSE deltas *and* a consolidated assistant message; ACP
   wants `agent_message_chunk` deltas. Injecting `_meta` events between chunks must not reorder or
   double-emit — an ordering constraint our pipeline must hold (golden tests guard it).

### B. Trade-offs (deliberate choices, each with a cost)
1. **Compatibility vs visibility.** Putting richness in `_meta` guarantees neutral clients never
   break — at the cost that the richness is **invisible unless the client cooperates**. We choose
   compatibility. (Tier 0 raw feed is the escape valve for clients that want everything.)
2. **Visibility vs noise (Tier 4 gating).** Surfacing every internal event as a chat line would spam
   neutral clients (imagine an `api_retry` message per retry). We gate Tier 4 to genuinely
   user-relevant events; the rest is `_meta`-only — so neutral users *don't* see hook lifecycle etc.
   Cost: some signal is enhanced-only.
3. **Fidelity vs version-coupling.** Deeper Claude detail = tighter coupling to drifting
   stream-json/SDK internals. We gate deep features behind build-version detection and **fail open**
   (passthrough/omit) on unknown frames. Cost: on a new build, some enrichment may silently degrade
   to neutral until re-verified.
4. **Wrap vs fork (affects what we can fix).** *Wrapping* the stock adapter lets us **add** `_meta`
   but **not fix** its native-field choices — e.g. if the stock already collapsed `used` or
   *suppressed* the turn-end cost notification (gated on `lastAssistantTotalUsage`), we can augment
   via `_meta`/raw but the *native* number stays the stock's. So wrapping **cannot deliver** the
   headline ungated/incremental cost. **Decision (finalized): v1 forks the mapping core**
   (`toAcpNotifications`/`runConsumer` + `tools.ts` — the only part we need to own), so native fixes
   (ungate cost, `delete`/`move` kinds) are in scope from day one. `emitRawSDKMessages` is kept only
   as the Tier-0 raw passthrough, not as the fidelity source.
5. **`_meta` schema stability vs iteration speed.** Enhanced clients couple to
   `_meta.claudeCode.*`; iterating it risks breaking them. We version it and treat changes as
   breaking — slowing schema churn.
6. **Out-of-band vs in-band for operator data.** Telemetry/audit go to sinks (Tier 5), keeping the
   editor stream clean — at the cost that the editor itself can't display them (by design).

### C. Hard losses (dropped on purpose)
- Signature-only / `redacted_thinking` blocks, `keep_alive`, purely-internal frames → not
  represented anywhere. No information of value to an editor or operator.

## Net

The scheme is **lossless for `_meta`-aware clients on everything worth surfacing** (Tiers 1–4 + the
Tier-0 raw backstop), **faithful-but-flattened for neutral clients** (Tier 1 always correct; Tiers
2–4 degrade gracefully), and **deliberately silent** on operator-only data (Tier 5) and valueless
internals (Tier 6). The irreducible loss is the **two-tier experience** (neutral clients can't see
what has no ACP-native home) and **semantic narrowing** of an open tool/content space onto ACP's
fixed sets — both mitigated, never fully erased, by `_meta` + the opt-in raw feed.
