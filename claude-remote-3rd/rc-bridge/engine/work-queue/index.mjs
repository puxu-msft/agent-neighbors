// work-queue/index.mjs — backend factory for the work-queue port. Selects an in-memory or a
// Redis backend; both implement the same port (see contract.md). The engine calls this once and
// awaits every method uniformly, so memory (sync) and redis (async) are interchangeable.
//
// Selection precedence:
//   1. opts.workQueue         — a pre-constructed backend, injected (used by tests)
//   2. opts.backend === 'redis' | 'memory' — explicit override
//   3. RC_REDIS_URL present   — redis; otherwise memory (the default, unchanged behaviour)
import { createMemoryWorkQueue } from "./memory.mjs";
import { createRedisWorkQueue } from "./redis.mjs";
import { redisEnabled, getRedisClient, keyPrefix } from "../../redis/conn.mjs";

export function createWorkQueue(opts = {}) {
  if (opts.workQueue) return opts.workQueue;
  const useRedis = opts.backend === "redis" || (opts.backend == null && redisEnabled());
  if (useRedis) {
    return createRedisWorkQueue({ getClient: getRedisClient, keyPrefix: opts.keyPrefix ?? keyPrefix() });
  }
  return createMemoryWorkQueue();
}
