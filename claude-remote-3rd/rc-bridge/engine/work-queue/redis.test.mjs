import { test, expect, afterEach, afterAll } from "bun:test";
import { createRedisWorkQueue } from "./redis.mjs";
import { getRedisClient, closeRedis, flushPrefix, __resetClient } from "../../redis/conn.mjs";

// Skip the whole file if Redis is unreachable (CI without a Redis service stays green). The { skip }
// flag is evaluated at test() registration, so probe reachability with a top-level await here.
let redisUp = false;
try { await getRedisClient(); redisUp = true; } catch { redisUp = false; }
const skip = redisUp ? false : "Redis unreachable";
const t = (name, fn) => test(name, { skip }, fn);

// Unique per-run prefix so parallel files / repeated runs never collide; cleaned by prefix (never flushDb).
const PREFIX = `test:workq:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
const makeQ = () => createRedisWorkQueue({ getClient: getRedisClient, keyPrefix: PREFIX });

afterEach(async () => { if (redisUp) await flushPrefix(PREFIX); });
afterAll(async () => { if (redisUp) { await flushPrefix(PREFIX); await closeRedis(); __resetClient(); } });

t("reclaims a claimed item whose lease expired, never losing it", async () => {
  const q = makeQ();
  await q.enqueue({ id: "w1", sessionId: "sess_1" });

  const claimed = await q.claim(1000, 0);            // claim at t=0 under a 1000ms lease
  expect(claimed.id).toBe("w1");
  expect(claimed.sessionId).toBe("sess_1");          // item round-trips through Redis intact
  expect(await q.claim(1000, 0)).toBeNull();         // nothing left to claim

  expect(await q.reclaim(500)).toEqual([]);          // lease still valid
  expect(await q.reclaim(1001)).toEqual(["w1"]);     // lease expired -> reclaimed
  expect((await q.claim(1000, 1001)).id).toBe("w1"); // re-claimable (not lost)
});

t("heartbeat extends a lease so a live worker is not reclaimed", async () => {
  const q = makeQ();
  await q.enqueue({ id: "w2", sessionId: "s2" });
  await q.claim(1000, 0);
  expect(await q.heartbeat("w2", 1000, 900)).toBe(true); // extend lease to 1900
  expect(await q.heartbeat("nope", 1000, 900)).toBe(false); // unknown id
  expect(await q.reclaim(1001)).toEqual([]);              // not expired anymore
  expect(await q.ack("w2")).toBe(true);
  expect(await q.ack("w2")).toBe(false);                  // already acked
  expect(await q.reclaim(5000)).toEqual([]);              // acked -> gone
});

t("claim preserves FIFO order across multiple enqueues", async () => {
  const q = makeQ();
  await q.enqueue({ id: "a", sessionId: "s" });
  await q.enqueue({ id: "b", sessionId: "s" });
  await q.enqueue({ id: "c", sessionId: "s" });
  expect((await q.claim(1000, 0)).id).toBe("a");
  expect((await q.claim(1000, 0)).id).toBe("b");
  expect((await q.claim(1000, 0)).id).toBe("c");
  expect(await q.claim(1000, 0)).toBeNull();
});

t("snapshot round-trips queued and claimed state", async () => {
  const q = makeQ();
  await q.enqueue({ id: "q1", sessionId: "s" });
  await q.enqueue({ id: "q2", sessionId: "s" });
  await q.claim(1000, 0); // claims q1 -> claimed; q2 stays queued

  const snap = await q.snapshot();
  expect(snap.queued.map((i) => i.id)).toEqual(["q2"]);
  expect(snap.claimed.length).toBe(1);
  expect(snap.claimed[0].id).toBe("q1");
  expect(snap.claimed[0].leaseUntil).toBe(1000);
  expect(snap.claimed[0].item.sessionId).toBe("s");
});

t("reclaim returns the full set of expired ids and each is re-claimable (batch order not asserted)", async () => {
  const q = makeQ();
  await q.enqueue({ id: "m1", sessionId: "s" });
  await q.enqueue({ id: "m2", sessionId: "s" });
  await q.enqueue({ id: "m3", sessionId: "s" });
  await q.claim(1000, 0); // m1
  await q.claim(1000, 0); // m2
  await q.claim(1000, 0); // m3

  const reclaimed = await q.reclaim(1001);
  // Set equality (batch order differs from memory by design — see contract.md).
  expect(new Set(reclaimed)).toEqual(new Set(["m1", "m2", "m3"]));

  // Every reclaimed item is back on the queue and re-claimable.
  const got = new Set();
  for (let i = 0; i < 3; i++) got.add((await q.claim(1000, 2000)).id);
  expect(got).toEqual(new Set(["m1", "m2", "m3"]));
  expect(await q.claim(1000, 2000)).toBeNull();
});

t("claim never loses a malformed queued item (at-least-once on corrupt input)", async () => {
  const q = makeQ();
  const client = await getRedisClient();
  const qKey = `${PREFIX}:queued`;
  await client.sendCommand(["RPUSH", qKey, "not-json"]); // corrupt item, bypassing enqueue
  expect(await q.claim(1000, 0)).toBeNull();             // not claimable (guarded decode)...
  const still = await client.sendCommand(["LRANGE", qKey, "0", "-1"]);
  expect(still).toEqual(["not-json"]);                  // ...but preserved on the queue, never dropped
});
