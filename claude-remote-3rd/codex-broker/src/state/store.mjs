/**
 * store.mjs — SQLite-backed persistence for the codex-broker thread registry.
 *
 * Adapted from rc-bridge/engine/store.mjs (ADR-025 shape): embedded bun:sqlite,
 * WAL + synchronous=NORMAL, `(id, json)` rows with single-row upsert, a
 * write-through cache (the `threads` object mutated in place — get returns the
 * cached reference), and corrupt-quarantine (rename to .corrupt + reopen fresh
 * rather than crash-loop on boot). No legacy import — this is a new store.
 *
 * One table `threads`: id = peerId (the intercom sid a parent is bound to),
 * json = { peerId, threadId, sessionId, path, alias, status }. The broker
 * persists a row when it opens a thread for a peer, reads all rows on boot to
 * resume, and deletes a row when the thread ends or resume fails.
 */
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { createLogger } from "../../../shared/log.mjs";

const log = createLogger("codex-broker.store");
const DB_FILE = "codex-broker.sqlite";

const upsertRow = (db, id, obj) =>
  db.query("INSERT INTO threads (id, json) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json").run(id, JSON.stringify(obj));

export function createStore(dataDir) {
  mkdirSync(dataDir, { recursive: true });
  const dbPath = join(dataDir, DB_FILE);
  const threads = {}; // write-through cache: peerId -> row (reference-stable)

  // Re-prime the caller-visible cache IN PLACE — never swap the reference.
  const reset = () => {
    for (const k of Object.keys(threads)) delete threads[k];
  };

  const migrate = (db) => {
    db.exec("CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY, json TEXT NOT NULL);");
  };

  // Prime the cache from durable rows. ORDER BY rowid keeps insertion order
  // stable across restart (so resume processes threads in creation order).
  const load = (db) => {
    for (const r of db.query("SELECT json FROM threads ORDER BY rowid").all()) {
      const t = JSON.parse(r.json);
      if (t?.peerId != null) threads[t.peerId] = t;
    }
  };

  const openReady = (path) => {
    const db = new Database(path);
    try {
      db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
      migrate(db);
      load(db); // a malformed data page throws here → caught by open()'s recovery
      return db;
    } catch (err) {
      try { db.close(); } catch { /* best-effort */ }
      throw err;
    }
  };

  const open = () => {
    try {
      return openReady(dbPath);
    } catch (err) {
      // Corrupt/torn db → set aside + reopen fresh rather than crash-loop.
      reset();
      if (existsSync(dbPath)) renameSync(dbPath, `${dbPath}.corrupt`);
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
    threads,
    /** Persist/replace a thread row keyed by peerId. Returns the row. */
    putThread: (row) => { threads[row.peerId] = row; upsertRow(db, row.peerId, row); return row; },
    getThread: (peerId) => threads[peerId],
    listThreads: () => Object.values(threads),
    deleteThread: (peerId) => { delete threads[peerId]; db.query("DELETE FROM threads WHERE id = ?").run(peerId); },
    close: () => { try { db.close(); } catch { /* best-effort */ } },
  };
}
