# bun-redis-compat (vendored)

> **VENDORED COPY — provenance.** This directory is a verbatim copy of the sibling
> `intercom` plugin's shim at `../../../../plugins/intercom/lib/bun-redis-compat/`
> (in the parent `neighbors` monorepo), vendored into `claude-remote-3rd` on 2026-07-03
> for the rc-bridge work-queue Redis backend (ADR: rc-bridge Redis work-queue backend).
> It depends ONLY on the `bun` builtin, so it copies cleanly across the repo boundary.
> **If you fix a bug here, mirror it upstream** (or vice-versa) — the two copies can drift.

---

A **node-redis-compatible `createClient`** layered over Bun's built-in [`Bun.RedisClient`](https://bun.sh/docs/api/redis).

## Why

Bun ships a native Redis client (implemented in Zig, built into the runtime). It **loads in ~0ms** and connects to localhost in well under a millisecond. A node-redis npm package (`@redis/client` / `ioredis`) by contrast costs **~80ms just to load its module graph** before any I/O. For short-lived processes that open one connection, do a little work, and exit (CLI hooks, scripts), that load cost dominates startup.

This module lets code written against **node-redis v4** (`@redis/client`) keep its exact call sites — `createClient`, `eval({keys,arguments})`, `scanIterator`, `hGetAll`, `subscribe(channel, cb)`, … — while running on Bun's native client. It bridges two gaps in one thin layer:

1. **API names**: Bun uses lowercase/`send`-based commands; node-redis uses camelCase + options objects.
2. **RESP3 vs RESP2 shapes**: Bun decodes RESP3 (booleans, maps, sets); node-redis v4 defaults to RESP2. This module normalizes the differences (e.g. `hSetNX` → boolean, `zRangeWithScores` → `[{value,score}]`).

## Standalone by design

This module imports **only the `bun` builtin** — no other dependencies, no project-internal imports. Self-contained so it can be lifted out into its own published npm package verbatim.

## API coverage

Covers the node-redis surface used in practice (extend as needed — the passthrough pattern is trivial):

- **lifecycle**: `createClient({url, socket:{connectTimeout, reconnectStrategy}})`, `connect`, `quit`/`disconnect`, `on` (no-op), `duplicate`, `sendCommand`
- **scripting/scan**: `eval({keys,arguments})`, `evalSha`, `scanIterator({MATCH,COUNT,TYPE})`
- **strings/keys**: `get`, `set` (+EX/PX/NX/XX), `del`, `exists`, `expire`, `flushDb`, `configSet`
- **sets**: `sAdd`, `sRem`, `sMembers`, `sIsMember`, `sCard`
- **hashes**: `hGet`, `hSet` (field-value or object), `hSetNX`, `hGetAll`, `hmGet`, `hKeys`, `hLen`, `hDel`, `hExists`
- **sorted sets**: `zAdd`, `zRangeByScore`, `zRangeWithScores`

> **No LIST helpers.** There is no `lRange`/`lPush`/`rPush`/`lPop`. The rc-bridge work-queue
> reaches LIST commands two ways: write ops (LPOP/LPUSH) run inside Lua `redis.call` via `eval`,
> and non-Lua LIST access (RPUSH/LRANGE) goes through the raw `sendCommand([...])` escape hatch.

## Pub/Sub limitation

Bun's pub/sub supports **exact-channel `subscribe(channel, callback)` only**. **Pattern subscribe (`pSubscribe`) is NOT supported by Bun** — this module's `pSubscribe` throws. (The work-queue backend uses no pub/sub.)
