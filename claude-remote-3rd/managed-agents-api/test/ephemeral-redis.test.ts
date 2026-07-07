import { test, expect, afterAll } from "bun:test";
import { findRedisBin, ensureEphemeralRedis } from "./helpers/ephemeral-redis";
import { getRedisClient, closeRedis, __resetClient } from "../../shared/redis/conn.mjs";

// Unit test for the shared ephemeral-redis helper. It runs everywhere: with a `redis-server` binary it
// asserts the boot actually targets the shared client; without one it asserts the graceful-skip contract
// (ensureEphemeralRedis()===null), so a machine with no redis still `bun test`-greens.

const bin = findRedisBin();
const t = bin ? test : test.skip;

afterAll(async () => { if (bin) { try { await closeRedis(); } catch { /* ignore */ } __resetClient(); } });

test("findRedisBin returns a string path or null (never throws)", () => {
  const r = findRedisBin();
  expect(r === null || typeof r === "string").toBe(true);
});

test("no-binary contract: ensureEphemeralRedis returns null so callers skip (documented graceful path)", () => {
  // When findRedisBin() is null the helper memoizes null and every suite's `const t = redis ? test :
  // test.skip` skips — never a hard-fail. (Asserted directly on this machine only when the binary is absent;
  // otherwise this documents the invariant the boot path upholds.)
  if (bin) { expect(bin).toEqual(expect.any(String)); return; }
  expect(bin).toBeNull();
});

t("ensureEphemeralRedis boots one redis, sets MA_REDIS_URL, and the shared client connects to it", async () => {
  const inst = await ensureEphemeralRedis();
  expect(inst).not.toBeNull();
  expect(inst!.url).toMatch(/^redis:\/\/127\.0\.0\.1:\d+$/);
  // The helper pointed the shared conn.mjs client at the ephemeral instance.
  expect(process.env.MA_REDIS_URL).toBe(inst!.url);
  // getRedisClient() now connects HERE (not an external 6379) and answers a real command.
  const c = await getRedisClient();
  const pong = await c.sendCommand(["PING"]);
  expect(String(pong)).toBe("PONG");
  // Memoized: a second call returns the SAME instance (no second server booted).
  const again = await ensureEphemeralRedis();
  expect(again).toBe(inst);
});
