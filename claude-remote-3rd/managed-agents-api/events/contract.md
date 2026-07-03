# events port contract — MA real-time SSE (Redis) vs archive (SQLite)

managed-agents-api delivers session events over SSE. Two layers:

- **Archive = SQLite** (`core/store.ts`, unchanged, ADR-023 synchronous durability): the durable
  event log + the paged history query (`GET /v1/sessions/:id/events`). Per-session `seq` (0-based,
  `MAX(seq)+1`), one writer per session (the owner replica).
- **Real-time = Redis Stream** (`events/fanout.ts`, opt-in via `MA_REDIS_URL`): cross-replica live
  delivery + reconnect cursor. Default (no `MA_REDIS_URL`): in-process `Set` fanout, single-replica,
  zero redis — exactly the pre-existing behaviour.

## Unified cursor = per-session `seq`

- `appendEvent` returns the `seq` it assigned. The SSE wire carries it as the `id: <seq>` line, so a
  client's `Last-Event-ID` is a `seq`.
- Redis Stream entry id = **`<seq+1>-0`** (seq 0 → `1-0`, avoiding the illegal `0-0`). The stream id
  encodes the seq; single-owner keeps it monotonic and collision-free.
- **Reconnect translation (exact):** client last saw `id: L` (stream id `(L+1)-0`); resume =
  `XRANGE ma:events:<sid> (${L+1}-0 +` (the `(` excludes `(L+1)-0` = seq L, includes seq L+1…).
  Never `(L +`. No-redis reconnect: `store.listEventsSince(sid, L, cap)`.

## Delivery (redis mode): produce → XADD → wake → pump → local Set

- `emit` = `appendEvent` (archive, seq) then, per session in seq order (chained so Redis never sees an
  out-of-order stream id), `XADD ma:events:<sid> <seq+1>-0 … MAXLEN ~ N` + `PUBLISH ma:events <sid>`.
- Each replica runs one **pump**: a dedicated `duplicate()`-ed + connected `SUBSCRIBE ma:events`
  connection (never issues XRANGE — that goes on the command singleton) + a `PUMP_POLL_MS` poll
  fallback. On a wake/poll it `XRANGE`s each watched session and fans new entries into that session's
  local subscribers. So in redis mode makeSink/echo do **no** local fanout — same-replica delivery
  also round-trips through Redis (uniform).
- **Terminal is delivered locally-immediate** (the captured `subscribers` Set survives `live.delete`)
  and guarded by a per-replica `terminatedSids` set so a session appends/XADDs **at most one**
  `session.status_terminated` (makeSink vs terminateLive race).

## Per-subscriber delivery: attach → buffer → backfill → flush → live

Each SSE subscriber: attach (live events buffer while `!ready`) → backfill (`XRANGE`/`listEventsSince`
up to the pump's cursor) → flush the buffer through a monotonic seq-guarded `send` (skips any seq
already delivered) → live. The pump's `watch(sid)` seeds a new watch at the current stream end and
returns its cursor seq, so backfill meets the pump's tail with **no gap, no dup**.

## Cross-replica subscribe (relay)

- Owner marks the session live: `SET ma:live:<sid> EX LIVE_TTL` on create + an **event-independent**
  owner beat (`MARKER_BEAT_MS`) refreshes it for every owned (cloud|bridge, never relay) session — so
  a live-but-**idle** session's marker never expires (`LIVE_TTL ≪ MA_IDLE_MS`).
- A non-owner replica whose SSE endpoint misses `live.get(sid)` but sees `EXISTS ma:live` creates a
  `{kind:'relay'}` Live entry and relays the Stream via the pump. GC'd when its last subscriber leaves.
- **Owner crash** → no beat → `ma:live` expires ≤ `LIVE_TTL`; the pump's poll marker-check closes each
  relay's streams with a synthetic terminal. `reconcileOnBoot` also DELs stale markers for orphans.
- **Out of scope (session-lifecycle #3):** `POST /events` (driving), `terminate`/`archive`, idle
  reclaim, and catalog/status `GET` stay owner-local. A relay replica returns 404 for `POST /events`.

## Known bounds (documented, accepted)

- **Cross-replica reconnect is bounded by `STREAM_MAXLEN`.** A non-owner has no SQLite copy of the
  session's events; a reconnect older than the Stream's retention can't replay (the owner's SQLite has
  it but is unreachable pre-#3).
- **Non-atomic dual write → stream may have gaps.** `emit` does `appendEvent` (durable, fixes seq)
  then `XADD`; an XADD failure leaves that seq in SQLite but not the Stream, so **stream ids may be
  non-contiguous** — reconnect logic must not assume contiguity (it keys on `id:`/seq, tolerating gaps).
  Best-effort real-time + durable archive.
- **Same-replica real-time costs one Redis round-trip** (produce→XADD→pump→Set) — the deliberate price
  of "all real-time via Redis"; the no-redis default has none.
- **Single-owner-per-session** is a hard premise (seq generation + stream-id monotonicity). #3 (session
  ownership transfer) must preserve it.

## Config (env)

`MA_REDIS_URL` (enable gate, presence) · `REDIS_URL`/`MA_REDIS_URL` (connection target) ·
`MA_STREAM_MAXLEN` (10000) · `MA_LIVE_TTL_S` (45) · `MA_MARKER_BEAT_MS` (15000) · `MA_PUMP_POLL_MS`
(2000). rc-bridge's `RC_REDIS_URL` work-queue gate is **independent** — neither arms the other.

## Real-time session registry (`ma:sess` + `ma:node`) — additive observability

A separate, **additive** publish of each session's real-time state to Redis (ADR-025 amendment),
for external observers reading Redis directly. Distinct from the `ma:live` relay gate.

- **`ma:sess:<sid>`** = `{ status, kind, agent_id, environment_id, created_at, updated_at }`.
  `SET ... EX MA_LIVE_TTL_S`, written on **create** (=idle) + **every makeSink event** (full-record
  overwrite — `status` advances on running/idle/terminal, `updated_at` bumps on any activity) +
  **terminateLive**. Beat bumps TTL via `EXPIRE` (no per-tick record rewrite). Terminal writes a
  fresh-TTL `terminated` record (grace window for observers), then the beat stops refreshing it
  (session left `live`) → expires ≤ TTL.
- **`ma:node:<replicaId>`** = `{ started_at, beat_at }`, `SET ... EX`, fired immediately at startup +
  each beat → "MA is online" even with zero sessions. `replicaId` is a salted id (deterministic in
  tests). DEL on shutdown.

**Two keys, two jobs (do not conflate).** `ma:live:<sid>` (bool) is the SSE **relay liveness gate**
— unchanged, DEL'd on terminal so the pump's marker-check only synthesizes a close on true crash.
`ma:sess:<sid>` (record) is the **observability mirror** — it carries a `terminated` status briefly
for observers. They are written at the same points but never coupled; unifying them (and solving the
stream-terminal↔record-terminal happens-before) is a future multi-replica concern.

**Best-effort, not truth.** `ma:sess.status` and `SessionObj.status` are written independently
(both best-effort inside `redisOn()`); crash / redis blip can leave a transient mismatch. Truth is
always SQLite; the TTL guarantees the mirror self-cleans. **Single-instance the registry has no
MA-internal consumer** (the relay is dead code with one process) — its consumer is external tooling.
Extra tunables: `MA_LIVE_TTL_S` / `MA_MARKER_BEAT_MS` (shared with the marker beat).
