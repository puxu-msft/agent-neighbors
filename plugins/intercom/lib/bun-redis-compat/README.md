# bun-redis-compat

A **node-redis-compatible `createClient`** layered over Bun's built-in [`Bun.RedisClient`](https://bun.sh/docs/api/redis).

## Why

Bun ships a native Redis client (implemented in Zig, built into the runtime). It **loads in ~0ms** and connects to localhost in well under a millisecond. A node-redis npm package (`@redis/client` / `ioredis`) by contrast costs **~80ms just to load its module graph** before any I/O. For short-lived processes that open one connection, do a little work, and exit (CLI hooks, scripts), that load cost dominates startup.

This module lets code written against **node-redis v4** (`@redis/client`) keep its exact call sites — `createClient`, `eval({keys,arguments})`, `scanIterator`, `hGetAll`, `subscribe(channel, cb)`, … — while running on Bun's native client. It bridges two gaps in one thin layer:

1. **API names**: Bun uses lowercase/`send`-based commands; node-redis uses camelCase + options objects.
2. **RESP3 vs RESP2 shapes**: Bun decodes RESP3 (booleans, maps, sets); node-redis v4 defaults to RESP2. This module normalizes the differences (e.g. `hSetNX` → boolean, `zRangeWithScores` → `[{value,score}]`).

Measured: per-process Redis cost drops from **~96ms** (`@redis/client`: ~78ms load + ~18ms connect) to **~1ms** (0ms load + ~0.6ms connect). See `exp/bun-native-redis/FINDINGS.md` for the spike that established this.

## Standalone by design

This module imports **only the `bun` builtin** — no other dependencies, no project-internal imports. It is self-contained so it can be lifted out into its own published npm package verbatim. It currently lives vendored in-tree (`plugins/intercom/lib/bun-redis-compat/`) for the plugin's "copy-and-run, no install" deployment model.

## API coverage

Covers the node-redis surface used in practice (extend as needed — the passthrough pattern is trivial):

- **lifecycle**: `createClient({url, socket:{connectTimeout, reconnectStrategy}})`, `connect`, `quit`/`disconnect`, `on` (no-op), `duplicate`, `sendCommand`
- **scripting/scan**: `eval({keys,arguments})`, `evalSha`, `scanIterator({MATCH,COUNT,TYPE})`
- **strings/keys**: `get`, `set` (+EX/PX/NX/XX), `del`, `exists`, `expire`, `flushDb`, `configSet`
- **sets**: `sAdd`, `sRem`, `sMembers`, `sIsMember`, `sCard`
- **hashes**: `hGet`, `hSet` (field-value or object), `hSetNX`, `hGetAll`, `hmGet`, `hKeys`, `hLen`, `hDel`, `hExists`
- **sorted sets**: `zAdd`, `zRangeByScore`, `zRangeWithScores`

## Pub/Sub limitation (important)

Bun's pub/sub supports **exact-channel `subscribe(channel, callback)` only** (callback receives `(message, channel)`; keyspace notifications work). **Pattern subscribe (`pSubscribe`) is NOT supported by Bun** — this module's `pSubscribe` throws a clear error. Callers needing pattern subscriptions must use a node-redis client for that one connection.

## Usage

```js
import { createClient } from 'bun-redis-compat' // or the vendored relative path

const client = createClient({ url: 'redis://127.0.0.1:6379' })
await client.connect()
await client.set('k', 'v')
const v = await client.get('k')               // 'v'
for await (const key of client.scanIterator({ MATCH: 'k*', COUNT: 100 })) { /* ... */ }
await client.subscribe('__keyspace@0__:k', (message, channel) => { /* ... */ })
```

## Tests

Validated by differential testing against `@redis/client` (the oracle) — see `plugins/intercom/tests/bun-redis-compat.test.mjs`. Run under Bun: `bun test tests/bun-redis-compat.test.mjs`.
