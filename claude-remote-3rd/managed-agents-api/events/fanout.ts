// events/fanout.ts — the MA real-time Redis layer. SQLite stays the durable archive; Redis Streams
// carry real-time events cross-replica. Three pieces:
//   - makeEmit:        appendEvent (durable, assigns seq) + XADD (Stream, id=<seq+1>-0) + PUBLISH wake.
//   - makeReplicaPump: per-replica pump — SUBSCRIBE wake + XRANGE (+ poll fallback) → local subscribers.
//   - startLiveMarkerBeat: event-independent owner beat refreshing ma:live so idle-live sessions stay marked.
// All opt-in: the caller only wires these when maRedisEnabled(). See events/contract.md.
import type { Store } from "../core/store";
import type { MaEvent } from "../core/types";
import { createLogger } from "../../shared/log.mjs";
import { getRedisClient, getSubscriberClient, type RedisLike } from "../../shared/redis/conn.mjs";
import { streamKey, liveKey, sessKey, nodeKey, WAKE_CHANNEL, STREAM_MAXLEN, LIVE_TTL_S, MARKER_BEAT_MS, PUMP_POLL_MS } from "./config";

const log = createLogger("managed-agents-api.fanout");

type Subscriber = (e: MaEvent, seq: number) => void;
const seqOfStreamId = (id: string): number => Number(id.split("-")[0]) - 1; // XADD id <seq+1>-0 ↔ seq

// Read a Stream range by seq for SSE reconnect backfill: events with seq in (afterSeq, throughSeq],
// in order, each with its seq. Mirrors store.listEventsSince but from the Redis Stream (cross-replica).
export async function readStreamRange(sid: string, afterSeq: number, throughSeq: number): Promise<{ seq: number; event: MaEvent }[]> {
  if (throughSeq <= afterSeq) return [];
  const out: { seq: number; event: MaEvent }[] = [];
  try {
    const c = await getRedisClient();
    // exclusive start `(<afterSeq+1>-0` (that stream id is seq=afterSeq), inclusive end `<throughSeq+1>-0`.
    const entries = await c.sendCommand(["XRANGE", streamKey(sid), `(${afterSeq + 1}-0`, `${throughSeq + 1}-0`]);
    if (!Array.isArray(entries)) return out;
    for (const entry of entries as [string, string[]][]) {
      const [id, fields] = entry;
      const di = fields.indexOf("d");
      if (di < 0) continue;
      try { out.push({ seq: seqOfStreamId(id), event: JSON.parse(fields[di + 1]) as MaEvent }); }
      catch (e) { log.warn("backfill.bad_entry", { sid, id, err: String(e) }); }
    }
  } catch (e) { log.warn("backfill.xrange_failed", { sid, err: String(e) }); }
  return out;
}

// An event emitter: appendEvent (sync, assigns per-session seq) + best-effort redis publish. Returns the
// seq synchronously (used by the no-redis local fanout for the id: line). In redis mode the XADD+PUBLISH
// is chained per-session so entries are written in seq order (Redis rejects an out-of-order stream id);
// the chain is fire-and-forget best-effort — a failed XADD misses real-time but the event is archived.
export function makeEmit(store: Store, redisEnabled: () => boolean) {
  const tails = new Map<string, Promise<void>>(); // per-session XADD serialization
  return function emit(sid: string, event: MaEvent): number {
    const seq = store.appendEvent(sid, event);
    if (redisEnabled()) {
      const terminal = event.type === "session.status_terminated";
      const prev = tails.get(sid) ?? Promise.resolve();
      const next = prev.then(async () => {
        const c = await getRedisClient();
        await c.sendCommand(["XADD", streamKey(sid), "MAXLEN", "~", String(STREAM_MAXLEN), `${seq + 1}-0`, "d", JSON.stringify(event)]);
        await c.sendCommand(["PUBLISH", WAKE_CHANNEL, sid]);
      }).catch((e) => log.warn("emit.publish_failed", { sid, seq, err: String(e) }))
        .finally(() => { if (terminal && tails.get(sid) === next) tails.delete(sid); }); // session is done → free its chain entry
      tails.set(sid, next);
    }
    return seq;
  };
}

// Owner marks a session live (initial). Best-effort.
export async function markLive(sid: string): Promise<void> {
  try { const c = await getRedisClient(); await c.set(liveKey(sid), "1", { EX: LIVE_TTL_S }); }
  catch (e) { log.warn("marklive.failed", { sid, err: String(e) }); }
}
export async function unmarkLive(sid: string): Promise<void> {
  try { const c = await getRedisClient(); await c.del(liveKey(sid)); }
  catch (e) { log.warn("unmarklive.failed", { sid, err: String(e) }); }
}
export async function isMarkedLive(sid: string): Promise<boolean> {
  try { const c = await getRedisClient(); return (await c.sendCommand(["EXISTS", liveKey(sid)])) === 1; }
  catch { return false; }
}

// ── Real-time session registry (opt-in observability; additive, independent of ma:live) ─────────────
// ma:sess:<sid> is a rich, external-readable mirror of the session's live state. SQLite stays the
// source of truth; this is a best-effort mirror that self-cleans via TTL. It has no MA-internal
// consumer single-instance (the relay gate still reads ma:live) — its consumer is external tooling.
export type SessRecord = {
  status: string;
  kind: string;
  agent_id?: string;
  environment_id?: string;
  created_at?: string;
  updated_at: string;
};

// Full overwrite SET with a fresh TTL (every write point supplies the complete record). Best-effort.
export async function writeSessRecord(sid: string, record: SessRecord): Promise<void> {
  try { const c = await getRedisClient(); await c.set(sessKey(sid), JSON.stringify(record), { EX: LIVE_TTL_S }); }
  catch (e) { log.warn("sess.write_failed", { sid, err: String(e) }); }
}
export async function readSessRecord(sid: string): Promise<SessRecord | null> {
  try { const c = await getRedisClient(); const raw = await c.get(sessKey(sid)); return raw ? JSON.parse(raw) as SessRecord : null; }
  catch { return null; }
}
// Beat-time TTL bump (no record rewrite → no per-tick record assembly). EXPIRE on a missing key is a
// harmless 0-return no-op.
export async function refreshSessTtl(c: RedisLike, sid: string): Promise<void> {
  await c.sendCommand(["EXPIRE", sessKey(sid), String(LIVE_TTL_S)]);
}
export async function writeNodeBeat(c: RedisLike, replicaId: string, startedAt: string): Promise<void> {
  await c.set(nodeKey(replicaId), JSON.stringify({ started_at: startedAt, beat_at: new Date().toISOString() }), { EX: LIVE_TTL_S });
}
export async function delNode(replicaId: string): Promise<void> {
  try { const c = await getRedisClient(); await c.del(nodeKey(replicaId)); }
  catch { /* best-effort */ }
}

// Event-independent owner beat: refresh ma:live for every OWNED (cloud|bridge) session so a live-but-idle
// session's marker never expires between events. Skips relay entries (a non-owner must not refresh a
// marker for a session it doesn't own — that would defeat crash detection). ADDITIVELY also bumps each
// session's ma:sess registry TTL and writes the ma:node process heartbeat (once per tick, outside the
// per-session loop). Returns a stop fn.
export function startLiveMarkerBeat(replicaId: string, startedAt: string, ownedSids: () => string[]): () => void {
  const tick = async () => {
    try {
      const c = await getRedisClient();
      await writeNodeBeat(c, replicaId, startedAt); // process heartbeat, independent of session count
      for (const sid of ownedSids()) {
        await c.set(liveKey(sid), "1", { EX: LIVE_TTL_S }); // ma:live relay gate — unchanged
        await refreshSessTtl(c, sid);                        // ma:sess registry TTL — additive
      }
    } catch (e) { log.warn("marker_beat.failed", { err: String(e) }); }
  };
  const iv = setInterval(tick, MARKER_BEAT_MS);
  (iv as { unref?: () => void }).unref?.(); // don't pin the event loop
  void tick(); // fire immediately so ma:node marks the process online at startup (not only after the first interval)
  return () => clearInterval(iv);
}

// Per-replica pump: reads each watched session's Stream and fans new entries into that session's local
// subscribers. Coordinated cursor: watch(sid) seeds at the stream end (for a new watch) and returns the
// cursor seq so the SSE endpoint backfills up to exactly there — the subscriber's attach-buffer + seq
// dedup then closes any gap with the pump's live tail. Wake (pub/sub) is low-latency; poll is the backstop
// and also runs the relay marker-check (an owner-crashed relay session whose ma:live vanished is closed
// with a synthetic terminal so its subscribers don't hang).
export function makeReplicaPump(deps: {
  subscribersFor: (sid: string) => Set<Subscriber> | undefined;
  isRelay: (sid: string) => boolean;
}) {
  const { subscribersFor, isRelay } = deps;
  const cursors = new Map<string, string>(); // sid -> last stream id delivered
  let sub: Awaited<ReturnType<typeof getSubscriberClient>> | undefined;
  let poll: ReturnType<typeof setInterval> | undefined;
  let stopped = false;

  // Read new entries for one session and fan them to its local subscribers, advancing the cursor.
  const drain = async (sid: string): Promise<void> => {
    const subs = subscribersFor(sid);
    if (!subs || subs.size === 0) return;
    const from = cursors.get(sid) ?? "0-0";
    let c;
    try { c = await getRedisClient(); } catch { return; }
    let entries: unknown;
    try { entries = await c.sendCommand(["XRANGE", streamKey(sid), `(${from}`, "+"]); }
    catch (e) { log.warn("pump.xrange_failed", { sid, err: String(e) }); return; }
    if (!Array.isArray(entries)) return;
    for (const entry of entries as [string, string[]][]) {
      const [id, fields] = entry;
      const di = fields.indexOf("d");
      if (di < 0) continue;
      let event: MaEvent;
      try { event = JSON.parse(fields[di + 1]) as MaEvent; }
      catch (e) { log.warn("pump.bad_entry", { sid, id, err: String(e) }); cursors.set(sid, id); continue; }
      const seq = seqOfStreamId(id);
      for (const push of subs) push(event, seq);
      cursors.set(sid, id);
    }
  };

  // A relay session whose owner crashed loses its ma:live marker (TTL expiry, no beat). Close its local
  // relay subscribers with a synthetic terminal so they don't hang forever. seq is a sentinel above any
  // real seq so the subscriber's dedup can't drop it. Owned sessions and live-marked relays are skipped.
  const checkRelayMarker = async (sid: string): Promise<boolean> => {
    if (!isRelay(sid)) return false;
    if (await isMarkedLive(sid)) return false;
    const subs = subscribersFor(sid);
    if (subs) {
      const term: MaEvent = { id: "sevt_relay_closed", type: "session.status_terminated", processed_at: null };
      for (const push of subs) push(term, Number.MAX_SAFE_INTEGER);
    }
    cursors.delete(sid);
    return true;
  };

  const tick = async () => {
    for (const sid of [...cursors.keys()]) {
      if (stopped) break;
      if (await checkRelayMarker(sid)) continue; // relay whose owner vanished — closed, drop
      await drain(sid);
    }
  };

  return {
    // Seed a new watch at the current stream end and return the cursor seq (so the SSE endpoint backfills
    // up to exactly this point). Idempotent for an already-watched session (returns the live cursor seq).
    async watch(sid: string): Promise<number> {
      if (!cursors.has(sid)) {
        let end = "0-0";
        try {
          const c = await getRedisClient();
          const last = await c.sendCommand(["XREVRANGE", streamKey(sid), "+", "-", "COUNT", "1"]);
          if (Array.isArray(last) && last.length > 0) end = (last[0] as [string, string[]])[0];
        } catch { /* empty/unreachable → seed at start */ }
        cursors.set(sid, end);
      }
      return seqOfStreamId(cursors.get(sid)!);
    },
    unwatch(sid: string): void { cursors.delete(sid); },
    async start(): Promise<void> {
      try {
        sub = await getSubscriberClient();
        await sub.subscribe(WAKE_CHANNEL, (sid: string) => { if (!stopped) void drain(sid); });
      } catch (e) { log.warn("pump.subscribe_failed", { err: String(e) }); }
      poll = setInterval(() => { if (!stopped) void tick(); }, PUMP_POLL_MS);
      (poll as { unref?: () => void }).unref?.();
    },
    async stop(): Promise<void> {
      stopped = true;
      if (poll) clearInterval(poll);
      if (sub) { try { await sub.quit(); } catch { /* ignore */ } }
    },
    // exposed for tests
    _drain: drain,
    _tick: tick,
    _cursors: cursors,
  };
}
