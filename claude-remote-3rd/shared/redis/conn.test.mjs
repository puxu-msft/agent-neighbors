import { test, expect, afterAll } from "bun:test";
import { getRedisClient, getSubscriberClient, maRedisEnabled, redisUrl, closeRedis, flushPrefix, __resetClient } from "./conn.mjs";

// maRedisEnabled is a pure presence gate — no redis needed, always runs.
test("maRedisEnabled reflects MA_REDIS_URL presence, independent of RC_REDIS_URL", () => {
  const hadMa = "MA_REDIS_URL" in process.env;
  const savedMa = process.env.MA_REDIS_URL;
  const hadRc = "RC_REDIS_URL" in process.env;
  const savedRc = process.env.RC_REDIS_URL;
  try {
    delete process.env.MA_REDIS_URL;
    process.env.RC_REDIS_URL = "redis://127.0.0.1:6379"; // rc gate on...
    expect(maRedisEnabled()).toBe(false);                // ...must NOT arm MA
    process.env.MA_REDIS_URL = "redis://127.0.0.1:6379";
    expect(maRedisEnabled()).toBe(true);
  } finally {
    if (hadMa) process.env.MA_REDIS_URL = savedMa; else delete process.env.MA_REDIS_URL;
    if (hadRc) process.env.RC_REDIS_URL = savedRc; else delete process.env.RC_REDIS_URL;
  }
});

test("redisUrl precedence: REDIS_URL > MA_REDIS_URL > default", () => {
  const save = { R: process.env.REDIS_URL, M: process.env.MA_REDIS_URL };
  try {
    delete process.env.REDIS_URL; delete process.env.MA_REDIS_URL;
    expect(redisUrl()).toBe("redis://127.0.0.1:6379");
    process.env.MA_REDIS_URL = "redis://ma:6379";
    expect(redisUrl()).toBe("redis://ma:6379");
    process.env.REDIS_URL = "redis://top:6379";
    expect(redisUrl()).toBe("redis://top:6379");
  } finally {
    if (save.R === undefined) delete process.env.REDIS_URL; else process.env.REDIS_URL = save.R;
    if (save.M === undefined) delete process.env.MA_REDIS_URL; else process.env.MA_REDIS_URL = save.M;
  }
});

// Live-redis checks: skip when unreachable (CI without a daemon stays green).
let redisUp = false;
try { await getRedisClient(); redisUp = true; } catch { redisUp = false; }
const t = redisUp ? test : test.skip;
const PREFIX = `sharedconn:test:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
afterAll(async () => { if (redisUp) { await flushPrefix(PREFIX); await closeRedis(); __resetClient(); } });

t("command client round-trips set/get", async () => {
  const c = await getRedisClient();
  await c.set(`${PREFIX}:k`, "v");
  expect(await c.get(`${PREFIX}:k`)).toBe("v");
});

t("subscriber client is a distinct connected connection that receives a published message", async () => {
  const sub = await getSubscriberClient();
  const chan = `${PREFIX}:chan`;
  const got = new Promise((resolve) => sub.subscribe(chan, (msg) => resolve(msg)));
  // give the subscribe a beat to register, then publish on the command client
  await new Promise((r) => setTimeout(r, 50));
  const c = await getRedisClient();
  await c.publish(chan, "hello");
  expect(await Promise.race([got, new Promise((r) => setTimeout(() => r("TIMEOUT"), 2000))])).toBe("hello");
  await sub.quit();
});
