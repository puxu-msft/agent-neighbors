import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import type { AgentObj, EnvObj, SessionObj, MaEvent } from "./types";
import { SkillsStore } from "./skills-store";
import { createLogger } from "../../shared/log.mjs";

const log = createLogger("managed-agents-api.store");
const DB_FILE = "ma.sqlite";

/**
 * Durable resource catalog + per-session event log, backed by embedded SQLite (ADR-023,
 * superseding ADR-020's jsonl+catalog mechanism; ADR-013's synchronous-durability bar kept).
 *
 * The catalog `Map`s (agents/envs/sessions) are a **write-through cache**, not a second source of
 * truth: reads return the cached object *reference* so an in-place mutation by the server (e.g.
 * makeSink advancing session.status) is observed by a later GET, exactly as the old in-memory store
 * behaved. Those sets are bounded by resource count. **Events are NOT cached** — they are append-only
 * and paged straight from SQLite (P2-10), so a long session never grows the process unboundedly.
 * Every `put*`/`appendEvent` writes SQLite synchronously (WAL + synchronous=NORMAL: durable on write,
 * matching the old `appendFileSync` OS-crash semantics — see ADR-023).
 * `dataDir` omitted → `:memory:` (pure in-memory, ephemeral: for tests/CI).
 */
export class Store {
  private agents = new Map<string, AgentObj>();
  private envs = new Map<string, EnvObj>();
  private sessions = new Map<string, SessionObj>();
  private readonly db: Database;

  /** The Skills-API catalog (spec A / ADR-040): a sibling table-family sharing THIS Store's single db handle
   *  (so it inherits the WAL durability + corrupt-recovery). Reached as `store.skills.putSkill(…)` etc. by the
   *  Task 2.2 `/v1/skills` routes and the Task 2.3 custom-ref materializer. */
  readonly skills = new SkillsStore();

  constructor(dataDir?: string) {
    this.db = this.open(dataDir);
  }

  private open(dataDir?: string): Database {
    if (!dataDir) {
      const db = new Database(":memory:"); // ephemeral, touches no fs
      this.setup(db);
      return db;
    }
    mkdirSync(dataDir, { recursive: true });
    const path = join(dataDir, DB_FILE);
    try {
      return this.openReady(path);
    } catch (err) {
      // A corrupt/torn db is set aside and reopened fresh rather than crash-looping on boot. This
      // covers not just a bad header (thrown at PRAGMA) but data-page corruption that only surfaces
      // when load() scans a table (an intact header passes the open probe). Best-effort, not lossless.
      this.reset(); // discard any partial state a failed load() left behind
      if (existsSync(path)) renameSync(path, `${path}.corrupt`);
      log.warn("store.corrupt_reset", { file: path, corrupt: `${path}.corrupt`, err: String(err) });
      return this.openReady(path);
    }
  }

  private openReady(path: string): Database {
    const db = new Database(path);
    try {
      db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
      this.setup(db); // migrate + load; a malformed data page throws here → caught by open()'s recovery
      return db;
    } catch (err) {
      // Close the failed handle before propagating, so open()'s recovery can rename the file with no
      // open handle (tidy on Linux; avoids a Windows EBUSY on rename-while-open).
      try { db.close(); } catch { /* best-effort */ }
      throw err;
    }
  }

  private setup(db: Database): void {
    this.migrate(db);
    this.skills.migrate(db); // create the skills/skill_versions tables on the same handle
    this.load(db);
    this.skills.load(db); // prime the skills caches (a malformed page throws here → open()'s recovery)
  }

  private reset(): void {
    this.agents.clear();
    this.envs.clear();
    this.sessions.clear();
    this.skills.reset();
  }

  private migrate(db: Database): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS agents   (id TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS envs     (id TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events   (sid TEXT NOT NULL, seq INTEGER NOT NULL, json TEXT NOT NULL, PRIMARY KEY (sid, seq));
    `);
  }

  // Prime the catalog cache from durable storage. ORDER BY rowid preserves insertion order across a
  // restart (so list* pagination is stable). Events are deliberately NOT loaded into RAM — they are
  // paged from SQLite on demand (P2-10); only the bounded agent/env/session catalog is cached.
  private load(db: Database): void {
    for (const r of db.query("SELECT json FROM agents ORDER BY rowid").all() as { json: string }[]) {
      const a = JSON.parse(r.json) as AgentObj;
      this.agents.set(a.id, a);
    }
    for (const r of db.query("SELECT json FROM envs ORDER BY rowid").all() as { json: string }[]) {
      const e = JSON.parse(r.json) as EnvObj;
      this.envs.set(e.id, e);
    }
    for (const r of db.query("SELECT json FROM sessions ORDER BY rowid").all() as { json: string }[]) {
      const s = JSON.parse(r.json) as SessionObj;
      this.sessions.set(s.id, s);
    }
  }

  // Single-row upsert — no whole-catalog rewrite (the ADR-020 O(1)-write property, kept).
  // `table` is an internal literal, never user input.
  private upsert(table: "agents" | "envs" | "sessions", id: string, obj: unknown): void {
    this.db
      .query(`INSERT INTO ${table} (id, json) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json`)
      .run(id, JSON.stringify(obj));
  }

  putAgent(a: AgentObj) { this.agents.set(a.id, a); this.upsert("agents", a.id, a); }
  getAgent(id: string) { return this.agents.get(id); }
  putEnv(e: EnvObj) { this.envs.set(e.id, e); this.upsert("envs", e.id, e); }
  getEnv(id: string) { return this.envs.get(id); }
  putSession(s: SessionObj) { this.sessions.set(s.id, s); this.upsert("sessions", s.id, s); }
  getSession(id: string) { return this.sessions.get(id); }

  appendEvent(sid: string, ev: MaEvent): number {
    // seq = next per-sid index, read from the durable table (indexed by PK(sid,seq)) so no in-RAM
    // event array is kept (P2-10). One synchronously-durable INSERT — no whole-catalog rewrite.
    // Returns the assigned seq: the SSE layer uses it as the wire cursor (id: line) and, in redis
    // mode, as the Redis Stream entry id (<seq+1>-0). One writer per session, so seq is uncontended.
    const { next } = this.db.query("SELECT COALESCE(MAX(seq), -1) + 1 AS next FROM events WHERE sid = ?").get(sid) as { next: number };
    this.db.query("INSERT INTO events (sid, seq, json) VALUES (?, ?, ?)").run(sid, next, JSON.stringify(ev));
    return next;
  }

  // Highest per-session seq, or -1 if the session has no events. Used by a fresh SSE connect to snapshot
  // the cursor so only strictly-later events are delivered (matches the old "future events only").
  maxSeq(sid: string): number {
    const { m } = this.db.query("SELECT COALESCE(MAX(seq), -1) AS m FROM events WHERE sid = ?").get(sid) as { m: number };
    return m;
  }

  // Seq-cursored page of a session's events (W4 pagination + the O(log n) perf fix). The events LIST route's
  // OPAQUE `?page=` cursor is the last event's durable `seq` (NOT its id) — `seq` IS the ORDER BY key and the
  // second column of PRIMARY KEY(sid, seq), so `WHERE sid = ? AND seq > ? ORDER BY seq LIMIT ?` is a single
  // indexed range-seek (O(log n) seek + O(limit) read). The prior W4 impl resolved the cursor *id* → seq via
  // `json_extract(json,'$.id') = ?`, an UNINDEXED per-page scan of the session's whole log (O(events-in-
  // session) per page ⇒ O(n²) to fully paginate a long log); encoding the cursor as the seq removes that
  // json_extract lookup entirely. `nextCursor` = the last event's seq as a string when the page FILLED
  // (`length === limit` ⇒ maybe more), else null (short/empty page ⇒ last page) — the SDK `PageCursor` stop
  // semantics, byte-for-byte the wire behaviour `listEnvelope` gives the 4 non-event routes (which keep their
  // id-cursor). The cursor stays OPAQUE to the SDK, so an integer-string is as valid as the old id-string.
  // `afterId` = the opaque cursor the SDK echoes; absent/empty → from the start (afterSeq -1 ⇒ seq > -1 ⇒ from
  // seq 0). A NON-INTEGER cursor — never minted by this route; only a stale pre-fix id-cursor echoed across a
  // deploy — yields an empty page (a bogus cursor is not silently reset to start), matching the prior
  // unresolvable-id behaviour. Negative/zero limit clamps to empty (SQLite treats a negative LIMIT as
  // *unlimited* — a footgun). `listEventsSince` (the SSE-reconnect seq cursor) is deliberately UNTOUCHED.
  listEventsPage(sid: string, opts: { limit: number; afterId?: string }): { events: MaEvent[]; nextCursor: string | null } {
    const limit = Math.max(0, Math.floor(opts.limit));
    if (limit === 0) return { events: [], nextCursor: null };
    let afterSeq = -1;
    if (opts.afterId !== undefined) {
      const n = Number(opts.afterId);
      if (!Number.isInteger(n)) return { events: [], nextCursor: null }; // bogus/stale cursor → nothing after it
      afterSeq = n;
    }
    const rows = this.db
      .query("SELECT seq, json FROM events WHERE sid = ? AND seq > ? ORDER BY seq LIMIT ?")
      .all(sid, afterSeq, limit) as { seq: number; json: string }[];
    const events = rows.map((r) => JSON.parse(r.json) as MaEvent);
    const nextCursor = rows.length === limit ? String(rows[rows.length - 1]!.seq) : null;
    return { events, nextCursor };
  }

  // Array-only view over `listEventsPage` (drops the cursor) for internal/test callers that just want the
  // events; same seq-cursor semantics (`afterId` is the opaque seq cursor, not an event id).
  listEvents(sid: string, opts: { limit: number; afterId?: string }): MaEvent[] {
    return this.listEventsPage(sid, opts).events;
  }

  // Seq-cursored read for SSE reconnect backfill: events with seq > afterSeq, in order, each with its
  // seq (so the caller can set the wire `id:` line and advance its cursor). Same negative clamp as
  // listEvents. This is the no-redis reconnect path (redis mode backfills from the Stream via XRANGE).
  listEventsSince(sid: string, afterSeq: number, limit: number): { seq: number; event: MaEvent }[] {
    const lim = Math.max(0, limit | 0);
    const rows = this.db
      .query("SELECT seq, json FROM events WHERE sid = ? AND seq > ? ORDER BY seq LIMIT ?")
      .all(sid, afterSeq, lim) as { seq: number; json: string }[];
    return rows.map((r) => ({ seq: r.seq, event: JSON.parse(r.json) as MaEvent }));
  }

  // Stable id-cursor pages (W4). `afterId` = the last id a prior page returned (the opaque `?page=` cursor);
  // return the id-ordered values with `id > afterId`, then take `limit`. `[...map.values()]` is already in
  // insertion == id order (a re-put keeps position; durable load is ORDER BY rowid), and ids are ULID-backed
  // (lexicographically time-sortable), so the lexicographic filter is a stable value-cursor — immune to the
  // index shift that made the old offset skip/dup under concurrent insert/delete. Absent cursor → from start.
  // INVARIANT (load-bearing, shared by all 4 non-event list fns): `id > afterId` string-compare == insertion
  // order ONLY while minted ids stay FIXED-LENGTH + lexicographically-monotonic (prod ULID = 26 Crockford
  // chars / salt = padStart(8); see core/ids.ts + core/ulid.ts). An unpadded/variable-length id refactor would
  // SILENTLY break prod pagination here — the events route self-defends via seq-resolution instead (its ids
  // may be unpadded synthetic). Pinned by the W4 cursor-invariant guard in test/ids.test.ts.
  listAgents({ limit, afterId }: { limit: number; afterId?: string }): AgentObj[] {
    const arr = [...this.agents.values()];
    const from = afterId !== undefined ? arr.filter((a) => a.id > afterId) : arr;
    return from.slice(0, Math.max(0, limit));
  }

  // See listAgents' INVARIANT: the `id > afterId` cursor assumes fixed-length lexicographically-monotonic ids.
  listSessions({ limit, afterId }: { limit: number; afterId?: string }): SessionObj[] {
    const arr = [...this.sessions.values()];
    const from = afterId !== undefined ? arr.filter((s) => s.id > afterId) : arr;
    return from.slice(0, Math.max(0, limit));
  }
}
