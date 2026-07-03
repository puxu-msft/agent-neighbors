# bun-redis-compat (vendored, shared copy)

> **VENDORED COPY — provenance.** This is a verbatim copy of the shim also vendored at
> `rc-bridge/vendor/bun-redis-compat/`, placed under `shared/` so `managed-agents-api` can reuse
> it without a cross-member (MA → rc-bridge) source import. It depends ONLY on the `bun` builtin,
> so it copies cleanly. **Two copies can drift — if you fix a bug in one, mirror it to the other**
> (rc-bridge/vendor and shared/vendor). A future consolidation task may dedupe them onto this one.
> Copied 2026-07-03 for the MA SSE real-time Redis fanout (ADR-025).

---

A **node-redis-compatible `createClient`** over Bun's built-in `Bun.RedisClient`. See the rc-bridge
copy's README for full rationale; this copy exists purely so `shared/redis/conn.mjs` (and thus MA)
has a redis client without importing rc-bridge source.

## API coverage (unchanged from the source)

lifecycle (`createClient`, `connect`, `quit`/`disconnect`, `on`, `duplicate`, `sendCommand`),
scripting/scan (`eval`, `evalSha`, `scanIterator`), strings/keys, sets, hashes, sorted sets, and
exact-channel pub/sub (`subscribe`/`unsubscribe`/`publish`; `pSubscribe` throws — Bun has no pattern
subscribe).

> **No LIST or Stream helpers.** There is no `lRange`/`xAdd`/`xRange`. Reach LIST/Stream commands via
> the raw `sendCommand([...])` escape hatch, e.g. `sendCommand(['XADD', key, '*', 'd', json])`.

## Pub/Sub note (used by the SSE pump)

`subscribe(channel, (message, channel) => {})` takes over the connection — a subscribed client can
only ping/subscribe/unsubscribe. Issue other commands (XRANGE) on a separate connection: the SSE
pump uses `duplicate()` + `connect()` for the SUBSCRIBE connection and the shared command client for
XRANGE.
