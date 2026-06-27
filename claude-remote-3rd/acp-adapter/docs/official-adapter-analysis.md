# Official adapter analysis — `@agentclientprotocol/claude-agent-acp`

Baseline we enhance. Apache-2.0, v0.50.0. Source (local): `../../../refs/claude-agent-acp/src/`
(`acp-agent.ts` 4633 lines + `tools.ts` 997 + `settings.ts`/`elicitation.ts`/`utils.ts`/`lib.ts`).
Line refs are `acp-agent.ts` unless noted.

## Architecture

```
ACP client (editor) ⇄ ACP/JSON-RPC stdio ⇄ [this adapter] ⇄ @anthropic-ai/claude-agent-sdk ⇄ claude binary (stream-json)
```

- `index.ts`: default mode = ACP agent (stdout = ACP frames; `console.*`→stderr so nothing
  pollutes ACP). `--cli` = passthrough spawn of the real CLI.
- `runAcp()` (4501): wraps stdio as web streams → `ndJsonStream` → `acpAgent({name:"claude-code-acp"})`,
  registers handlers, `.connect()`. One `ClaudeAcpAgent` per connection.
- Per session: `createSession` (2959) calls SDK `query({prompt: Pushable<SDKUserMessage>, options})`.
  Each `session/prompt` pushes one user message; a long-lived `runConsumer` (1020) drains the SDK
  message stream and settles turns.

## ACP methods implemented

`initialize`, `authenticate` (only `gateway`/`gateway-bedrock`; others throw), `session/new`,
`session/load` (+`replaySessionHistory`), `session/prompt`, `session/cancel`, `session/set_mode`,
`session/setConfigOption` (model/effort/agent/mode), `session/fork` (unstable), `session/list`,
`session/resume`, `session/close`, `session/delete`. **No `terminal/*` handlers** (terminals ride
tool_call `_meta`). `fs/*` are *called on the client*, not served.

## Inbound (ACP → SDK), `promptToClaude` (3947)

ACP `ContentBlock[]` → one `SDKUserMessage`. `text`→text (rewrites `/mcp:srv:cmd`→`/srv:cmd (MCP)`);
`resource_link`→markdown link; embedded `resource` (@-mention)→inline link **+** a deferred
`<context ref=...>…</context>` block; `image`→base64/url source. Permission mode→`options.permissionMode`;
model→`query.setModel`; effort/agent→`query.applyFlagSettings`. Sets `includePartialMessages:true`,
`extraArgs["replay-user-messages"]=""`, `env.CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS="1"`,
`canUseTool`, optional `onElicitation`.

## Outbound (SDK → ACP), `runConsumer` switch (1020) + `toAcpNotifications` (4078)

| SDK message | → ACP |
|---|---|
| `stream_event` content deltas | `agent_message_chunk` / `agent_thought_chunk` (non-empty thinking only); mid-stream `usage_update` (`used`,`size`, **no cost**) |
| `assistant`/`user` | dedup vs streamed → message/thought chunks; `tool_use`→`tool_call`; `tool_result`→`tool_call_update` (completed/failed); subagent (`parent_tool_use_id≠null`) text/thinking **dropped** |
| `result` | settles turn → `PromptResponse{stopReason, usage}`; emits `usage_update` with `cost{amount,currency}` **only if** `lastAssistantTotalUsage≠null` |
| `system` subtypes | see below |
| control `can_use_tool` | `session/request_permission` |
| control `hook_callback` | (adapter's own injected hooks run; lifecycle not surfaced) |

**stopReason map:** success→`end_turn` (`max_tokens`→`max_tokens`; `"Please run /login"`→authRequired;
`is_error`→internalError); `refusal`→emit explanation + `refusal`; `error_max_*`→`max_turn_requests`;
`cancelled`→`cancelled`.

**`can_use_tool` permission (2487):** offers exactly `allow_always` / `allow_once` / `reject_once`
— **never `reject_always`**. `allow_always`→`updatedPermissions` (SDK suggestions or `addRules`).
`updatedInput` passed through unchanged (except `AskUserQuestion` folds in answers). Special:
`ExitPlanMode`→mode options + `setMode`; `bypassPermissions`→auto-allow.

## Tool rendering (`tools.ts`)

`Task/Agent`→`think`; `Bash`→`execute` (terminal via `_meta` if client opts in); `Read`→`read`;
`Write`/`Edit`→`edit` (`{type:"diff"}`); `Glob`/`Grep`→`search`; `WebFetch`/`WebSearch`→`fetch`;
`TodoWrite`→`think` (a separate `plan` `session/update` variant is emitted via the task/plan hooks —
not the ToolKind); `ExitPlanMode`→`switch_mode`; default→`other`. **`delete`/`move` kinds never
used.** Real edit diffs come from an injected **PostToolUse hook** (`structuredPatch`); terminals
use a `_meta.terminal_info/terminal_output/terminal_exit` side-channel (codex-acp style).

## Extension points (the seams we use)

1. **`pathToClaudeCodeExecutable: process.env.CLAUDE_CODE_EXECUTABLE ?? claudeCliPath()`** (3116) —
   set `CLAUDE_CODE_EXECUTABLE` to a wrapper → **stream-json shim is supported**. `CLAUDE_CONFIG_DIR`
   honored too.
2. **Library exports** (`lib.ts`): `runAcp`, `ClaudeAcpAgent`, `toAcpNotifications`,
   `streamEventToAcpNotifications`, `toolInfoFromToolUse`, … → fork/extend without re-reading stdio.
3. **`emitRawSDKMessages`** (true | filter list) → `extNotification("_claude/sdkMessage", {sessionId,
   message})` (1261) — opt-in **raw every-SDK-message** feed. The richest escape hatch.
4. **`NewSessionMeta._meta.claudeCode.options`** (312) — pass a whole SDK `Options` per session
   (hooks, mcpServers, env, systemPrompt, agent, extraArgs, …); a few fields force-overridden.
5. **`_meta` on notifications** — already used (`_claude/rateLimit`, terminal `_meta`,
   `_meta.claudeCode.*` capabilities). Sanctioned carrier for Claude-specific extras.
6. Injects its own hooks (PostToolUse diffs, Task→plan) and merges client MCP servers.

## Lossiness — what it drops (our enhancement targets)

> Re-derived strictly. These are heterogeneous (subtype-drops, ToolKind underuse, flattening). Each
> is tagged by where it's recoverable: **[L]**=local stream-json (Form A/B), **[MA]**=Managed-Agents
> wire only, **[?]**=presence on the local wire not yet confirmed. Not a fixed "12".

1. **Per-model `modelUsage`** [L] — only `contextWindow` consumed; per-model token/cost split discarded.
2. **Cache-token detail** [L] — collapsed to a single `used` in `usage_update`; **but the
   cache split DOES already reach a neutral client in the `session/prompt` *response* `usage`**
   (`cachedReadTokens/cachedWriteTokens`). So the gap is the *streaming* `usage_update`, not the turn total.
3. **Cost only at turn end**, gated on `lastAssistantTotalUsage≠null` (some turns emit none); no
   incremental cost. [L] — **requires a fork to fix** (native suppression, not augmentable via `_meta`).
4. **Dropped `system` subtypes** [L]. Three distinct code groups: (a) `plugin_install`,
   `notification`, `api_retry`, `thinking_tokens`, `model_refusal_fallback` — the *only* ones under
   the `// Todo: process via status api` comment (acp-agent.ts:1523); (b) `hook_started/progress/
   response`, `files_persisted`, `task_*` — a separate **uncommented** no-op (1489-1497);
   (c) `worker_shutting_down` — adapter-internal (Remote-Control), **NOT a local stream-json subtype**
   [MA/internal — out of scope for local recovery].
5. **Subagent (Task) prose/reasoning dropped** [L] — only the parent tool_call shown.
6. **`rate_limit_event`** only as opaque `_meta`, and only if usage non-null else dropped. [L]
7. **`mirror_error`** (history-persist failure ≈ data loss) **logged only**, never surfaced. [L]
8. **Rewind/fork-by-message** plumbed (`messageIdToUuid`) but "NOT READ YET" / unexposed. [L]
9. `tool_use_summary`, `auth_status`, `prompt_suggestion` top-level messages dropped. [?] — local-wire
   presence not established by the protocol report; verify before treating as recoverable.
10. **ToolKind underuse** [L] — no `delete`/`move`; deletions/renames lose semantic intent.
11. **Content blocks dropped/flattened** [L]: `document`, `search_result`, `container_upload`,
    `compaction`, `advisor_tool_result`, web-search/fetch results → one-line text; URL/file images → `[image: …]`.
12. **No telemetry/status-API stream** [L] — overlaps #4; operator-facing (a sink, not ACP).

The local-recoverable, additive ones (#1–7, 10, 11) are our v1 enhancement surface; #8 (rewind),
#9 (`[?]`), and #12 (operator sink) are deferred/conditional. Encoding strategy:
[`enrichment-encoding.md`](enrichment-encoding.md).
