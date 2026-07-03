// events/config.ts — tunables + key/channel helpers for the MA real-time SSE Redis layer.
// Real-time events flow through Redis Streams (cross-replica), while SQLite remains the durable
// archive + paged-history source. Opt-in: active only when MA_REDIS_URL is set (maRedisEnabled).

const numEnv = (name: string, def: number): number => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : def;
};

// Per-session Redis Stream of events (real-time transport + reconnect cursor). Entry id = <seq+1>-0,
// so the stream id encodes the SQLite per-session seq (see events/fanout.ts).
export const streamKey = (sid: string): string => `ma:events:${sid}`;

// Owner-set liveness marker (TTL, refreshed by the owner beat) — gates cross-replica subscribe.
export const liveKey = (sid: string): string => `ma:live:${sid}`;

// Real-time session registry record (opt-in observability): ma:sess:<sid> = {status, kind, ...}. A
// richer, external-readable mirror of the session's live state — distinct from the bool `ma:live`
// relay gate; SQLite stays the source of truth (see events/contract.md). TTL-refreshed by the beat.
export const sessKey = (sid: string): string => `ma:sess:${sid}`;

// Per-process heartbeat: ma:node:<replicaId> = {started_at, beat_at}, SET EX + refreshed every beat,
// so an external observer sees "MA is alive" even with zero sessions.
export const nodeKey = (replicaId: string): string => `ma:node:${replicaId}`;

// Single pub/sub channel carrying the sid of a session that just got a new event (a low-latency wake).
export const WAKE_CHANNEL = "ma:events";

// Stream retention: XADD MAXLEN ~ this many entries per session. Trimmed events remain in SQLite
// (owner) but a cross-replica reconnect older than this can't replay (documented in contract.md).
export const STREAM_MAXLEN = numEnv("MA_STREAM_MAXLEN", 10000);

// Liveness marker TTL and the owner beat interval that refreshes it. Beat << TTL so a live-but-idle
// session's marker never expires between events; TTL << MA_IDLE_MS so crash detection is timely.
export const LIVE_TTL_S = numEnv("MA_LIVE_TTL_S", 45);
export const MARKER_BEAT_MS = numEnv("MA_MARKER_BEAT_MS", 15000);

// Poll fallback interval for the pump (catches missed pub/sub wakes; wake is a latency optimization,
// poll is the correctness backstop).
export const PUMP_POLL_MS = numEnv("MA_PUMP_POLL_MS", 2000);
