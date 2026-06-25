# 04 — Message protocol catalog

> Line numbers reference `refs/claude-code-2.1.191/app.pretty.js`. **[C]** certain, **[I]** inferred. The bridge wire
> payloads **are** the Agent SDK stream-json control protocol wrapped in an SSE/POST envelope.

## Envelope

### Inbound SSE frame (server→worker)

SSE `event:` is always `client_event`; `data:` is JSON:

```js
{ sequence_num, event_id, event_type, source,           // source distinguishes "worker" vs other clients
  device_attestation_status?,
  payload: { type, ... } }                               // payload.type is the real dispatch key
```

`event_type` is a redundant top-level mirror of `payload.type`. `id:` of each SSE frame carries `sequence_num`.
Parsed at line 359242 (worker) / 322452 (client). [C]

### Outbound (worker→server) bodies

```js
POST …/worker/events           { worker_epoch, events:[ { payload, ephemeral?, historical? } ] }   // batch ≤100, ≤10MB
POST …/worker/internal-events  { worker_epoch, events:[ { payload, is_compaction?, session_agent_id?, preserved_event_ids? } ] }
POST …/worker/events/delivery  { worker_epoch, updates:[ { event_id, status } ] }                  // status received|processing
PUT  …/worker                  { worker_epoch, worker_status, requires_action_details?, external_metadata?, internal_metadata? }
POST …/worker/heartbeat        { session_id, worker_epoch }
```

`toClientEvent` wraps each outbound payload: `{ payload:{...sdkMessage, uuid}, historical?, ephemeral? }`. Stream
deltas are coalesced and flushed `ephemeral:true`. The **remote client** (phone/web) sends user input on a *different*
path: `POST /v1/code/sessions/{id}/events {events:[{payload}]}` (line 88508); rename `PUT /v1/code/sessions/{id}
{title}`; plus `…/mark_read`, `…/client/presence`. [C]

The frame validators are **hand-written type-guards, not zod** (`pGl`, `M$o`, `qLf`/`zLf`, `z$o`, `mRf`). Zod is used
for config/state schemas (notif prefs, usage), not wire frames. The client-mirror passthrough allowlist for
non-worker sources is `q$o = Set{"user","env_manager_log"}`. [C]

## Inbound `payload.type` catalog (client → worker)

| `type` | Fields | Mapping | Anchor |
|---|---|---|---|
| `user` | `{uuid?, session_id, parent_tool_use_id, message:{role:"user", content:string|block[]}, client_platform?, inbound_origin?}` | parsed by `Wrr` → enqueued `h_({value,mode:"prompt",skipSlashCommands:true,bridgeOrigin:true,…})`; if content is an *immediate* local command, run now (see slash, below) | 88520, 360547 |
| `bash_command` | `{uuid?, session_id, command, cwd?}` | built by `iGr`; enters worker SDK input as a `!`-command turn | 88522 |
| `control_request` | `{request_id, request:{subtype,…}, uuid?}` | `zLf` guard → control handlers (below) | 321728 |
| `control_response` | `{response:{subtype:"success"|"error", request_id, response?, error?, pending_permission_requests?, pending_user_dialog_requests?}}` | `qLf` guard; answers worker-issued RPCs (permission/dialog) | 321724, 322688 |
| `control_cancel_request` | `{request_id}` | cancels a pending permission/dialog request | 322674 |
| `env_manager_log` | passthrough | surfaced as `env_log` | 322636 |
| `keep_alive` | `{type:"keep_alive"}` | no-op | 325086 |
| `transcript_mirror` | `{filePath, entries[]}` | batched to disk | 325087 |

## Outbound `payload.type` catalog (worker → client)

These are emitted as SDK stream-json messages verbatim. [C]

| `type` (+subtype) | Meaning | Anchor |
|---|---|---|
| `assistant` | full assistant message `{message:{id,role,model,content:[text|tool_use],usage}, parent_tool_use_id, session_id, uuid}` | 321877 |
| `stream_event` (ephemeral) | streaming deltas (`message_start`, `content_block_start/delta` text/input_json/signature) — buffered+coalesced | 358934 |
| `user` | echo of user/tool_result turns | 321707 |
| `result` | turn complete `{subtype:"success", duration_ms, is_error, num_turns, result, stop_reason, total_cost_usd, usage, permission_denials, …}` → sets `worker_status:"idle"` | 321871 |
| `control_request` | worker asks client to decide (`subtype:"can_use_tool"|"request_user_dialog"`) | 360582 |
| `control_response` | worker answers a client RPC (file_suggestions/read_file/…) | 321806 |
| `control_cancel_request` | withdraw a pending prompt | 359827 |
| `system/worker_shutting_down` | worker exiting `{reason}` | 321875 |
| `system/bridge_status` | "Remote control active" banner `{content,url,upgradeNudge,isMeta}` | 347843 |
| `system/task_summary` | turn summary | 410140 |
| `system/session_state_changed` | `{state}` (when `CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS`) | 410131 |
| `system/thinking_tokens` (ephemeral) | `{estimated_tokens, estimated_tokens_delta}` | 322509 |
| `system` (misc) | `post_turn_summary`, `task_started/progress/updated/notification`, `hook_started/progress/response`, `commands_changed`, `elicitation_complete`, `files_persisted`, `local_command`, … | 406312, 360528 |
| `keep_alive` | liveness | 358860 |

**Worker status** (out-of-band via `PUT /worker`, not an event): `worker_status ∈ {idle, running, requires_action,
archived}`. `requires_action_details = {tool_name, display_tool_name, action_description, raw_command, request_id,
tool_use_id}`. `external_metadata = {pending_action, task_summary, current_branches?, post_turn_summary?, recap?,
goal?}`. Client-side abstraction enum `["busy","shell","idle","waiting"]`. [C]

## SDK control mapping (the bridge IS the SDK control protocol over SSE)

**Worker→client permission prompts.** When the SDK loop needs tool permission it emits
`control_request{subtype:"can_use_tool", tool_name, display_name, input, tool_use_id, description,
permission_suggestions?, blocked_path?}` and tees it into `ke("requires_action", …)` + `reportMetadata({pending_action})`
— **this is what surfaces the prompt remotely and drives push.** The client answers with
`control_response{response:{subtype:"success", request_id, response}}`; the worker's `onResponse` map resolves the
pending tool gate. `control_cancel_request` cancels. [C]

**Client→worker RPCs** (`sendControlRequest` → worker `G4l` switch, line 321763):

| subtype | request | response |
|---|---|---|
| `initialize` | `{supportedDialogKinds}` | `{commands, agents, output_style, available_output_styles, models, account, pid, …}` |
| `set_model` | `{model}` | success/error |
| `set_max_thinking_tokens` | `{max_thinking_tokens, thinking_display}` | success |
| `set_permission_mode` | `{mode}` (gates bypass/auto) | success/error |
| `rename_session` | `{title}` | success/error |
| `set_color` | `{color}` | success/error |
| `file_suggestions` | `{query}` | `{suggestions}` |
| `read_file` | `{path, max_bytes, encoding}` | file content |
| `get_context_usage` / `get_usage` | — | usage |
| `mcp_status` / `mcp_authenticate` / `mcp_oauth_callback_url` / `mcp_reconnect` | `{serverName, redirectUri?}` | mcp state |
| `interrupt` | — | success |
| `side_question` | — | (longer timeout) |

`outboundOnly` mode rejects every subtype except `initialize`. Correlation by `request_id`; the worker dedups its own
issued ids. Telemetry `tengu_sdk_control_roundtrip`. [C]

## Slash commands over the bridge

Inbound `user` messages are queued `skipSlashCommands:true`, so prompt-type slash commands arrive as plain text —
**except the immediate-command fast path**: if `isImmediateCommand(content)` (registry `type === "local"`), it runs
now without enqueue. So the "allowlist" is **structural**: only `type:"local"` commands (`/compact`, `/clear`,
`/config`, `/context`, …) execute remotely; prompt-expanding commands fall through to text. `/mcp` is additionally
reachable via the `mcp_*` control RPCs. Telemetry `tengu_immediate_command_executed{bridgeOrigin:true}`. [C]

## Push notifications (server-driven)

The CLI **never sends a push directly.** It sets `worker_status:"requires_action"` + `pending_action` (via
`PUT /worker`); the **server** turns that into a mobile push per the account's prefs at
`/api/claude_code/notification/preferences`:

```js
{ account_id?, organization_id?,
  preferences:{ feature_preference:{
    bogosort:{enable_email?, enable_push?},              // background-agent push
    code_requires_action:{enable_email?, enable_push?}   // remote-control "input needed" push
  }},
  push_reachability:{ has_active_channel, platforms[], most_recent_token_refresh? } }   // read-only client-side
```

Device/push-token registration is **not** in this bundle (mobile/server side). [C]

## Open questions

- Server-side push delivery payload (APNs/FCM) and push-token registration endpoint — not in this client bundle.
- `bash_command` worker-side execution point not pinned to one line (flows through the same input stream as `user`) — **[I]**.
- Full `internal-events` `payload.type` vocabulary (compaction/subagent) not exhaustively enumerated.
- `source` value enumeration beyond `"worker"` is inferred.
