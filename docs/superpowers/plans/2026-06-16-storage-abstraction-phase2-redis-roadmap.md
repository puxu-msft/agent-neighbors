# Plan 2 — Redis Backend + Cross-Machine (Roadmap)

> Executed in worktree `feat/storage-2-redis` (branched from main `16070d7`). Each milestone = its own bite-sized plan, subagent-driven + adversarial review, ending green. Merge to main at P7.

**Goal:** Implement the Redis backend for all 5 storage ports + cross-machine, **proving each adapter satisfies the SAME contract tests** the FS adapters pass (written backend-agnostic in 1A), plus a dual-namespace cross-machine integration test. FS stays the default; Redis is opt-in.

**Environment:** real Redis at `localhost:6379` (redis 8.8.0, via brew). `redis-cli` at `/home/linuxbrew/.linuxbrew/bin/redis-cli`. `notify-keyspace-events` currently empty (enable for WatchPort in P5).

**Client:** `node-redis` (`redis` pkg) as **optionalDependency** + dynamic `import('redis')`. Build marks `redis` **external** (`build/build.mjs` BUILD_OPTIONS `external:['redis']`) so bundles stay FS-zero-dep / install-by-copy safe. Redis backend in bare hooks requires `node_modules` present (acceptable per spec D3 — Redis is opt-in, breaks install-by-copy only when used).

**Selection (already in factory):** `CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND=redis` (or per-port `..._BACKEND_<PORT>=redis`) + `..._REDIS_URL` (default `redis://127.0.0.1:6379`) + `..._NEIGHBORS_NAMESPACE` (cross-machine repoKey, P6).

## Contract-test replay (the core method)
The 1A contract functions (`tests/contract/{kv,message,lock,liveness,watch}-contract.mjs`) are backend-agnostic. Each port gets a Redis wirer `tests/contract/redis-<port>.test.mjs` that:
- connects to `REDIS_URL`, **SKIPS the whole suite if Redis unreachable** (so `npm test` stays green without Redis),
- `FLUSHDB` (or a unique namespace) per test for isolation,
- runs the SAME `xContract(test, 'redis', () => getRedisXStore())`.
Both green (fs + redis) ⇒ the abstraction is proven backend-agnostic.

## Hard design rules (from spec §4–§8 + Plan-2 carried entry criteria)
- **§5.4 seq ordering:** MessageStore `publish` Lua = `seq=INCR k; ZADD chan seq member; HSET payload` (atomic, single RTT). `_order`=seq; `list`=`ZRANGEBYSCORE`. ULID stays identity only.
- **§5.2 lock steal:** Lua compare-and-delete by `lease` (`if HGET/GET lease==expected then DEL`). `tryCreate`=`SET NX`.
- **M3 Redis BLOCKER:** the cross-id overlapping-lock no-double-grant proof relied on FS sync-bodied ops; Redis async breaks it. **Serialize overlapping `lockAcquire` by canonical-prefix** (an in-process async mutex keyed by canonical resource, not lockId) **or** a server-side overlap-aware atomic. Add a concurrent-overlap regression test.
- **§6a server-TIME liveness:** beat + freshness computed from `redis.call('TIME')` (single authority), NOT cross-machine wall clock. `LivenessStore` Lua. (PEXPIRE-existence can't give graded ageMs → use server TIME.)
- **§4.4 WatchPort:** keyspace notifications (`CONFIG SET notify-keyspace-events`) OR `XREAD BLOCK`; MUST SUBSCRIBE-then-recheck-predicate (close the check→subscribe window) AND keep a poll `tickMs` fallback (edge loss / disconnect). Degrade to poll + `diag` if notifications unavailable.
- **§7a alias atomic claim:** `LockStore.tryCreate(aliasKey, {sid})` cross-machine atomic; gcDeadSessions reaps the alias-claim key. (Deferred from 1B.)
- **§7 cross-machine repoKey:** Redis key prefix `neighbors:{<repoKey>}:` where repoKey is cross-machine-stable (root-commit hash / remote URL / explicit `NEIGHBORS_NAMESPACE`), NOT local path.
- **§5.5 weak-commit:** Redis must NOT use MULTI to make cross-port commit more atomic than FS (keep the idempotent-recollect contract). publish-Lua is intra-port (fine).
- **list never throws / skips bad members** (per-member parse). `list` returns `_order`/ts for ordering+gc.
- **Hook Redis lifecycle:** one-shot hooks `finally client.quit()`, connect deadline ≤500ms, degrade-to-skip on failure (don't block session). PostToolUse beat fire-and-forget option.

## Milestones
- **P1 — Foundation + KVStore:** add `redis` optionalDep + install; `storage/redis/conn.mjs` (lazy client, REDIS_URL, namespace prefix); factory dynamic-imports redis adapters; `build` external:['redis']; `storage/redis/kv.mjs` (get/put/HSET-patch/Lua-casNumber/HINCRBY-incr/del/SCAN-or-set list); Redis test harness (connect/flush/skip); replay kv-contract on redis. Proves the whole pipeline end-to-end.
- **P2 — MessageStore:** `storage/redis/message.mjs` — publish-Lua seq, ZRANGEBYSCORE list, maxId, claim-Lua (ZREM new + ZADD cur + HSET claimed_ts). Replay message-contract (incl concurrent-claim single-winner, ordering).
- **P3 — LockStore:** `storage/redis/lock.mjs` — SET NX, read, SCAN list, lease compare-and-delete Lua (remove/steal). Canonical-prefix acquire serialization (the M3 blocker). Replay lock-contract + add cross-id concurrent-overlap test.
- **P4 — LivenessStore:** `storage/redis/liveness.mjs` — beat/freshness via server TIME Lua, listFresh. Replay liveness-contract.
- **P5 — WatchPort:** `storage/redis/watch.mjs` — keyspace notif + poll fallback + SUBSCRIBE-recheck + onTick/predicate/why. Enable notify-keyspace-events. Replay watch-contract.
- **P6 — Cross-machine:** repoKey (NEIGHBORS_NAMESPACE/root-commit); alias atomic claim (§7a) + gcDeadSessions reap; dual-namespace cross-machine integration test (two clients, injected clock skew, verify ordering/locks/liveness/wake/gc/alias cross-"machine"); hook connection lifecycle.
- **P7 — Merge:** full FS+Redis green; `npm test` (Redis tests skip if no redis, run when present); merge to main (rebuild bundles canonically); notify.

## Per-milestone plan files: `docs/superpowers/plans/2026-06-16-storage-2-p{N}-<slug>.md`
