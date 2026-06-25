# Claude Agent SDK ↔ `claude` binary — complete wire protocol

> Part of `exp/cc-internals/` — this session's reverse-engineering of Claude Code internals. Scripts cited as `../tools/…` live in this item. Raw extracted data and large capture artifacts (`refs/claude-code-2.1.175/…` — `bundle.js`, `strings-n6.txt`, `*.raw`, `*.jsonl`, `*.log`) are **local-only / gitignored** (proprietary-derived); regenerate them with the tools. Builds: CLI 2.1.175 (static extract + live capture; the static binary was the file mislabeled `2.1.92`, since corrected).

How `@anthropic-ai/claude-agent-sdk` (bundled in the VSCode extension, and the public SDK) drives a
**local** Claude Code session: it spawns the `claude` binary and exchanges newline-delimited JSON
over the child's stdio. This document is the protocol on that pipe.

**Sources:** static extraction of the binary's zod schemas (`bundle.js`, message-union region
≈bytes 12.41M–12.49M) + live capture through the stdio-tee proxy (`tools/cli-proxy.mjs`, build
2.1.175). Schema field names are quoted from the binary's own zod (`k` = zod). Payloads marked
**(opaque)** are `k.unknown()` passthroughs to the Anthropic Messages SDK types.

> Scope: this is the **local** channel (SDK spawns the CLI). It is *not* the IDE WebSocket channel
> (editor MCP tools — see `ide-cli-ipc-channels.md`) nor the cloud managed-agents API
> (`/v1/sessions/.../events`, where `session.status_*` live — see `claude-remote-3rd/sessions/` (peer's item) + `refs/claude-code-2.1.175/managed-agents-docs/`).

---

## 1. Transport, spawn, framing

- **Spawn:** the SDK launches `options.pathToClaudeCodeExecutable` as a child process with
  `stdio:["pipe","pipe","inherit"]` and args including:
  `--output-format stream-json --input-format stream-json --verbose`
  (+ `--include-partial-messages` for streaming deltas; `--print`/`-p` for one-shot). It sets
  `CLAUDE_CODE_ENTRYPOINT=sdk-ts` and deletes `NODE_OPTIONS`.
- **Framing:** one `JSON.stringify(obj) + "\n"` per frame, both directions. The binary sets
  `process.stdin.setEncoding("utf8")` and parses line by line. `--input-format` accepts only
  `text` or `stream-json`.
- **Directions:** SDK→binary on the child's **stdin**; binary→SDK on the child's **stdout**.
  stderr is inherited (human logs), not protocol.
- **Common fields:** most frames carry `uuid:string` (wire id) and `session_id:string`.

## 2. A real turn (captured via `tools/cli-proxy.mjs`)

Input (SDK→binary), one line:
```json
{"type":"user","message":{"role":"user","content":"Count from 1 to 4, one number per line, nothing else."}}
```
Output (binary→SDK), in order — with `--include-partial-messages`:
```
system  / hook_started     (×3)      ← SessionStart hooks firing
system  / hook_response    (×3)
system  / init                       ← session handshake (tools, model, cwd, mcp_servers, …)
system  / status
stream_event / message_start
stream_event / content_block_start
stream_event / content_block_delta   (×2)   ← raw Anthropic SSE deltas, wrapped
stream_event / content_block_stop
stream_event / message_delta
stream_event / message_stop
assistant                            ← the assembled assistant message
result  / success                    ← TURN TERMINATOR
```
Real `result` frame (trimmed):
```json
{"type":"result","subtype":"success","is_error":false,"duration_ms":3206,"duration_api_ms":2846,
 "ttft_ms":3046,"num_turns":1,"result":"1\n2\n3\n4","stop_reason":"end_turn",
 "session_id":"ca5a37fc-…","total_cost_usd":0.4751,
 "usage":{"input_tokens":39118,"cache_creation_input_tokens":44687,"cache_read_input_tokens":0,
          "output_tokens":9,"service_tier":"standard", …}}
```
**Busy/idle derive directly from this stream:** a turn is *busy* from the first frame after input
until the `result` frame, which marks *idle*. (`session.status_*` are NOT on this wire — those are
the cloud API.)

## 3. Direction model

| Frame / subtype | Direction |
|---|---|
| `user` | **SDK→binary** (input; also replayed back on resume) |
| `assistant`, `stream_event`, `system.*`, `result` | **binary→SDK** (output) |
| `control_request`: `initialize`, `interrupt`, `set_model`, `set_permission_mode`, `set_max_thinking_tokens`, `mcp_message`, `mcp_call`, `get_*`, `read_file`, `rewind_files`, `register_repo_root`, `reload_*`, `stop_task`, `background_tasks`, `submit_feedback`, … | **SDK→binary** (commands/queries) |
| `control_request`: `can_use_tool`, `hook_callback`, `request_user_dialog`, `elicitation` | **binary→SDK** (callbacks) |
| `control_response` | answer to whichever side sent the request (correlated by `request_id`) |
| `control_cancel_request` | either side cancels its own open request |

The control channel is **bidirectional and trusted** (no permission checks on its subtypes).

## 4. Data-plane messages

### 4.1 `user` (SDK→binary input)
- `type:"user"`, `message`(opaque `{role,content}`), `parent_tool_use_id:string|null`
- optional: `isSynthetic`, `tool_use_result`, `priority:enum["now","next","later"]`,
  `shouldQuery:bool` (false → append to transcript without triggering a turn; merges into the next
  querying user message), `timestamp`, `is_meta`, `is_compact_summary`, `permission_mode`,
  `image_paste_ids:number[]`, `plan_content`, `source_tool_use_id`, `mcp_meta`, …
- **Streaming input** supported (NDJSON on stdin); `--include-partial-messages` enables partial frames.

### 4.2 `assistant` (binary→SDK)
- `type:"assistant"`, `message`(opaque Anthropic assistant msg), `parent_tool_use_id:string|null`
- `error?:enum["authentication_failed","oauth_org_not_allowed","billing_error","rate_limit","overloaded","invalid_request","model_not_found","server_error","unknown","max_output_tokens"]`
- `request_id?`, `supersedes?:uuid[]` (refusal-fallback replaces prior deliveries),
  `subagent_type?`, `task_description?`, `api_error_status?`

### 4.3 `stream_event` (binary→SDK, partial streaming)
- `type:"stream_event"`, `event`(opaque — a raw Anthropic SSE event: `message_start`,
  `content_block_start/delta/stop`, `message_delta`, `message_stop`), `parent_tool_use_id:string|null`,
  `ttft_ms?`

### 4.4 `system` (binary→SDK) — discriminated on `subtype` (~38)
Full subtype set: `init, compact_boundary, hook_started, hook_response, hook_progress,
notification, status, informational, thinking, thinking_tokens, turn_duration, post_turn_summary,
away_summary, stop_hook_summary, api_error, api_metrics, api_retry, model_fallback,
model_refusal_fallback, permission_denied, permission_retry, mirror_error, memory_recall,
memory_saved, commands_changed, file_snapshot, files_persisted, plugin_install,
scheduled_task_fire, session_state_changed, agents_killed, elicitation_complete,
local_command_output, task_started, task_updated, task_progress, task_notification, task_summary`.
Key shapes:
- **`init`**: `claude_code_version`, `cwd`, `tools:string[]`, `model`, `permissionMode`,
  `mcp_servers:[{name,status}]`, `slash_commands:string[]`, `skills:string[]`,
  `plugins:[{name,path,source?}]`, `output_style`, `apiKeySource`, `betas?`, `agents?`,
  `memory_paths?:{auto?,team?}`
- **`compact_boundary`**: `compact_metadata:{trigger:enum["manual","auto"],pre_tokens,post_tokens?,duration_ms?,messages_summarized?,…}`, `logical_parent_uuid?`
- **`hook_started`**: `hook_id, hook_name, hook_event`
- **`hook_response`**: `hook_id, hook_name, hook_event, output, stdout, stderr, exit_code?, outcome:enum["success","error","cancelled"]`
- **`notification`**: `key, text, priority:enum["low","medium","high","immediate"], color?, timeout_ms?`

### 4.5 `result` (binary→SDK) — the turn terminator
**success**: `subtype:"success"`, `duration_ms`, `duration_api_ms`, `ttft_ms?`, `is_error`,
`num_turns`, `result:string`, `stop_reason:string|null`, `total_cost_usd`, `usage`(opaque),
`modelUsage:record`, `permission_denials:[]`, `structured_output?`, `deferred_tool_use?`,
`fast_mode_state?`, `uuid`, `session_id`.
**error**: `subtype:enum["error_during_execution","error_max_turns","error_max_budget_usd","error_max_structured_output_retries"]`, plus `errors:string[]` and the timing/usage fields (no
`result`/`structured_output`).

## 5. Control plane

### 5.1 Envelope
```json
{"type":"control_request","request_id":"<uuid>","request":{"subtype":"…", …}}
{"type":"control_response","response":{"subtype":"success","request_id":"…","response":{…},
      "pending_permission_requests":[…],"pending_user_dialog_requests":[…]}}
{"type":"control_response","response":{"subtype":"error","request_id":"…","error":"<msg>", …}}
{"type":"control_cancel_request","request_id":"<uuid>"}
```
- `request_id` = `crypto.randomUUID()` from the sender; the sender keeps a `pendingControlResponses`
  Map and resolves/rejects on the matching `control_response`.
- Every `control_response` piggybacks `pending_permission_requests` + `pending_user_dialog_requests`
  so a reconnecting peer can re-sync outstanding callbacks.
- `control_cancel_request` abandons a still-open request (e.g. a pending `can_use_tool`).

### 5.2 `initialize` (SDK→binary) — the handshake
`{subtype:"initialize", hooks?, sdkMcpServers?:string[], jsonSchema?, systemPrompt?:string[],
appendSystemPrompt?, agents?, toolAliases?, skills?:string[], excludeDynamicSections?, title?, …}`.
`hooks` maps each event name → `[{matcher?, hookCallbackIds:string[], timeout?}]`. Hook event names
(30): `PreToolUse, PostToolUse, PostToolUseFailure, PostToolBatch, Notification, UserPromptSubmit,
UserPromptExpansion, SessionStart, SessionEnd, Stop, StopFailure, SubagentStart, SubagentStop,
PreCompact, PostCompact, PermissionRequest, PermissionDenied, Setup, TeammateIdle, TaskCreated,
TaskCompleted, Elicitation, ElicitationResult, ConfigChange, WorktreeCreate, WorktreeRemove,
InstructionsLoaded, CwdChanged, FileChanged, MessageDisplay`.

### 5.3 `can_use_tool` (binary→SDK callback) — the permission gate
Request: `{subtype:"can_use_tool", tool_name, input:record, tool_use_id, display_name?,
description?, permission_suggestions?, blocked_path?, decision_reason?,
decision_reason_type?:enum["rule","mode","hook","classifier","safetyCheck",…], classifier_approvable?}`.
SDK answers inside `control_response.response` with a union:
```
{behavior:"allow", updatedInput?:record, updatedPermissions?:Rule[], toolUseID?, decisionClassification?}
{behavior:"deny",  message:string, interrupt?:bool, toolUseID?, decisionClassification?}
```
`updatedPermissions`/`permission_suggestions` items are a discriminated union on `type`:
`addRules | replaceRules | removeRules | setMode | addDirectories | removeDirectories`, each with
`{rules|mode|directories, behavior?, destination}`.

### 5.4 `hook_callback` (binary→SDK callback) — runs SDK-registered hooks
`{subtype:"hook_callback", callback_id, input:<per-event hook input>, tool_use_id?}`. `callback_id`
maps back to the `hookCallbackIds` registered in `initialize`. SDK returns the hook decision in the
`control_response`.

### 5.5 Other SDK→binary control commands (selected)
`interrupt {reason?}` (→ turn AbortSignal); `set_permission_mode {mode:enum["default","acceptEdits",
"bypassPermissions","plan","dontAsk","auto"], ultraplan?}`; `set_model {model?}`;
`set_max_thinking_tokens {max_thinking_tokens:number|null}`; `mcp_message {server_name, message}`
(JSON-RPC to a caller-provided SDK MCP server); `mcp_call {tool:"mcp__srv__tool", arguments?}`
(invoke an MCP tool with no model turn); `get_context_usage`/`get_session_cost`/`get_usage`/
`get_settings`/`get_binary_version` (`{}`); `read_file {path, max_bytes?, encoding?}`;
`rewind_files {user_message_id, dry_run?}`; `register_repo_root {directory, reload_*?}`;
`stop_task {task_id}`; `background_tasks {tool_use_id?}`; `submit_feedback {description, surface?}`;
`message_rated {messageUuid, sentiment:enum["positive","negative"], surface?}`.

### 5.6 Other binary→SDK callbacks
`request_user_dialog {dialog_kind, payload, tool_use_id?}` (SDK answers `{behavior:"cancelled"}` for
unknown kinds); `elicitation {mcp_server_name, message, mode:enum["form","url"]?, url?, requested_schema?, …}`.

## 6. Lifecycle

1. **Spawn** binary with stream-json flags; SDK sends `control_request:initialize` (hooks, SDK MCP
   servers, system-prompt overrides, agents, skills).
2. Binary emits `system:init` (capabilities snapshot) + any `SessionStart` `hook_started`/`hook_response`.
3. SDK writes a `user` frame → **turn begins (busy)**.
4. Binary streams `stream_event` deltas (if `--include-partial-messages`) and `assistant` messages;
   for each tool the model wants, it sends `control_request:can_use_tool` → SDK replies allow/deny;
   for registered hooks it sends `control_request:hook_callback`.
5. Binary emits `result` (`success` or an error subtype) → **turn ends (idle)**.
6. SDK may send more `user` frames (multi-turn), `interrupt`, `set_*`, `get_*` at any time.
7. Closing the child's stdin ends the session; both sides flush `pendingControlResponses`.

## 7. Notes & caveats

- **Opaque payloads** (`k.unknown()`): `user.message`, `assistant.message`, `stream_event.event`,
  `result.usage`, `mcp_message.message` — these defer to the Anthropic Messages SDK types, not
  re-declared here.
- **Version note:** the static schema extract and the live capture are the **same build, 2.1.175**
  (the static binary's file was mislabeled `2.1.92` — corrected; no drift between them). Field
  sets still evolve between releases — re-extract (`extract.mjs` + grep the union region) before relying
  on exact fields. This is a **semi-internal** protocol with no public-API stability guarantee.
- **Reproduce / sniff:** `tools/cli-proxy.mjs` is a minimal tee; `tools/proto-sniff.mjs` is the
  full protocol-aware sniffer (per-frame decode, `--filter`/`--exclude`, `request_id` correlation,
  busy/idle, exit summary). Point `pathToClaudeCodeExecutable` or PATH at either to log both
  directions. Driving the binary directly exercises only the data plane; the **control plane**
  (initialize / can_use_tool / hook_callback) appears only when a real SDK drives it.
