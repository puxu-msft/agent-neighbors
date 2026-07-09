# `_meta.claudeCode` schema reference

The enrichment claude-acp adds on top of standard ACP. **Everything here is
additive and ignorable** — it lives only under the `_meta.claudeCode` vendor root
(ACP's nested-vendor `_meta` form) or under the `_`-prefixed `_claude/event`
notification. A neutral client that never reads `_meta` and never handles
`_claude/event` gets correct, complete standard ACP and is unaffected. The
schema is **versioned** by `enhanced.version`; changes are breaking for enhanced
clients. Encoding rationale (the 6-tier rule):
[`enrichment-encoding.md`](../enrichment-encoding.md).

The shared TypeScript types are [`../src/meta-schema.ts`](../../src/meta-schema.ts);
the reference consumer is [`../src/helper/`](../../src/helper/).

## Capability negotiation (`initialize`)

`agentCapabilities._meta.claudeCode.enhanced`:

```jsonc
{ "version": 3,
  "usage": true,      // rich usage/cost via usage_update._meta  (Stage 2)
  "events": true,     // dropped system subtypes surfaced        (Stage 3)
  "subagent": true,   // Task subagent tool-call tagging               (v1.1 gap 5)
  "rewind": true,     // session/fork accepts _meta.claudeCode.rewind  (v1.1 gap 8)
  "governance": false,// (v2)
  "audit": false }    // (v2)
```

Enhanced clients gate UI on these flags; neutral clients ignore the block. The
agent functions fully on the pure-ACP path with no enhanced capability.
`version` is **incremented on any additive change to the `_meta.claudeCode` schema**
(the per-feature flags negotiate individual features; `version` pins the schema as a
whole). `version: 3` covers `content` (Stage 3.1) + native ContentBlocks (Stage 3.2)
+ `subagent` (v1.1 gap 5) + the first REQUEST-side `rewind` (v1.1 gap 8) on top of the
v1 baseline.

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
normalizes to `kind: "rate_limit"`. The top-level `task_*` events (incl.
`task_notification`, the subagent's completion + usage) are surfaced; events scoped
INSIDE a subagent (`parent_tool_use_id != null`) are not — their content reaches
clients via the parent Task tool_call/result.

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

## Native structured ContentBlocks  (Stage 3.2)

Stage 3.2 adds **native ACP ContentBlocks** to the completed `tool_call_update`'s
`content[]` so *neutral* clients render the few ACP-expressible structured kinds —
on top of the lossless `_meta.claudeCode.content` above. These blocks are **standard
ACP** (not `_meta`); `rawOutput` stays the neutral floor in every case.

- **Read image → native `image`** (a parity fix: the stock already emits this; Stage
  3.1's text-only mapping dropped it). `{type:"content", content:{type:"image", data,
  mimeType}}`, sourced from the base64 image block's `source.{data, media_type}`.
  `rawOutput` is the raw image-block array (passed through unchanged). url/file image
  sources have no fixture and fall back to the text/rawOutput floor.
- **WebFetch page → native `resource`** (an enhancement that *diverges* from the
  stock's one-line text): `{type:"content", content:{type:"resource", resource:{uri:
  <url>, mimeType:"text/markdown", text:<result>}}}`, built from the structured
  `tool_use_result.{url, result}`. It **replaces** the text block; `rawOutput` keeps
  the stock text, so a neutral client that can't render a `resource` loses nothing.
- **Bash result fencing**: Bash `content[]` text is wrapped in a ```console code
  block (stock parity); `rawOutput` stays the raw, unfenced text.

`rawOutput` on a tool result is now the **raw `tool_result.content`** passed through
(a string for text, the raw block array for an image) — matching the stock exactly.

Still deferred (no capturable fixture): web-search → `resource_link[]`, document →
`resource`/`resource_link`, and `is_error` content-text fencing. Their structured
data already rides losslessly under `_meta.claudeCode.content`, so enhanced clients
lose nothing; only neutral *structured* rendering waits for a fixture.

## Subagent transparency — `_meta.claudeCode.subagent`  (`enhanced.subagent`)

When a turn spawns a Task subagent, the subagent's inner tool calls are surfaced at
top level (stock parity) but additionally **tagged** so an enhanced client can group
them under the parent Task:

```jsonc
// on a tool_call / tool_call_update that ran INSIDE a subagent
{ "sessionUpdate": "tool_call", "toolCallId": "toolu_…(Bash)", "...": "...",
  "_meta": { "claudeCode": { "toolName": "Bash", "subagent": {
    "parentToolUseId": "toolu_…(the Task)",  // group under the parent Task tool_call
    "agentType": "general-purpose",          // the Task's subagent_type
    "taskId": "af83…"                        // task_started.task_id (best-effort, optional)
  } } } }
```

The subagent's **prose is not a separate frame** — no streamed child text/thinking is
on the wire; the subagent's full transcript is delivered inside the Task `tool_result`
under `_meta.claudeCode.content` (decode with `decodeContentMeta`). The Task's
completion + usage arrives as a Tier-3 `task_notification` `_claude/event`. Decode the
tag with `decodeSubagentMeta(frame)` / `isSubagentFrame(frame)`. The native tool_call
is unchanged, so a neutral client renders the subagent's tool calls normally — it just
can't group them.

## Session rewind / fork-by-message — REQUEST `_meta.claudeCode.rewind`  (`enhanced.rewind`)

The first **request-side** `_meta` (gap 8): on a STANDARD `session/fork` request (which carries no
message-id field), an enhanced client adds the by-message fork point. A neutral client omits it and
gets a whole-session fork. `messageId` is an ACP messageId the client saw on an
`agent_message_chunk`/`agent_thought_chunk` frame; the agent resolves it to the SDK message uuid and
slices the fork at that point.

```jsonc
// session/fork request params._meta
{ "claudeCode": { "rewind": {
  "messageId": "msg_…",   // resolved to the SDK uuid via the per-session map
  "rewindFiles": false    // also rewind tracked files — DEFERRED (rejected for now)
} } }
```

Full as-built reference (capabilities, loadSession replay, R1 id unification, deferred in-place/file
rewind): [`gap-8-rewind-fork.md`](../rewind-fork/as-built.md). Decode the client-side request type as
`ClaudeRequestMeta` / `ClaudeRewindRequest`.

## Raw passthrough (Tier 0)

Not enabled by default: the stock `emitRawSDKMessages` → `_claude/sdkMessage` feed
(every raw SDK message) remains the escape hatch for maximally-Claude-aware
clients. Lossless but unstructured and version-coupled.
