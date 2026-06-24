# `_meta.claudeCode` schema reference

The enrichment claude-acp adds on top of standard ACP. **Everything here is
additive and ignorable** — it lives only under the `_meta.claudeCode` vendor root
(ACP's nested-vendor `_meta` form) or under the `_`-prefixed `_claude/event`
notification. A neutral client that never reads `_meta` and never handles
`_claude/event` gets correct, complete standard ACP and is unaffected. The
schema is **versioned** by `enhanced.version`; changes are breaking for enhanced
clients. Encoding rationale (the 6-tier rule):
[`enrichment-encoding.md`](enrichment-encoding.md).

The shared TypeScript types are [`../src/meta-schema.ts`](../src/meta-schema.ts);
the reference consumer is [`../src/helper/`](../src/helper/).

## Capability negotiation (`initialize`)

`agentCapabilities._meta.claudeCode.enhanced`:

```jsonc
{ "version": 1,
  "usage": true,      // rich usage/cost via usage_update._meta  (Stage 2)
  "events": true,     // dropped system subtypes surfaced        (Stage 3)
  "subagent": false,  // (v1.1)
  "governance": false,// (v2)
  "audit": false }    // (v2)
```

Enhanced clients gate UI on these flags; neutral clients ignore the block. The
agent functions fully on the pure-ACP path with no enhanced capability.

## Usage / cost — `usage_update._meta.claudeCode.usage`  (`enhanced.usage`)

Tier-2: the native `usage_update.{used, size, cost}` stay correct; the `_meta`
adds the fuller vector the stock adapter drops, **split by availability**.

```jsonc
// mid-stream usage_update (token counts only):
"_meta": { "claudeCode": { "usage": {
  "final": false,
  "model": "claude-opus-4-8",
  "input_tokens": 1791, "output_tokens": 4,
  "cache_read_input_tokens": 24786, "cache_creation_input_tokens": 0
} } }

// turn-final usage_update (adds cost / tier / geo / per-model):
"_meta": { "claudeCode": { "usage": {
  "final": true,
  "model": "claude-opus-4-8",
  "input_tokens": 1791, "output_tokens": 10,
  "cache_read_input_tokens": 24786, "cache_creation_input_tokens": 0,
  "total_cost_usd": 0.021598,
  "service_tier": "standard", "inference_geo": "global",
  "perModel": { "claude-opus-4-8[1m]": { "inputTokens": 1791, "costUSD": 0.021598, "...": "..." } }
} } }
```

Recovered vs the stock: the **streaming** breakdown, **per-model** split, and
**ungated** cost (the stock suppresses cost when there were no assistant usage
frames; the fork always emits it). The *turn-total* cache split already reaches
neutral clients via the `session/prompt` response `usage`, so it is not the
recovered value here.

Decode with `decodeUsageMeta(frame)` / render with `renderUsage(meta)` /
`summarizeTurn(frames)`.

## Events — dropped `system` subtypes  (`enhanced.events`)

Two channels, by user-relevance:

**Tier 4 (user-relevant):** `notification`, `mirror_error`, `rate_limit` ride a
**gated `agent_message_chunk`** (so neutral clients see a chat line) carrying the
structured event on the same frame:

```jsonc
{ "sessionUpdate": "agent_message_chunk",
  "content": { "type": "text", "text": "⚠️ Claude could not save this session's history …" },
  "_meta": { "claudeCode": { "event": { "kind": "mirror_error", "data": { "...": "..." } } } } }
```

`mirror_error` is surfaced as a **data-loss warning** (the stock swallows it).

**Tier 3 (`_meta`-only, no neutral chat spam):** `hook_started`/`hook_progress`/
`hook_response`, `api_retry`, `task_*`, `plugin_install`, `model_refusal_fallback`,
`thinking_tokens`, `files_persisted` → a standalone notification, **off** the
`session/update` stream:

```jsonc
// method: "_claude/event"
{ "sessionId": "…", "event": { "kind": "hook_started", "data": { "...": "..." } } }
```

`event.data` is the system message minus its envelope
(`type`/`subtype`/`uuid`/`session_id`/`parent_tool_use_id`). `rate_limit_event`
normalizes to `kind: "rate_limit"`. Subagent-scoped events are not surfaced in v1.

Decode with `decodeEventMeta(frame)` (Tier 4) / `decodeEventNotification(params)`
(Tier 3).

## Tools — `_meta.claudeCode.toolName`

Every `tool_call` / `tool_call_update` carries `_meta.claudeCode.toolName` (the
real Claude tool name) so intent survives ACP's ToolKind narrowing. The fork also
maps `Bash rm/mv` → the `delete`/`move` ToolKinds the stock never emits.

## Structured tool content — `_meta.claudeCode.content`  (Stage 3.1)

The SDK delivers a per-tool **structured** result (`tool_use_result`:
`WebFetchOutput`, `WebSearchOutput`, `FileReadOutput`, `BashOutput`, …) alongside
the flattened string the stock adapter keeps and otherwise drops (gap 11). The
fork passes it through **losslessly** on the completed `tool_call_update`:

```jsonc
{ "sessionUpdate": "tool_call_update",
  "toolCallId": "toolu_…",
  "status": "completed",
  "content": [ { "type": "content", "content": { "type": "text", "text": "## …(page body)…" } } ],
  "rawOutput": "## …(page body)…",
  "_meta": { "claudeCode": {
    "toolName": "WebFetch",
    "content": { "tool": "WebFetch",
                 "result": { "url": "https://…", "code": 200, "bytes": 2451,
                             "codeText": "OK", "result": "…", "durationMs": 5072 } } } } }
```

Design: **A — lossless passthrough.** `content.result` is the raw `*Output`
object (its shape is SDK-version-fragile, so it is not normalized; the reference
helper interprets known tools). The native `rawOutput` text and the `content[]`
text block are the **neutral floor** — a client that ignores `_meta` still gets
the full result. Decode with `decodeContentMeta(frame)`; pull the body with
`contentResultText(meta)`.

Follow-up (Stage 3.2): upgrade single-payload/single-uri results (document,
web-fetch page, image) to native ACP `resource` / `resource_link` / `image`
ContentBlocks (Tier 1) where ACP can express them faithfully; image content and
Read/Bash result fencing in the `content[]` blocks are also deferred.

## Raw passthrough (Tier 0)

Not enabled by default: the stock `emitRawSDKMessages` → `_claude/sdkMessage` feed
(every raw SDK message) remains the escape hatch for maximally-Claude-aware
clients. Lossless but unstructured and version-coupled.
