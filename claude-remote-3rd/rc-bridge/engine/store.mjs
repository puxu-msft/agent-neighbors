// store.mjs — SQLite-backed persistence for engine state (ADR-025, superseding the whole-blob JSON
// mechanism of ADR-013's store). Embedded bun:sqlite, zero new dependency. The plain `state` object
// the engine mutates is a WRITE-THROUGH CACHE (not a second source of truth): get* returns the cached
// object *reference*, so an in-place mutation by the caller is observed by a later get — matching the
// old in-memory behavior (ADR-023's load-bearing property). Every put*/delete*/save writes SQLite
// synchronously (WAL + synchronous=NORMAL: same OS-crash window as the old writeFileSync/renameSync,
// which issued no explicit fsync). environments/sessions are (id, json) rows; queue + notifications are
// singletons in a (key, json) meta table. A legacy engine-state.json is imported once, then marked.
import { Database } from "bun:sqlite";
import { readFileSync, existsSync, mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { createLogger } from "../../shared/log.mjs";

const log = createLogger("rc-bridge.engine.store");
const DB_FILE = "engine.sqlite";
const LEGACY_FILE = "engine-state.json";

const EMPTY_STATE = () => ({ environments: {}, sessions: {}, queue: { queued: [], claimed: [] }, notifications: null });

const upsertRow = (db, table, id, obj) =>
  db.query(`INSERT INTO ${table} (id, json) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json`).run(id, JSON.stringify(obj));
const upsertMeta = (db, key, obj) =>
  db.query(`INSERT INTO meta (key, json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET json = excluded.json`).run(key, JSON.stringify(obj));

export function createStore(dataDir) {
  mkdirSync(dataDir, { recursive: true });
  const dbPath = join(dataDir, DB_FILE);
  const state = EMPTY_STATE();

  // Re-prime the caller-visible state IN PLACE — index.mjs captures this exact reference as _state, so
  // corrupt-recovery must never swap in a new object (it would strand the caller on the old one).
  const reset = () => {
    state.environments = {};
    state.sessions = {};
    state.queue = { queued: [], claimed: [] };
    state.notifications = null;
  };

  const migrate = (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS environments (id TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions     (id TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS meta         (key TEXT PRIMARY KEY, json TEXT NOT NULL);
    `);
  };

  // Prime the write-through cache from durable rows. ORDER BY rowid keeps insertion order stable across
  // a restart. A malformed data page throws here → caught by open()'s recovery.
  const load = (db) => {
    for (const r of db.query("SELECT json FROM environments ORDER BY rowid").all()) {
      const e = JSON.parse(r.json);
      state.environments[e.id] = e;
    }
    for (const r of db.query("SELECT json FROM sessions ORDER BY rowid").all()) {
      const s = JSON.parse(r.json);
      state.sessions[s.id] = s;
    }
    const q = db.query("SELECT json FROM meta WHERE key = 'queue'").get();
    if (q) state.queue = JSON.parse(q.json);
    const n = db.query("SELECT json FROM meta WHERE key = 'notifications'").get();
    if (n) state.notifications = JSON.parse(n.json);
  };

  const isEmpty = (db) => {
    const { n } = db.query("SELECT (SELECT COUNT(*) FROM environments) + (SELECT COUNT(*) FROM sessions) + (SELECT COUNT(*) FROM meta) AS n").get();
    return n === 0;
  };

  // One-shot lossless import of a legacy whole-blob engine-state.json (ADR-013 store) into the fresh
  // SQLite tables. The WHOLE import is best-effort under try/catch — a parseable-but-non-object file, a
  // property-access throw, or a mid-import error is a skip, never a boot crash-loop. The legacy file is
  // renamed to .migrated exactly once *regardless of outcome* (durable "already processed" marker), so
  // it can neither re-import nor resurrect deleted state on a later boot.
  const importLegacy = (db) => {
    const legacy = join(dataDir, LEGACY_FILE);
    if (!existsSync(legacy)) return false;
    let imported = false;
    try {
      if (isEmpty(db)) {
        const old = JSON.parse(readFileSync(legacy, "utf8"));
        if (old && typeof old === "object") {
          for (const e of Object.values(old.environments ?? {})) if (e?.id != null) upsertRow(db, "environments", e.id, e);
          for (const s of Object.values(old.sessions ?? {})) if (s?.id != null) upsertRow(db, "sessions", s.id, s);
          if (old.queue) upsertMeta(db, "queue", old.queue);
          if (old.notifications) upsertMeta(db, "notifications", old.notifications);
          load(db); // prime the cache from the freshly seeded rows
          imported = true;
          log.info("store.legacy_imported", { file: legacy });
        } else {
          log.warn("store.legacy_import_skipped", { file: legacy, reason: "not an object" });
        }
      }
    } catch (err) {
      log.warn("store.legacy_import_skipped", { file: legacy, err: String(err) });
    }
    // Mark processed exactly once, even on skip — prevents a poison/non-object file from re-throwing on
    // every boot and stops a lingering legacy file from resurrecting deleted state once the db is live.
    try { renameSync(legacy, `${legacy}.migrated`); } catch { /* best-effort */ }
    return imported;
  };

  const setup = (db) => {
    migrate(db);
    if (!importLegacy(db)) load(db);
  };

  const openReady = (path) => {
    const db = new Database(path);
    try {
      db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
      setup(db); // migrate + import/load; a malformed data page throws here → caught by open()'s recovery
      return db;
    } catch (err) {
      // Close the failed handle before propagating so open()'s recovery can rename with no open handle.
      try { db.close(); } catch { /* best-effort */ }
      throw err;
    }
  };

  const open = () => {
    try {
      return openReady(dbPath);
    } catch (err) {
      // A corrupt/torn db (bad header at PRAGMA, or a bad data page surfacing during load) is set aside
      // and reopened fresh rather than crash-looping on boot. Best-effort, not lossless.
      reset(); // discard any partial state a failed load() left behind
      if (existsSync(dbPath)) renameSync(dbPath, `${dbPath}.corrupt`);
      // Set aside the WAL/SHM sidecars too — a torn-mid-write real db leaves a live -wal whose salt
      // matches the db name; leaving it could replay stale frames into the fresh reopen.
      for (const ext of ["-wal", "-shm"]) {
        const side = `${dbPath}${ext}`;
        if (existsSync(side)) { try { renameSync(side, `${side}.corrupt`); } catch { /* best-effort */ } }
      }
      log.warn("store.corrupt_reset", { file: dbPath, corrupt: `${dbPath}.corrupt`, err: String(err) });
      return openReady(dbPath);
    }
  };

  const db = open();

  return {
    state,
    save: () => upsertMeta(db, "queue", state.queue), // queue-mirror persist (memory backend only)
    putEnvironment: (env) => { state.environments[env.id] = env; upsertRow(db, "environments", env.id, env); return env; },
    getEnvironment: (id) => state.environments[id],
    deleteEnvironment: (id) => { delete state.environments[id]; db.query("DELETE FROM environments WHERE id = ?").run(id); },
    putSession: (s) => { state.sessions[s.id] = s; upsertRow(db, "sessions", s.id, s); return s; },
    getSession: (id) => state.sessions[id],
    putNotifications: (n) => { state.notifications = n; upsertMeta(db, "notifications", n); return n; },
    getNotifications: () => state.notifications,
    close: () => { try { db.close(); } catch { /* best-effort */ } },
  };
}
