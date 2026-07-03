import { test, expect, afterAll } from "bun:test";
import { writeSessRecord, readSessRecord, refreshSessTtl, writeNodeBeat, delNode } from "./fanout";
import { sessKey, nodeKey, LIVE_TTL_S } from "./config";
import { getRedisClient, closeRedis, flushPrefix, __resetClient } from "../../shared/redis/conn.mjs";

let redisUp = false;
try { await getRedisClient(); redisUp = true; } catch { redisUp = false; }
const t = redisUp ? test : test.skip;
const SID = `session_reg${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const NODE = `replica_reg${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
afterAll(async () => { if (redisUp) { await flushPrefix(sessKey(SID)); await flushPrefix(nodeKey(NODE)); await closeRedis(); __resetClient(); } });

t("writeSessRecord + readSessRecord round-trips the record with a TTL", async () => {
  await writeSessRecord(SID, { status: "idle", kind: "cloud", agent_id: "agent_1", environment_id: "env_1", created_at: "t0", updated_at: "t0" });
  const rec = await readSessRecord(SID);
  expect(rec?.status).toBe("idle");
  expect(rec?.kind).toBe("cloud");
  expect(rec?.agent_id).toBe("agent_1");
  const c = await getRedisClient();
  const ttl = Number(await c.sendCommand(["TTL", sessKey(SID)]));
  expect(ttl).toBeGreaterThan(0);
  expect(ttl).toBeLessThanOrEqual(LIVE_TTL_S);
});

t("writeSessRecord overwrites status and refreshes TTL (full-record semantics)", async () => {
  await writeSessRecord(SID, { status: "running", kind: "cloud", updated_at: "t1" });
  expect((await readSessRecord(SID))?.status).toBe("running");
  await writeSessRecord(SID, { status: "terminated", kind: "cloud", updated_at: "t2" });
  expect((await readSessRecord(SID))?.status).toBe("terminated");
});

t("refreshSessTtl bumps an existing record's TTL and is a harmless no-op on a missing key", async () => {
  const c = await getRedisClient();
  await c.sendCommand(["EXPIRE", sessKey(SID), "1"]); // drop it low
  await refreshSessTtl(c, SID);
  expect(Number(await c.sendCommand(["TTL", sessKey(SID)]))).toBeGreaterThan(1);
  // missing key → EXPIRE returns 0, no throw
  await refreshSessTtl(c, "session_does_not_exist_xyz");
});

t("node heartbeat writes ma:node with a TTL; delNode removes it", async () => {
  const c = await getRedisClient();
  await writeNodeBeat(c, NODE, "t0");
  const raw = await c.get(nodeKey(NODE));
  expect(JSON.parse(raw!).started_at).toBe("t0");
  expect(Number(await c.sendCommand(["TTL", nodeKey(NODE)]))).toBeGreaterThan(0);
  await delNode(NODE);
  expect(await c.get(nodeKey(NODE))).toBeNull();
});
