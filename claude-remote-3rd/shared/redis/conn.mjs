// shared/redis/conn.mjs — lazy-singleton Redis client for the shared layer (managed-agents-api uses
// it now; positioned for rc-bridge to migrate onto later). Enablement and connection are separate:
// a consumer decides IF it uses redis via its own presence gate (MA: maRedisEnabled / MA_REDIS_URL);
// this module only owns the shared client + connection target. It never reads RC_REDIS_URL as an
// *enable* signal, so it cannot retroactively arm rc-bridge's work-queue backend.
import { createLogger } from "../log.mjs";

const log = createLogger("shared.redis");

let _client = null;
let _connecting = null;

// Connection target (not an enable gate): REDIS_URL takes precedence, then MA_REDIS_URL, then local.
export function redisUrl() {
  return process.env.REDIS_URL || process.env.MA_REDIS_URL || "redis://127.0.0.1:6379";
}

// managed-agents-api SSE fanout enable gate: presence of MA_REDIS_URL (independent of rc-bridge's
// RC_REDIS_URL gate). Setting MA_REDIS_URL alone does NOT arm the work-queue, and vice versa.
export function maRedisEnabled() {
  return "MA_REDIS_URL" in process.env;
}

const IS_BUN = typeof Bun !== "undefined";
async function loadCreateClient() {
  if (IS_BUN) return (await import("../vendor/bun-redis-compat/index.mjs")).createClient;
  return (await import("@redis/client")).createClient; // node fallback (project is bun-only)
}

// Lazy singleton command client: first call connects, concurrent first-callers share one connect,
// bounded (2s timeout + give-up-after-2-retries) so an unreachable Redis fails fast.
export async function getRedisClient() {
  if (_client) return _client;
  if (_connecting) return _connecting;
  _connecting = (async () => {
    const createClient = await loadCreateClient();
    const url = redisUrl();
    const c = createClient({
      url,
      socket: {
        connectTimeout: 2000,
        reconnectStrategy: (retries) => (retries >= 2 ? new Error("Redis unreachable") : 100),
      },
    });
    c.on("error", () => {});
    await c.connect();
    _client = c;
    _connecting = null;
    log.info("redis.connect", { url });
    return c;
  })();
  try {
    return await _connecting;
  } catch (e) {
    _connecting = null;
    throw e;
  }
}

// A dedicated, already-connected connection for SUBSCRIBE (a subscribed connection can only
// ping/subscribe/unsubscribe — commands like XRANGE must go on getRedisClient()). The shim's
// duplicate() does NOT auto-connect, so connect explicitly before the caller subscribes.
export async function getSubscriberClient() {
  const base = await getRedisClient();
  const sub = base.duplicate();
  await sub.connect();
  return sub;
}

export async function closeRedis() {
  if (_client) {
    try { await _client.quit(); } catch { /* ignore */ }
    _client = null;
  }
  _connecting = null;
}

// Test hook: delete only keys under a prefix (never flushDb — parallel test files share one DB).
export async function flushPrefix(prefix) {
  const c = await getRedisClient();
  const keys = [];
  for await (const k of c.scanIterator({ MATCH: `${prefix}*`, COUNT: 500 })) keys.push(k);
  if (keys.length) await c.del(keys);
}

// Test hook: drop the cached singleton without quitting.
export function __resetClient() {
  _client = null;
  _connecting = null;
}
