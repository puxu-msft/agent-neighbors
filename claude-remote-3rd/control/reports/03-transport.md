# 03 — Transport (poll loop + SSE/POST data plane)

> Line numbers reference `refs/claude-code-2.1.191/app.pretty.js`. **[C]** certain, **[I]** inferred.
> (Some constants were first located by byte offset in the raw bundle; names like `mbt`/`LMf` are the minified
> identifiers — grep them in `app.pretty.js`.)

There are **two independent subsystems**, not one duplex socket.

## 1. Control-plane poll loop (`m1o` / `runBridgeLoop`)

**Inbound work:** `GET ${baseUrl}/v1/environments/{environmentId}/work/poll` — a **short poll with client-side
interval** (server returns immediately; empty body = no work), `timeout: 10000`, optional
`params:{reclaim_older_than_ms}`. A work item is `{ id, secret(base64url), data:{type:"session"|...} }`. Ack via
`POST …/work/{id}/ack`. [C]

> This is the **same environment work-queue** the public Managed Agents API documents for self-hosted workers
> (`GET /v1/environments/{id}/work/stats`, `POST …/work/{wid}/stop`, `reclaim_older_than_ms`, `WorkPoller`) —
> see `claude-remote-3rd/sessions/refs/.../managed-agents-docs/MA-self-hosted-sandboxes.md`. RC's bridge poll loop is that
> mechanism with the Anthropic-shipped `claude` CLI as the worker. The shared `reclaim_older_than_ms` name (here in
> `mbt` below; there in the SDK `WorkPoller`) pins it as one subsystem.

**Interval config** (`mbt`, defaults; overridable by Statsig gate `tengu_bridge_poll_interval_config`):

```js
{ poll_interval_ms_not_at_capacity: 2000,
  poll_interval_ms_at_capacity:    600000,
  non_exclusive_heartbeat_interval_ms: 0,           // 0 ⇒ "heartbeat mode" normally OFF
  multisession_poll_interval_ms_not_at_capacity: 2000,
  multisession_poll_interval_ms_at_capacity: 600000,
  reclaim_older_than_ms: 5000,
  session_keepalive_interval_v2_ms: 120000 }
```

Poll ~**2 s** below capacity; at capacity either enter heartbeat mode (only if the heartbeat interval > 0) or sleep
up to **600 s**. [C]

**Error backoff + give-up** (`LMf`): two budgets, both give up at **600000 ms = 10 min** (the docs' "~10-minute
outage" timeout):

```js
{ connInitialMs:2000, connCapMs:120000, connGiveUpMs:600000,
  generalInitialMs:500, generalCapMs:30000, generalGiveUpMs:600000 }
```

Backoff doubles with ±25 % jitter; emits `tengu_bridge_poll_give_up{error_type,elapsed_ms}` on give-up. A gap >
`connCapMs*2` is treated as system-sleep and **resets** the error budget. [C]

## 2. Data-plane transport (`Cjo` builds it; `_7t` in + `h7t` out)

Built around the code-session base `{api_base_url}/v1/code/sessions/{sessionId}` (`hKt`):

```js
let inUrl = base + "/worker/events/stream";       // INBOUND SSE
let sse   = new _7t(inUrl, …, initialSequenceNum);     // SSE reader
let out   = new h7t(sse, new URL(base), {heartbeatIntervalMs, onEpochMismatch, …});  // POST writer
connect(){ if(!outboundOnly) sse.connect();  out.initialize(epoch); }
```

### Inbound — SSE reader (`_7t` / "SSETransport")

`GET …/worker/events/stream`, `Accept: text/event-stream`, `anthropic-version: 2023-06-01`. **Resume by sequence
number, two ways:** query `from_sequence_num=<n>` **and** header `Last-Event-ID: <n>`. Each SSE frame: `id` = integer
seq, `event:` honored only for `client_event` (also recognizes `ephemeral_event`, `catch_up_truncated`,
`session_update`, `delivery_update`), `data` = JSON envelope (report 04). Dedup via a `seenSequenceNums` Set (cap 1000,
trims to `last-200`); `lastSequenceNum` advances monotonically. [C]

Inbound reconnect (self-contained): backoff base `1000` cap `30000` ±25 % jitter; **liveness timeout `45000` ms** —
no frame in 45 s ⇒ abort + reconnect; permanent statuses `{401,403,404}` ⇒ close, no retry. [C]

### Outbound — POST writer (`h7t` / "CCRClient")

All client→server traffic is HTTP POST batched by an uploader (base 500 ms / cap 30 s / jitter 500 ms):

- `POST …/worker/events` — durable client events (batch ≤100, ≤10 MB)
- `POST …/worker/internal-events`
- `POST …/worker/events/delivery` — `{event_id,status}` acks (batch ≤64)
- `PUT …/worker` — `{worker_status, worker_epoch, requires_action_details?, external_metadata?}`
- `POST …/worker/heartbeat` — `{session_id, worker_epoch}`

`initialize(epoch)` does `PUT /worker` (≤10 retries) then starts the heartbeat. **`worker_epoch`** (from the worker
register / bridge creds) gates everything: a **409 epoch mismatch** ⇒ `onEpochMismatch` ⇒ close (synthetic code 4090)
for poll-loop recovery. [C]

## 3. Reattach / reconnect (resume by sequence number)

**(a) Process-spawn reattach via env** (`txe`): a parent tells a freshly-spawned child to resume:

```js
{ CLAUDE_BRIDGE_REATTACH_SESSION: <sessionId>,
  CLAUDE_BRIDGE_REATTACH_SEQ:     <lastSeq>,        // resume the SSE stream from here
  CLAUDE_BRIDGE_REATTACH_OUTBOUND_ONLY: "1" }       // default ON ⇒ child only POSTs, no inbound SSE
```

At REPL startup these are read **once then deleted**; if unset, fall back to a persisted on-disk **bridge pointer**
(`Reattaching to persisted bridge session … at seq …`). `OUTBOUND_ONLY` sets `outboundOnly` ⇒ `Cjo` skips
`sse.connect()` (the original process owns inbound). [C]

**(b) In-session resume**: `reattachSequenceNum` is threaded straight into the transport as `initialSequenceNum`, so
the server resumes from `from_sequence_num`/`Last-Event-ID` and the client dedups by seq — **missed messages are
replayed by sequence number.** If reattach creds come back null, fall back to a fresh session
(`bridge_repl_v2_reattach_fallback`). The poll-loop daemon also has `POST …/bridge/reconnect {session_id}` to re-queue
a session whose token expired. [C]

## 4. The three heartbeats (don't confuse them)

| Heartbeat | Where | Cadence | Carrier |
|---|---|---|---|
| Poll-loop "heartbeat mode" | control plane, at-capacity | `non_exclusive_heartbeat_interval_ms` (default **0 = off**) | `POST …/work/{wid}/heartbeat` → `{lease_extended,state}`; 401/403 ⇒ `reconnectSession` |
| CCRClient transport heartbeat | data plane | `EVf = 20000` ms (±jitter), single-flight | `POST …/worker/heartbeat {session_id,worker_epoch}` |
| Activity keepalive | data plane, gated | `Mcl = 30000` ms timer, only if `CLAUDE_CODE_REMOTE_SEND_KEEPALIVES` truthy | enqueues `{type:"keep_alive"}` event |

(`session_keepalive_interval_v2_ms:120000` in `mbt` is a third advertised cadence whose consumer was not pinned — **[I]**.) [C]

## 5. Direction map

| Direction | Carrier | Path | Method |
|---|---|---|---|
| server→daemon: "spawn this session" | poll loop | `…/work/poll` | GET (2 s) |
| daemon→server control | poll loop | `…/work/{id}/ack|stop|heartbeat`, `…/bridge/reconnect`, `…/sessions/{id}/archive` | POST |
| server→CLI: user input, control_request | SSE reader | `…/v1/code/sessions/{id}/worker/events/stream` | GET SSE (resume by seq) |
| CLI→server: assistant output, state, acks | POST writer | `…/worker/events`, `/internal-events`, `/events/delivery`, `PUT /worker`, `/worker/heartbeat` | POST/PUT |

`CLAUDE_BRIDGE_REATTACH_OUTBOUND_ONLY=1` ⇒ a reattached process is POST-only. `CLAUDE_CODE_POST_FOR_SESSION_INGRESS_V2`
is in the env allowlist but its consumer wasn't located — direction effect **[I]/unverified**. [C]

## Open questions

- `session_keepalive_interval_v2_ms` consumer not found.
- v1 WS framing (`VVl`, `…/session_ingress/ws/`) not traced (v2 SSE is the live path).
- `tengu_bridge_reattach_*` `W(...)` literals not found in carried windows (only `xn(...)` string-events) — naming may
  differ.
