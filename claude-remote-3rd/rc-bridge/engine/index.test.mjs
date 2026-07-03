import { test, expect } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEngine } from "./index.mjs";
import { getRedisClient, flushPrefix } from "../redis/conn.mjs";

test("engine persists environments + queue and resumes after restart", () => {
  const dir = mkdtempSync(join(tmpdir(), "rcb-engine-"));

  const a = createEngine(dir);
  a.registerEnvironment({ id: "env_1", secret: "s", body: {} });
  a.enqueueWork({ id: "w1", sessionId: "sess_1" });

  const b = createEngine(dir); // restart
  expect(b.getEnvironment("env_1")?.secret).toBe("s");
  const claimed = b.claimWork(1000, 0);
  expect(claimed?.id).toBe("w1");          // queued item survived the restart
});

test("a reclaimed work item is re-claimable through the engine", () => {
  const dir = mkdtempSync(join(tmpdir(), "rcb-engine-"));
  const e = createEngine(dir);
  e.enqueueWork({ id: "w9" });
  e.claimWork(1000, 0);
  expect(e.reclaimWork(2000)).toEqual(["w9"]);
  expect(e.claimWork(1000, 2000)?.id).toBe("w9");
});

test("a CLAIMED item survives a restart and is reclaimable cross-instance (worker death + server restart)", () => {
  const dir = mkdtempSync(join(tmpdir(), "rcb-engine-"));

  const a = createEngine(dir);
  a.enqueueWork({ id: "w5", sessionId: "sess_5" });
  a.claimWork(1000, 0);                              // claimed under a lease; the worker then "dies"

  const b = createEngine(dir);                       // server restart: fresh instance from disk
  expect(b.claimWork(1000, 0)).toBeNull();           // claimed state survived the restart -> not re-dispatched while the lease holds
  expect(b.reclaimWork(2000)).toEqual(["w5"]);       // lease expired across the restart -> reclaimed, never lost
  expect(b.claimWork(1000, 2000)?.id).toBe("w5");    // re-claimable from the restarted server
});

test("engine persists a session across restart (deterministic, per-write)", () => {
  const dir = mkdtempSync(join(tmpdir(), "rcb-engine-"));

  const a = createEngine(dir);
  a.putSession({ id: "sess_1", status: "created" });

  const b = createEngine(dir); // restart
  expect(b.getSession("sess_1")?.status).toBe("created");
  expect(b._state.sessions.sess_1.status).toBe("created"); // observable on the operator surface
});

test("engine persists notifications across restart", () => {
  const dir = mkdtempSync(join(tmpdir(), "rcb-engine-"));

  const a = createEngine(dir);
  a.putNotifications({ prefs: { p: 1 }, lastDecision: { sessionId: "sess_1", push: true } });

  const b = createEngine(dir); // restart
  expect(b.getNotifications()?.lastDecision?.sessionId).toBe("sess_1");
  expect(b._state.notifications.prefs.p).toBe(1);
});

// ── Redis backend variant (skip when Redis unreachable, so CI without Redis stays green) ──
let redisUp = false;
try { await getRedisClient(); redisUp = true; } catch { redisUp = false; }
const rt = redisUp ? test : test.skip; // bun:test skip idiom (not node:test's { skip } option)

rt("engine drives the redis backend: enqueue -> claim -> reclaim (await wiring)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rcb-engine-redis-"));
  const prefix = `test:engine:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
  const e = createEngine(dir, { backend: "redis", keyPrefix: prefix });
  try {
    await e.enqueueWork({ id: "rw1", sessionId: "s" });
    const claimed = await e.claimWork(1000, 0);
    expect(claimed?.id).toBe("rw1");                             // engine awaits the async backend
    expect(await e.reclaimWork(2000)).toEqual(["rw1"]);         // expired -> reclaimed
    expect((await e.claimWork(1000, 2000))?.id).toBe("rw1");    // re-claimable
    expect(e._state.queue.claimed.map((c) => c.id)).toEqual(["rw1"]); // mirror reflects redis for health reads
  } finally {
    await flushPrefix(prefix);
  }
});

rt("redis engine ignores a stale file queue at construction (no phantom items)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rcb-engine-redis-"));
  // A memory engine first writes a queued item into the file store.
  createEngine(dir).enqueueWork({ id: "ghost", sessionId: "s" });
  // A redis engine over the same dir must NOT surface the file's queued item (Redis is the truth).
  const prefix = `test:engine:${Date.now()}:${Math.random().toString(36).slice(2, 8)}:b`;
  const red = createEngine(dir, { backend: "redis", keyPrefix: prefix });
  try {
    expect(red._state.queue.queued).toEqual([]);       // no phantom from the stale file
    expect(await red.claimWork(1000, 0)).toBeNull();   // redis queue is genuinely empty
  } finally {
    await flushPrefix(prefix);
  }
});
