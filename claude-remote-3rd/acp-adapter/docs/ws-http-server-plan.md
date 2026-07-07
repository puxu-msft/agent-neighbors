# Implementation plan — WS/HTTP server mode for claude-acp

> 文档约定：英文一段 + 中文一段交叉双语。代码标识符保持英文半角。
>
> This is the concrete implementation plan for [`ws-http-server-design.md`](ws-http-server-design.md) (the adversarially-reviewed design-of-record). The long-lived-query prerequisite (Phases B/C/D — `dispose()`, husk-guard, process-death reaping, live `Query` interrupt) has **shipped** (`dcb2912`), so server mode is now unblocked. This plan translates the design into ordered, suite-green increments and pins the **verified** SDK API.
>
> 这是 [`ws-http-server-design.md`](ws-http-server-design.md) 的具体实施计划。硬前置 long-lived-query B/C/D 已交付(`dcb2912`),server 模式解锁。本计划把设计落成有序、套件绿的增量,并钉住**已核验**的 SDK 接口。

## 0. Verified SDK API (installed `@agentclientprotocol/sdk` v1.0.0) / 已核验 SDK 接口

The design's central bet — "the SDK already ships the server" — is **confirmed** against the installed typings. The concrete surface (correcting a few names the design left approximate):

- **`@agentclientprotocol/sdk/experimental/server` → `class AcpServer`:**
  - `constructor(options: { createLegacyAgent: (conn: AgentSideConnection) => Agent })` — our per-connection factory. (`createAgent`/`agent` variants also exist; we use `createLegacyAgent` because our `createAgent(conn)` returns a **bare `Agent`**.)
  - `handleRequest(req: Request, options?): Promise<Response>` — **Fetch-standard, no `node:*`** → drops straight into `Bun.serve({ fetch })`. (The design's key claim: TRUE.)
  - `prepareWebSocketUpgrade(options?): { connectionId: string; accept(socket: WebSocketLike): void; reject(): void }` — call BEFORE accepting the HTTP upgrade; `accept()` takes a **`WebSocketLike`**.
  - `close(): Promise<void>` — closes all connections owned by the server.
- **`WebSocketLike`** (`ws-utils`): `{ send(data: string): void; close(code?, reason?): void; addEventListener?/removeEventListener?/on?/off?/removeListener? }`. The SDK drives it via `onWebSocket(socket, type, listener)` which probes **`socket.on` FIRST, then `addEventListener`** (`ws-utils.js:1-15`) — so the Bun shim must expose **ONLY `addEventListener`/`removeEventListener`** (with a `{ data }` event shape, matching the SDK's own `FakeServerSocket`) and NOT `on`, or the SDK takes the EventEmitter branch (`normalizeEventEmitterMessageArgs`, a `(data, isBinary)` decode contract). Bun's `ServerWebSocket` has `send`/`close` but its `message`/`close`/`error` handlers are **server-level** callbacks, not per-socket listeners → the **shim** (`ws-adapter.ts`) keeps a per-socket listener table and the Bun server-level `websocket` handlers demux to the right socket via `ws.data`.
- **Client oracles (the independent test oracle, `self-consistent-needs-independent-oracle`):** `@agentclientprotocol/sdk/experimental/http-client` → `createHttpStream(url, opts): Stream`; `.../experimental/ws-client` → `createWebSocketStream(url, opts): Stream`. A `ClientSideConnection` over either drives the real wire against our server — not a self-test.
- **Node adapters exist too** (`experimental/node`: `createNodeHttpHandler`, `createNodeWebSocketUpgradeHandler`) — NOT used (we target Bun's Fetch `serve`), but they confirm the runtime-swap seam and are the fallback if we ever move off Bun.

已核验:`AcpServer.handleRequest(Request)` 是 Fetch 标准(进 `Bun.serve({fetch})`,无 `node:*`);`prepareWebSocketUpgrade().accept(socket: WebSocketLike)` 走 WS;构造用 `createLegacyAgent`(我们的 `createAgent(conn)` 返回裸 `Agent`);Bun `ServerWebSocket` 需 shim(server 级回调 demux 到 per-socket 监听);客户端 oracle 为 `createHttpStream`/`createWebSocketStream`。

## 1. Module structure / 模块结构

Per the design §3, a **front-end layer** above the UNCHANGED engine. New files, all under `src/`:

```
src/
  index.ts            CLI shell: read CLAUDE_ACP_MODE (default "agent"), dispatch stdio vs server (thin, non-testable)
  config.ts           NEW — layered env<flag config: mode/host/port/auth token/allowed origins (pure, unit-tested)
  frontend/
    stdio.ts          NEW — agent mode: the testable logic today inlined in index.ts (build ndJsonStream over process stdio → serve())
    server.ts         NEW — server mode: Bun.serve + AcpServer(createLegacyAgent) + auth + per-connection dispose wiring
  server/
    listen.ts         NEW — Bun.serve: bind (loopback default), route HTTP fetch → handleRequest, WS upgrade → prepareWebSocketUpgrade+accept; the ONLY Bun-runtime-bound file besides ws-adapter
    ws-adapter.ts     NEW — Bun ServerWebSocket → WebSocketLike shim (per-socket listener table + demux)
    auth.ts           NEW — bearer check + Origin/Host allowlist (pure, unit-tested)

  serve.ts            UNCHANGED (already transport-agnostic + disposeOnClose); server.ts reuses the same dispose-on-close pattern per connection
  agent.ts session.ts consumer.ts turn.ts reducer/ driver/ helper/   UNCHANGED engine (createAgent already returns dispose)
```

Dependency direction: `index.ts → {config, frontend/stdio, frontend/server}`; `frontend/server → {server/listen, server/auth, AcpServer, agent.createAgent}`; `server/listen → {server/ws-adapter, server/auth}`. The engine core has **zero** inbound arrows from any transport. Runtime-bound code is confined to `listen.ts` + `ws-adapter.ts`.

引擎核心零传输入边;runtime 相关只锁 `listen.ts` + `ws-adapter.ts`。

## 2. Per-connection agent + dispose (the load-bearing reuse) / 每连接 agent + dispose

`AcpServer` invokes `createLegacyAgent(conn)` once per accepted connection → each connection gets its own `createAgent(conn)` (its own session manager + `dispose`). We MUST wire `dispose` per connection (else a closed connection leaks its sessions' `claude` subprocesses — the exact multi-connection hazard B/C/D's `dispose()` exists for):

```ts
const factory = (conn: AgentSideConnection): Agent => {
  const agent = createAgent(conn);
  // C1 (review): the SDK assigns `conn.connection` only AFTER this factory returns
  // (acp.js: `this.connection = ...toAgent(this)...`), so `conn.closed` (a getter over
  // `this.connection.closed`) THROWS synchronously during the factory call — and
  // disposeOnClose would swallow it → dispose never registers → subprocess leak.
  // Defer the `.closed` read past construction with queueMicrotask.
  queueMicrotask(() => void disposeOnClose(conn, () => agent));
  return agent;
};
const server = new AcpServer({ createLegacyAgent: factory });
```

`disposeOnClose` (already in serve.ts) awaits `conn.closed` then `agent.dispose?.()`, logging+swallowing failures. Reused for both frontends — but in the server factory it MUST be deferred (C1); `serve()` calls it OUTSIDE the constructor, so stdio needs no defer.

每连接一个 `createAgent(conn)`(自带 dispose);工厂内 `disposeOnClose(conn)` 接 `conn.closed`→`dispose`,复用 serve.ts 的同一路径。

## 3. Auth & network safety (lands WITH the port, design §6) / 鉴权与网络安全(与端口同增量)

`server/auth.ts` (pure): validated at the `Bun.serve` entry, BEFORE the request reaches the SDK.
- **Bearer:** `Authorization: Bearer <token>` compared (constant-time) to `CLAUDE_ACP_AUTH_TOKEN`. On HTTP: read in the `fetch` handler → 401 before `handleRequest`. On WS: check before `server.upgrade()` → reject the upgrade.
- **Default bind `127.0.0.1`** (`CLAUDE_ACP_HOST`); non-loopback requires explicit opt-in (documented "requires reverse proxy + `wss://`" — bearer over cleartext on a routable iface is replayable).
- **Origin/Host allowlist** (`CLAUDE_ACP_ALLOWED_ORIGINS`): defeats DNS-rebinding / a malicious web page POSTing to `http://localhost:PORT`.
- **TLS deferred to a reverse proxy** — safe ONLY because of loopback-default.
- **`_meta.claudeCode.options` privilege fields (`env`/`hooks`/`mcpServers`) disabled in server mode, day-1** — this passthrough is not implemented today, so this is "if/when options passthrough lands it must carry the whitelist"; for now assert (test) that a client-supplied `_meta.options.env|hooks|mcpServers` is ignored in server mode.

鉴权在进 SDK 前(HTTP 在 fetch 读 Authorization、WS 在 upgrade 前);默认环回;Origin/Host 白名单防 DNS-rebinding;TLS 靠反代(前提环回);server 模式 day-1 禁用 `_meta.options` 的 env/hooks/mcpServers。

## 4. Per-session isolation (day-1, design §5) / per-session 隔离

The Agent SDK spawns one `claude` per session with its own `cwd`/`env`; isolation is `CLAUDE_CONFIG_DIR` + `cwd`, injected via `options.env`. **Seam work required** (verify against as-built `driver/types.ts` + `driver/local-sdk.ts` + `consumer.ts`'s `CreateQueryParams`): the local query factory must thread a per-session `env: { ...process.env, CLAUDE_CONFIG_DIR: <per-session dir>, CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE: <per-session ns> }` into `sdk.query({ options: { env } })`. `cwd` is already per-session (`Session.cwd`). The per-session config-dir template + namespace come from config (§6). **In stdio (agent) mode this is a no-op (one session-space per process); it is a server-mode concern**, so the env injection is gated on a per-session isolation input being present.

隔离 day-1:经 `options.env` 注入 per-session `CLAUDE_CONFIG_DIR` + intercom namespace(须扩 local query factory 的 env 线);`cwd` 已 per-session;stdio 模式 no-op。

## 5. Multi-connection safety (lands WITH Phase 2, design §8) / 多连接安全

B/C/D delivered per-connection `dispose()`, husk-guard, process-death reaping. Server-BUILT in Phase 2 (the increment that opens a port to >1 client — all these windows open at once):
- **`maxSessions` ceiling + idle eviction** — the WSL host has a documented orphan-accumulation crash vector ([[wsl-windows-commit-exhaustion-crash]]); a multi-session server MUST bound process count. LRU-evict idle sessions past the ceiling (their `dispose()` aborts the subprocess).
- **Per-`sessionId` adopt/resume-spawn lock** — as-built `session.ts` `adopt()` (verify current line) has no locking; two racing reconnects both spawn. A per-sessionId in-flight lock must land in the SAME increment that opens multi-connection.
- **Reconnect semantics:** ACP v1 reconnect = new transport connection + `session/load` (state from the on-disk transcript via the unified id). Verify the as-built `loadSession` replay works across a fresh connection.

多连接安全随 Phase 2 落地:`maxSessions`+空闲驱逐(守进程数)、per-sessionId adopt/resume 锁(防双 spawn)、reconnect=新连接+`session/load`。

## 6. Configuration (`config.ts`, design §7) / 配置

Layered env < flag:
- `CLAUDE_ACP_MODE = agent | server` (default `agent`).
- `CLAUDE_ACP_HOST` (default `127.0.0.1`), `CLAUDE_ACP_PORT`.
- `CLAUDE_ACP_AUTH_TOKEN` (bearer).
- `CLAUDE_ACP_ALLOWED_ORIGINS` (comma-separated Origin/Host allowlist).
- Per-session isolation inputs: `CLAUDE_ACP_SESSION_CONFIG_DIR_TEMPLATE`, `CLAUDE_ACP_SESSION_NAMESPACE_TEMPLATE` (or a base dir the manager suffixes with the sessionId).
Pure parse/validate (unit-tested): reject a server mode with no auth token unless an explicit `CLAUDE_ACP_ALLOW_NO_AUTH=1` escape (fail-safe: an unauthenticated port drives real `claude` tool execution).

## 7. Phasing — suite green at each step / 阶段:每步都绿

> **As-built (2026-07-07):** **Phase 1 shipped** (`0e887f6`). **Phase 2 shipped + reviewed to consensus** (`88c4766` auth+registry, `94f6266` env seam, `e025a3d` registry injection, `b73aee1` WS transport on Bun.serve, `499c7ad` review fixes, `c4b261b` test hardening) — a **3-round** adversarial review found + fixed the `admitSpawn` TOCTOU (serialized + markActive-before-admit) and the C1 dispose-on-WS-close test gap, and closed the regression-test vacuity (both mutations now caught deterministically). **The WS server is live end-to-end** (initialize + newSession + prompt over a real `Bun.serve` via the SDK `createWebSocketStream` oracle; auth 401/403 at the entry; per-connection dispose fires on WS close, proven by probe).
>
> **Phase 3 shipped + reviewed to consensus (2-round, both reviewers SOUND).** The HTTP/SSE leg is now live end-to-end and the **3-transport parity matrix** (stdio in-memory ndJson + ws + http/sse) is green: for a fixed prompt every transport emits the IDENTICAL `session/update` frame sequence, completes the same `request_permission` round-trip with the decision honoured, interrupts on `session/cancel`, and carries the `_meta.claudeCode` enrichment — each driven by the SDK's OWN client transport as an independent oracle (`test/transport-parity.test.ts` + `test/support/parity-sdk.ts`). **Two real Bun-specific HTTP/SSE bugs were found by building the http leg and fixed in a new unit-tested `server/sse-prime.ts`** (extracted from the `listen.ts` I/O shell so the logic is coverage-counted — plan §11 M3): **(1) header-flush deadlock** — Bun withholds a streaming Response's headers until its first body byte, but the streamable-HTTP client `await`s the SSE GET headers BEFORE POSTing a session message and the SDK's SSE body is silent until that POST → a ~15s stall broken only by the SDK's 15s keep-alive; `primeSseHeaders` prepends one keep-alive comment (`:\n\n`, byte-identical to the SDK's, ignored by the parser) to flush headers at once. **(2) idle-reap** — Bun's default `idleTimeout` (10s, effective reap ~12s) is SHORTER than the SDK's 15s SSE keep-alive, so a quiet-but-live stream (a turn whose first token takes a while) is reaped ~3s before a keep-alive can reset the timer; shipped `idleTimeout: 255` (> keep-alive) fixes it, guarded by the fast `SSE_IDLE_TIMEOUT_SECONDS > SSE_KEEPALIVE_SECONDS` invariant test (a behavioural straddle test is inherently ≥15s wall-clock at Bun's flaky reap boundary; the reap mechanism is documented from probes in `sse-prime.ts` + independently reproduced in review). Also fixed on review: awaited (not `void`-swallowed) SSE cancel; fail-loud parity fake; a real bounded in-memory teardown barrier. **249 tests green.**
>
> **Phase 4 shipped + reviewed to consensus (2-round, both reviewers SOUND).** Lifecycle hardening + reconnect: **(a) time-based idle eviction** — `ServerRegistry.evictIdle(ttlMs)` tears down spawned+idle+expired sessions (reclaiming the WSL-orphan-vector subprocess of a vanished/long-idle client, plan §5-M2), driven by a `startIdleSweep` timer (extracted to unit-tested `server/idle-sweep.ts`; `unref`'d; `CLAUDE_ACP_SESSION_IDLE_TTL_MS`, default 30 min, `0`=off). Adversarial review found + fixed a mid-sweep **TOCTOU** (re-validate each victim against the live entry before teardown) and an **admitChain-bypass double-teardown race** (optimistic `spawned=false` reserve before the await); the teardown-hook "never throws" contract is now documented at the registry boundary. **(b) reconnect e2e over the wire** — `test/server-reconnect.test.ts` drives two real ws connections: connA creates+prompts a session, `evictIdle` reclaims it, connB (fresh connection) `session/load`s the same id and the transcript replays as `session/update` frames (the registry's release-on-teardown makes the id re-claimable); plus a single-owner-over-the-wire rejection. **(c) process-death + maxSessions** — already covered by deterministic unit tests (consumer process-death eviction, registry LRU/ceiling, session-manager reconnect handoff) rather than a flaky wall-clock stress test. **(d) docs** — README gains a full "Server mode (WS/HTTP)" section (env table + security posture); design verified-facts carry the Bun SSE findings. **263 tests green.**

**Phase 1 — front-end refactor + stdio parity (pure refactor, zero behaviour change).**
Extract the testable logic from `index.ts` into `frontend/stdio.ts` (`runStdio()`: build `ndJsonStream` over `process.stdio` → `serve()` → wire lifecycle). Add `config.ts` (`readConfig()` → `{ mode, host, port, ... }`) + `index.ts` dispatch (`mode==="server" ? runServer() : runStdio()`). `frontend/server.ts` is a stub throwing "not built" this phase. Export `disposeOnClose` from `serve.ts`. **Gate:** the stdio smoke test (`test/smoke.test.ts`) stays green (agent mode unchanged); `config.ts` unit tests; typecheck+lint; ≥80% per-file coverage.

**Phase 2 — server skeleton + WS + auth + isolation + multi-connection safety + single-session e2e.**
`server/auth.ts` (bearer + Origin/Host, unit-tested) + `server/ws-adapter.ts` (Bun `ServerWebSocket`→`WebSocketLike` shim, unit-tested against a Bun-WS mock: message/close/error demux) + `server/listen.ts` (`Bun.serve({ fetch, websocket })`: loopback-default; `fetch` = auth → WS-upgrade branch (`prepareWebSocketUpgrade` + `server.upgrade`) vs HTTP branch (Phase 3)) + `frontend/server.ts` (`AcpServer({createLegacyAgent: factory})` + per-connection `disposeOnClose` + the isolation env injection + `maxSessions`/idle eviction + per-sessionId adopt lock + `_meta.options` privilege-field disable). **Integration:** real `Bun.serve` on a random port + a real `ClientSideConnection` over `createWebSocketStream` (the oracle) + the programmable fake SDK query injected → one prompt + one `request_permission` round-trip + one `session/cancel`, e2e. **Security tests:** default bind loopback; missing/bad bearer rejected; disallowed Origin rejected; `_meta.options.{env,hooks,mcpServers}` stripped. **Isolation test:** two concurrent sessions get distinct `CLAUDE_CONFIG_DIR` (probe under an isolated test namespace + temp config dir, [[redis-test-namespace-isolation]]).

**Phase 3 — HTTP/SSE parity.**
`server/listen.ts` HTTP branch → `await server.handleRequest(req)` (SSE server→client is internal to `handleRequest`/`ConnectionState`), **wrapped by `primeSseHeaders` + shipped under `idleTimeout: 255`** to work around two Bun-specific SSE bugs found while building this leg (see the as-built note above and `server/sse-prime.ts`). HTTP smoke via `createHttpStream` (the oracle) running the SAME behaviour assertions as the WS smoke. **Gate:** the 3-transport parity matrix (design §12) — same `session/update` frame sequence for a fixed prompt across stdio/ws/http, `request_permission` round-trip, `session/cancel`, `_meta` enrichment present + neutral-ignorable. **Delivered** in `test/transport-parity.test.ts` (parity matrix) + `test/server-sse-prime.test.ts` (the SSE-prime unit + idleTimeout invariant).

**Phase 4 — reconnect + lifecycle hardening.**
Full reconnect semantics (new connection + `session/load` replay after eviction), process-death reaping under load, the 3-transport parity behaviour suite consolidated. `maxSessions`/idle-eviction stress. Docs (README/spec status) + the design's scope-boundary four-classification re-checked as-built. **Delivered** (see the as-built note above): time-based idle eviction (`server/idle-sweep.ts` + `ServerRegistry.evictIdle`, `test/server-idle-sweep.test.ts` + `test/server-registry.test.ts`), reconnect e2e over the wire (`test/server-reconnect.test.ts`), and the README server-mode section. Process-death/maxSessions rest on the existing deterministic unit tests rather than a flaky stress test. `rewindFiles` (file checkpointing) remains a distinct deferred non-goal (design §10), not part of this lifecycle phase.

## 8. Test strategy / 测试策略

- **Independent oracle:** wire correctness uses the SDK's own `createWebSocketStream`/`createHttpStream` client transports — never a self-consistent self-test.
- **Programmable fake SDK query** (reuse `test/consumer.test.ts`'s fake shape) injected so no live `claude` in CI.
- **3-transport parity matrix** (design §12): shared behaviour assertions run identically over stdio + ws + http; transport-specific assertions (bearer/Origin/loopback/reconnect) per remote transport.
- **Unit:** `auth` (bearer + Origin/Host), `ws-adapter` (Bun-WS mock → message/close/error demux, no listener leak), `config` (env<flag, no-auth fail-safe).
- **`bun test` green + typecheck + lint each phase; ≥80% per-file coverage; `reduce.ts` verbatim.** `index.ts`/`frontend/stdio.ts`/`server/listen.ts` are I/O shells (subprocess-only) → coverage-ignored like `index.ts`/`agent.ts` today, validated by the smoke tests.

## 9. Scope boundaries (design §10, unchanged) / 范围边界

**In:** stdio/ws/http parity · bearer auth · per-session isolation (`cwd`+`CLAUDE_CONFIG_DIR`+namespace) · the front-end refactor · multi-connection safety (maxSessions/idle/adopt-lock).
**Deferred (Phase-later / non-goal):** multi-tenant policy/budget/audit · resource quotas/cost caps · telemetry/audit sinks · DLP/redaction · `spawnClaudeCodeProcess` container isolation · multi-token/token-file auth · hostile-tenant subprocess strong-isolation (a future `frontend/` variant) · clustering/horizontal scale · same-session concurrent writes (server MUST reject a 2nd prompt on a busy session — a tested behaviour, not silently dropped) · hand-rolled JSON-RPC / altering ACP wire semantics.

## 10. Per-phase discipline / 每阶段纪律

Each phase: independent adversarial subagent review to consensus (double-sided closure) BEFORE the pathspec commit (own `claude-remote-3rd/acp-adapter/` paths only, `git add -- <paths>`); conventional commit; living docs (README/spec + this plan's as-built markers) updated at close. A DESIGN problem surfaced in review → pause + update the design-of-record + discuss, don't push through.

## 11. Review corrections (round 1 — plan adversarial review) / 复审修正(第 1 轮)

An independent adversarial reviewer traced every SDK claim into the compiled SDK + the as-built engine. **Core SDK bets all TRUE; Phase 1 SOUND (shipped `0e887f6`).** Findings + resolutions (fixed inline above where marked; the two HIGH items are design amendments below):

- **C1 (CRITICAL, fixed inline §2):** `disposeOnClose` must be **deferred** (`queueMicrotask`) in the server factory — `conn.closed` is a getter over `this.connection`, which the SDK assigns only AFTER the factory returns (`acp.js:1134-1136`), so an eager read throws and gets swallowed → dispose never fires → silent subprocess leak (passes stdio CI). A Phase-2 test MUST assert dispose actually fires on a WS/HTTP connection close (drive a real connection, close it, assert the session's teardown ran — not just that the wiring compiles).
- **L1 (fixed inline §0):** SDK probes `socket.on` FIRST then `addEventListener`; the shim exposes ONLY `addEventListener`/`removeEventListener` (`{ data }` shape), never `on`.
- **L3 (acknowledged):** `_meta.options` is an ABSENCE-assertion (no path threads client `env/hooks/mcpServers` into `sdk.query` today — only `claudeCode.rewind.messageId` is consumed) — a regression tripwire, not active stripping. Keep it labelled honestly.

### Amendment A (H1) — env isolation seam retargeted to the long-lived local path / 隔离 env 接缝改到长命 local 路径

The design §5 named `RunTurnParams`/`driver/types.ts`, but that feeds only the LEGACY per-turn `createLocalSdkDriver` (MA backend). The production local path is `createSessionManager` → `createLocalQueryFactory` (`local-sdk.ts:34-47`) → `sdk.query({ options })`, threaded via `CreateQueryParams`/`SessionRuntimeDeps` (`consumer.ts`). So per-session `env` is a **multi-hop thread (~5 files)**, NOT one field on `RunTurnParams`:
1. `CreateQueryParams` (consumer.ts) gains `env?: Record<string, string | undefined>`; `createLocalQueryFactory` passes it to `sdk.query({ options: { ...,, env } })`.
2. `SessionRuntimeDeps` (consumer.ts) gains `env?` (the per-session env), passed into `createQuery({ ..., env })` at the runtime's query-creation call site (incl. recreation).
3. `createSessionManager`/`ensureRuntime` (session.ts) computes the per-session env `{ ...process.env, CLAUDE_CONFIG_DIR: base/<sessionId>, CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE: prefix-<sessionId> }` from the config (§6) + sessionId, and passes it into the runtime deps.
4. `createAgent` (agent.ts) threads the config/env source in.
`cwd` is already per-session (unchanged). In stdio (agent) mode the env source is absent → no injection (behaviour-preserving). MA (per-turn) is out of scope for isolation this phase.

### Amendment B (H2) — a server-level cross-connection SessionRegistry (the design's "engine unchanged" framing was wrong) / server 级跨连接 SessionRegistry

`AcpServer` builds ONE `createAgent(conn)` per connection → each has its OWN `sessions` Map (`session.ts:156`). So per-session `busy`/`adopt()` are per-connection and **cannot** (a) bound GLOBAL `claude` process count (`maxSessions`), (b) stop two connections resuming the SAME `sessionId` from spawning two subprocesses on one transcript, or (c) enforce "reject a 2nd concurrent prompt on a busy session" across connections. These need **server-level shared state above the per-connection managers**. Resolution (a lighter registry than full cross-connection session SHARING — sessions stay per-connection-owned; the registry is admission control):

```ts
interface ServerRegistry {
  /** Global subprocess ceiling: try to admit a new session's query spawn. */
  admitSpawn(sessionId: string): "ok" | "at-capacity";
  releaseSpawn(sessionId: string): void;                 // on teardown/eviction
  /** Single-owner-per-sessionId: claim ownership for a connection, or report the
   *  conflicting owner (a concurrent live connection already drives this id). */
  claim(sessionId: string, ownerConnId: string): "ok" | "in-use-elsewhere";
  release(sessionId: string, ownerConnId: string): void; // on session teardown / connection close
}
```

- **Injection:** `createSessionManager(connection, sdk, opts?: { registry?: ServerRegistry; env?: ... })` (+ `createAgent`) gain an OPTIONAL `registry`. **Undefined in stdio → every method no-ops → zero behaviour change** (the "engine core" gains one optional, default-inert injection point — this is the honest correction to "engine unchanged"). `frontend/server.ts` constructs ONE `ServerRegistry` and passes it to EVERY per-connection factory.
- **maxSessions:** the local runtime calls `registry.admitSpawn` before creating its `query()` (lazy, first prompt); `at-capacity` → LRU-evict an idle session (its `dispose()` → `releaseSpawn`) then retry, or reject with a typed "server at capacity". `releaseSpawn` on teardown/eviction/process-death.
- **Single-owner / adopt-lock:** on `newSession`/`adopt` (load/resume/fork), the manager calls `registry.claim(sessionId, connId)`; `in-use-elsewhere` → **reject** with a typed error (Phase 2 — the safe default; a graceful HANDOFF that tears down the prior owner is Phase 4, review M2/L2). `release` on session teardown + connection `dispose`.
- **Idle eviction:** the registry (or the server front-end) tracks last-activity per session and LRU-evicts past `maxSessions`; eviction calls the owning manager's teardown. This also covers **M2** (a vanished HTTP client with no `DELETE` leaves its `ConnectionState` alive → its sessions are reclaimed by idle eviction, since HTTP dispose-on-close is non-deterministic). An explicit idle timeout is REQUIRED for the HTTP leg's correctness, not just hardening.

This changes the design's §5/§8: the registry is real (small) engine surgery, default-inert in stdio. Flagged to the user as a design amendment. It does NOT expand scope (maxSessions + adopt-lock were already Phase-2 in-scope); it corrects HOW they attach.

### M1 (fixed in the Phase-2 spec) — Bun WS accept happens in `websocket.open`, not `fetch` / Bun WS accept 在 open 回调

Bun's `ServerWebSocket` does not exist at upgrade time. Correct flow (the SDK tests don't model this — `FakeServerSocket` pre-exists): `fetch` → auth → `const prepared = server.prepareWebSocketUpgrade()` → `server.upgrade(req, { data: { prepared } })` → (if `upgrade()` returns false → `prepared.reject()`); then the server-level `websocket.open(ws)` → build the shim around `ws` (from `ws.data.prepared`) → `prepared.accept(shim)`; `message`/`close`/`error` demux to the shim's listeners via `ws.data`. **Phase 2 MUST add an integration test through a real `Bun.serve` upgrade** (via the SDK `createWebSocketStream` client oracle), not only an isolated `ws-adapter` mock — the mock cannot catch Bun's deferred-socket sequencing.

### M3 — coverage is a GLOBAL aggregate (not per-file); and `frontend/server.ts` splits testable logic out / 覆盖率是全局聚合

Bun 1.3.14's `coverageThreshold=0.8` is aggregate. Two consequences: (1) the subprocess-only shells (`frontend/stdio.ts` done; add `server/listen.ts` + `frontend/server.ts` bootstrap) go in `coveragePathIgnorePatterns`; (2) but the SAFETY logic (dispose wiring, adopt-lock, maxSessions, env injection) must NOT hide inside an ignored I/O shell — extract it into TESTABLE units: `server/registry.ts` (the `ServerRegistry` impl — unit-tested: ceiling, claim/conflict, LRU) + `server/auth.ts` (done in plan) + the manager-side wiring (covered by the session-manager tests with a fake registry). `frontend/server.ts`/`server/listen.ts` stay thin Bun-bootstrap shells (ignored); the logic they wire is tested elsewhere.

**Phase 2 is UNBLOCKED once Amendments A + B are folded in (env seam retarget + the injected `ServerRegistry`), C1's defer + test are in the Phase-2 checklist, and M1's accept-in-`open` + real-upgrade integration test are specified.** The design-of-record (`ws-http-server-design.md` §5/§8) should get a one-line pointer to these amendments.
