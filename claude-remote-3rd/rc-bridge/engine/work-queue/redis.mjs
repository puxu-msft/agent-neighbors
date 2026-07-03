// work-queue/redis.mjs — Redis-backed lease-reclaiming work queue (opt-in via RC_REDIS_URL).
// Same port as memory.mjs, but shareable across processes: multiple broker/API processes can
// claim from one queue, and a dead worker's expired lease is reclaimed cross-process.
//
// Storage layout (keys under keyPrefix, default "rcbridge:workq"; single-instance assumption):
//   <p>:queued    LIST   FIFO of JSON(item)     — enqueue=RPUSH, claim=LPOP, reclaim=LPUSH(front)
//   <p>:claimed:z ZSET   member=id score=leaseUntil
//   <p>:claimed:h HASH   id -> JSON(item)
//
// Determinism: `now` is the caller-injected integer (engine never reads a clock). We compute
// now+leaseMs in JS and pass it as the ZSET score; Lua never reads the server clock — so the
// integer-`now` tests are as deterministic here as for the memory backend.
//
// Atomicity: every WRITE op (claim/heartbeat/ack/reclaim) is a single Lua EVAL (Redis arbitrates).
// Their replies are RESP-native (bulk string / integer / array-of-strings) so they round-trip
// through the shim's raw eval() with no shape issues. snapshot() is the one non-atomic read (it
// feeds only the best-effort observability mirror; a torn read there is tolerable — see contract.md).
// The shim has no LIST helpers, so RPUSH/LRANGE use the raw sendCommand([...]) escape hatch, and
// LPOP/LPUSH live inside Lua via redis.call.
import { createLogger } from "../../../shared/log.mjs";

const log = createLogger("rc-bridge.workq.redis");

// LPOP one queued item; if present, record it claimed under lease score. Returns the item JSON
// (bulk string) or false. The decode is pcall-guarded: a malformed item (no valid JSON, or no `id`)
// is LPUSHed back to the front and the call returns "no claim" rather than aborting mid-script after
// the LPOP — which would drop the item into neither queue nor claimed set (a silent at-least-once
// violation, asymmetric with the memory backend that never parses). Unreachable for in-tree
// producers (all emit {id,sessionId}); this only bounds the blast radius of an unexpected producer.
const CLAIM_LUA = `
local item = redis.call('LPOP', KEYS[1])
if not item then return false end
local ok, decoded = pcall(cjson.decode, item)
if not ok or type(decoded) ~= 'table' or decoded['id'] == nil then
  redis.call('LPUSH', KEYS[1], item)
  return false
end
local id = decoded['id']
redis.call('HSET', KEYS[3], id, item)
redis.call('ZADD', KEYS[2], ARGV[1], id)
return item`;

// Extend a lease iff the id is still claimed. Returns 1 (extended) or 0 (unknown id).
const HEARTBEAT_LUA = `
if redis.call('ZSCORE', KEYS[1], ARGV[1]) then
  redis.call('ZADD', KEYS[1], ARGV[2], ARGV[1])
  return 1
end
return 0`;

// Remove a claim. Returns 1 if it existed, else 0.
const ACK_LUA = `
local existed = redis.call('ZREM', KEYS[1], ARGV[1])
redis.call('HDEL', KEYS[2], ARGV[1])
return existed`;

// Move every claim whose lease expired (score <= now) back to the front of the queue. Returns the
// reclaimed ids. Ascending score-then-lexical order (differs from memory's claim-order reversal for
// a multi-item batch — documented in contract.md; no consumer depends on batch order). A z-entry with
// no matching h-entry (an orphan; only reachable via a malformed CLAIM, itself unreachable in-tree)
// is swept with a bare ZREM so it can't accumulate across reclaims.
const RECLAIM_LUA = `
local ids = redis.call('ZRANGEBYSCORE', KEYS[2], '0', ARGV[1])
local out = {}
for i = 1, #ids do
  local id = ids[i]
  local item = redis.call('HGET', KEYS[3], id)
  if item then
    redis.call('LPUSH', KEYS[1], item)
    redis.call('HDEL', KEYS[3], id)
    redis.call('ZREM', KEYS[2], id)
    out[#out + 1] = id
  else
    redis.call('ZREM', KEYS[2], id)
  end
end
return out`;

// `getClient` is an async () => client — typically conn.mjs's memoizing getRedisClient singleton,
// so the client is resolved lazily on first method call (construction stays synchronous) and reused
// thereafter. Tests inject their own getClient. `keyPrefix` scopes all keys.
export function createRedisWorkQueue({ getClient, keyPrefix }) {
  const queuedKey = `${keyPrefix}:queued`;
  const zKey = `${keyPrefix}:claimed:z`;
  const hKey = `${keyPrefix}:claimed:h`;
  const keys = [queuedKey, zKey, hKey];

  return {
    isRedis: true, // backend marker: engine skips file save() + zeroes the mirror at construction

    async enqueue(item) {
      const client = await getClient();
      // LIST write via the raw escape hatch (shim has no rPush helper).
      await client.sendCommand(["RPUSH", queuedKey, JSON.stringify(item)]);
      return item.id;
    },

    async claim(leaseMs, now) {
      const client = await getClient();
      const raw = await client.eval(CLAIM_LUA, { keys, arguments: [String(now + leaseMs)] });
      return raw ? JSON.parse(raw) : null;
    },

    async heartbeat(id, leaseMs, now) {
      const client = await getClient();
      const r = await client.eval(HEARTBEAT_LUA, { keys: [zKey], arguments: [id, String(now + leaseMs)] });
      return Number(r) > 0;
    },

    async ack(id) {
      const client = await getClient();
      const r = await client.eval(ACK_LUA, { keys: [zKey, hKey], arguments: [id] });
      return Number(r) > 0;
    },

    async reclaim(now) {
      const client = await getClient();
      const ids = await client.eval(RECLAIM_LUA, { keys, arguments: [String(now)] });
      return Array.isArray(ids) ? ids : [];
    },

    // Non-atomic 3-command read for the observability mirror only. Defensive per-entry JSON.parse:
    // a malformed value is skipped + logged rather than thrown, so a mirror refresh can never reject
    // an already-committed mutation (the write Lua ran first). Under normal operation every stored
    // value is JSON we produced, so malformed data is unreachable.
    async snapshot() {
      const client = await getClient();
      const rawQueued = await client.sendCommand(["LRANGE", queuedKey, "0", "-1"]);
      const scored = await client.zRangeWithScores(zKey, 0, -1); // [{value:id, score:leaseUntil}]
      const items = await client.hGetAll(hKey); // { id: JSON(item) }
      const queued = [];
      for (const s of rawQueued ?? []) {
        try { queued.push(JSON.parse(s)); }
        catch (e) { log.warn("workq.snapshot.bad_queued", { err: String(e) }); }
      }
      const claimed = [];
      for (const { value: id, score } of scored ?? []) {
        try { claimed.push({ id, leaseUntil: Number(score), item: JSON.parse(items[id]) }); }
        catch (e) { log.warn("workq.snapshot.bad_claimed", { id, err: String(e) }); }
      }
      return { queued, claimed };
    },

    // No-op: Redis is the queue's source of truth; a fresh process resumes from Redis, not from the
    // file snapshot. (The engine zeroes its in-memory `state.queue` mirror at construction for redis
    // so a stale file never surfaces phantom queued items before the first mutation refreshes it.)
    async restore() { /* intentionally empty */ },
  };
}
