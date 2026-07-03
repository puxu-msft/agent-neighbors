// redis/conn.mjs — lazy-singleton Redis client + key-prefix for rc-bridge. Loaded/connected
// only when the Redis work-queue backend is selected (RC_REDIS_URL present). Adapted from the
// sibling intercom plugin's storage/redis/conn.mjs (parent neighbors monorepo), stripped of the
// intercom-specific namespace/git-commit-hash machinery — rc-bridge uses a flat RC_REDIS_PREFIX.
import { createLogger } from "../../shared/log.mjs";

const log = createLogger("rc-bridge.redis");

let _client = null;
let _connecting = null;

// Redis backend is enabled by PRESENCE of RC_REDIS_URL, not its truthiness. The default url below
// is only the connect target once enabled; an unset RC_REDIS_URL means "use the in-memory backend".
export function redisEnabled() {
  return "RC_REDIS_URL" in process.env;
}

export function redisUrl() {
  return process.env.RC_REDIS_URL || "redis://127.0.0.1:6379";
}

// Key prefix for all work-queue keys. Single-instance assumption (no cluster hash-tag needed).
export function keyPrefix() {
  return process.env.RC_REDIS_PREFIX || "rcbridge:workq";
}

// Runtime client selection: bun → vendored bun-redis-compat shim (0ms load); node → @redis/client.
// The dynamic import keeps redis code out of the load path until the first actual connect.
const IS_BUN = typeof Bun !== "undefined";
async function loadCreateClient() {
  if (IS_BUN) return (await import("../vendor/bun-redis-compat/index.mjs")).createClient;
  // node fallback: requires @redis/client to be installed. The project is bun-only, so this path
  // only triggers if someone runs under node — it will throw a clear "cannot find module" then.
  return (await import("@redis/client")).createClient;
}

// Lazy singleton: first call connects, subsequent calls reuse. Concurrent first-callers share one
// connect promise (no duplicate connects). Bounded connect (2s timeout + give-up-after-2-retries)
// so an unreachable Redis fails fast instead of hanging the caller or the test suite.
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
    c.on("error", () => {}); // swallow error events so an async error can't crash the process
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

// Startup fail-fast probe: connect once so an unreachable Redis surfaces a clear error at boot
// rather than on the first queue operation. Best-effort — callers decide whether to await it.
export async function assertRedisReady() {
  await getRedisClient();
}

// Lifecycle/test hook: disconnect and clear the singleton (register in shared/lifecycle shutdown).
export async function closeRedis() {
  if (_client) {
    try { await _client.quit(); } catch { /* ignore close errors */ }
    _client = null;
  }
  _connecting = null;
}

// Test hook: delete only keys under a given prefix (never flushDb — parallel test files share one DB).
export async function flushPrefix(prefix) {
  const c = await getRedisClient();
  const keys = [];
  for await (const k of c.scanIterator({ MATCH: `${prefix}*`, COUNT: 500 })) keys.push(k);
  if (keys.length) await c.del(keys);
}

// Test hook: drop the cached singleton without quitting (for re-selection across tests).
export function __resetClient() {
  _client = null;
  _connecting = null;
}
