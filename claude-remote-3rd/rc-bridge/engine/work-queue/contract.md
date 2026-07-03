# work-queue port contract

The engine talks to its work queue through one **port** with two interchangeable backends:
`memory.mjs` (in-memory, default) and `redis.mjs` (opt-in via `RC_REDIS_URL`). The factory
`index.mjs` (`createWorkQueue(opts)`) selects one. This file is the living spec of the port.

## Interface

```
enqueue(item)              -> id                 add an item to the tail (FIFO)
claim(leaseMs, now)        -> item | null        take the head under a lease expiring at now+leaseMs
heartbeat(id, leaseMs, now)-> boolean            extend a live claim's lease; false if id unknown
ack(id)                    -> boolean            remove a claim (work done); false if it wasn't claimed
reclaim(now)               -> id[]               return every expired claim to the queue; ids reclaimed
snapshot()                 -> { queued, claimed }observability view (see mirror note)
restore(snap)              -> void               seed from a snapshot (memory only; redis is a no-op)
```

- **work item** = `{ id, sessionId }`.
- **`now` is a caller-injected integer.** The engine never reads a clock; wall-clock enters only at
  the HTTP boundary (`api/control-plane.mjs`). The redis backend also does **not** read the server
  clock — it writes `now + leaseMs` as the ZSET score — so `now`-injected tests are deterministic on
  both backends.
- **memory** returns values synchronously; **redis** returns Promises. The engine `await`s uniformly
  (`await` on a non-Promise is identity), so both are drop-in.

## Backend marker

Each backend object carries `isRedis` (`false` for memory, `true` for redis). The engine reads this
(not the env) to decide whether to keep file durability + populate the `_state.queue` mirror from the
file (memory) or treat Redis as the source of truth and zero the mirror at construction (redis).

## Semantics that differ between backends (intentional)

- **Durability.** memory: the engine snapshots into `state.queue` and the file store `save()`s it on
  every mutation. redis: Redis is the source of truth; `restore()` is a no-op, the file `save()` is
  skipped, and `state.queue` is only a per-process best-effort mirror (see below).
- **`_state.queue` mirror (redis).** Refreshed from a non-atomic 3-command `snapshot()` after each
  member-changing mutation (not on heartbeat). Under multi-process load it is eventually-consistent
  and can transiently show an item in both `queued` and `claimed` (a torn read). It backs only the
  health/`/_state` endpoints — never durability or claim correctness. `snapshot()` JSON.parse is
  defensive (bad entries skipped + logged), so a mirror refresh can never reject an already-committed
  mutation.
- **Multi-item `reclaim` ordering.** memory returns expired items to the front in reverse claim
  order; redis returns them in `ZRANGEBYSCORE` (score-then-lexical) order. The **set** of reclaimed
  ids and at-least-once delivery are identical; only the batch ordering differs. No consumer depends
  on batch order (the broker takes the head one at a time), so this divergence is accepted and tests
  do not assert multi-item reclaim order.

## Guarantees held by both

- **At-least-once.** A claimed item whose lease expires is reclaimed, never lost (ADR-013). Redis
  `claim` is a single Lua EVAL, so two processes can never double-claim the same item.
- **Same signatures, same `now` semantics**, so the memory unit tests (`memory.test.mjs`) define the
  behavioural contract and the redis tests (`redis.test.mjs`) mirror the same invariants.

## Redis storage layout (redis.mjs)

Keys under `keyPrefix` (default `rcbridge:workq`; single-instance assumption, no cluster hash-tag):

| key | type | role |
|---|---|---|
| `<p>:queued` | LIST | FIFO of `JSON(item)` — enqueue=RPUSH, claim=LPOP, reclaim=LPUSH(front) |
| `<p>:claimed:z` | ZSET | member=id, score=leaseUntil |
| `<p>:claimed:h` | HASH | id → `JSON(item)` |

Write ops (claim/heartbeat/ack/reclaim) are single Lua EVALs. LIST access outside Lua (RPUSH/LRANGE)
uses the shim's raw `sendCommand([...])` because the vendored `bun-redis-compat` has no LIST helpers;
LPOP/LPUSH run inside Lua via `redis.call`.
