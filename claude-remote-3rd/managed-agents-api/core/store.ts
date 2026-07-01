import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import type { AgentObj, EnvObj, SessionObj, MaEvent } from "./types";
import { createLogger } from "../../shared/log.mjs";

const log = createLogger("managed-agents-api.store");
const DB_FILE = "ma.sqlite";

/**
 * Durable resource catalog + per-session event log, backed by embedded SQLite (ADR-023,
 * superseding ADR-020's jsonl+catalog mechanism; ADR-013's synchronous-durability bar kept).
 *
 * The in-memory `Map`s are a **write-through cache**, not a second source of truth: reads
 * return the cached object *reference* so an in-place mutation by the server (e.g. makeSink
 * advancing session.status) is observed by a later GET, exactly as the old in-memory store
 * behaved. Every `put*`/`appendEvent` writes SQLite synchronously (WAL + synchronous=NORMAL:
 * durable on write, matching the old `appendFileSync` OS-crash semantics — see ADR-023).
 * `dataDir` omitted → `:memory:` (pure in-memory, ephemeral: for tests/CI).
 */
export class Store {
  private agents = new Map<string, AgentObj>();
  private envs = new Map<string, EnvObj>();
  private sessions = new Map<string, SessionObj>();
  private events = new Map<string, MaEvent[]>();
  private readonly db: Database;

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
    this.load(db);
  }

  private reset(): void {
    this.agents.clear();
    this.envs.clear();
    this.sessions.clear();
    this.events.clear();
  }

  private migrate(db: Database): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS agents   (id TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS envs     (id TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events   (sid TEXT NOT NULL, seq INTEGER NOT NULL, json TEXT NOT NULL, PRIMARY KEY (sid, seq));
    `);
  }

  // Prime the write-through cache from durable storage. ORDER BY rowid preserves insertion
  // order across a restart (so list* pagination is stable); events order by (sid, seq).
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
    for (const r of db.query("SELECT sid, json FROM events ORDER BY sid, seq").all() as { sid: string; json: string }[]) {
      const arr = this.events.get(r.sid) ?? [];
      arr.push(JSON.parse(r.json) as MaEvent);
      this.events.set(r.sid, arr);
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

  appendEvent(sid: string, ev: MaEvent) {
    const arr = this.events.get(sid) ?? [];
    const seq = arr.length; // per-sid monotonic; matches the cache's insertion order
    arr.push(ev);
    this.events.set(sid, arr);
    // One INSERT, synchronously durable — no whole-catalog rewrite.
    this.db.query("INSERT INTO events (sid, seq, json) VALUES (?, ?, ?)").run(sid, seq, JSON.stringify(ev));
  }

  listEvents(sid: string, opts: { limit: number; page: number }): MaEvent[] {
    const arr = this.events.get(sid) ?? [];
    const start = opts.page * opts.limit;
    return arr.slice(start, start + opts.limit);
  }

  listAgents({ limit, page }: { limit: number; page: number }): AgentObj[] {
    return [...this.agents.values()].slice(page * limit, page * limit + limit);
  }

  listSessions({ limit, page }: { limit: number; page: number }): SessionObj[] {
    return [...this.sessions.values()].slice(page * limit, page * limit + limit);
  }
}
