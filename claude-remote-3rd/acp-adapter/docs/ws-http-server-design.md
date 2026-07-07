# Design — WS/HTTP server transport for claude-acp

> 文档约定:英文一段 + 中文一段交叉双语(用户母语中文);代码标识符保持英文半角。本文是 [`spec.md`](spec.md) §8(Server mode)的展开设计,与 [`long-lived-query-plan.md`](long-lived-query-plan.md) 互为姊妹(同属 "v2 server-mode foundation")。
>
> This is the展开 design for [`spec.md`](spec.md) §8 (Server mode). It is the sibling of [`long-lived-query-plan.md`](long-lived-query-plan.md) — both are the "v2 server-mode foundation".

## Status / 状态

> **SHIPPED (2026-07-07) — server mode Phases 1–4 are on `main`.** This document is the **design-of-record** (kept for the rationale + review history); the authoritative **as-built** record is [`ws-http-server-plan.md`](ws-http-server-plan.md) §7. The "not yet implemented" framing below is preserved (struck through) as the original design-time status.
>
> **已交付（2026-07-07）—— server 模式 Phase 1–4 已在 `main`。** 本文是**设计依据**（保留以存决策理由 + 复审史）;权威的**竣工**记录是 [`ws-http-server-plan.md`](ws-http-server-plan.md) §7。下方「尚未实施」的措辞按归档惯例保留（加删除线）为设计期原始状态。

~~**Design — not yet implemented.**~~ This document is the design-of-record for adding **WS and HTTP transports** plus **basic server operation** (bearer auth + per-session isolation) to claude-acp, so the three ACP transports (stdio / ws / http) reach parity. It was rewritten after an independent adversarial review overturned the original "one subprocess per session + ACP proxy" approach — see [§13 Review record](#13-review-record--复审记录).

> **Implementation status (2026-07-07):** the long-lived-query prerequisite (§0) has SHIPPED. The concrete implementation plan is [`ws-http-server-plan.md`](ws-http-server-plan.md); **server Phases 1–4 (front-end layer + config through full server operation) have all SHIPPED to `main`** (as-built: that plan's §7). A plan-review round corrected two design points in this doc — **§5's env-isolation seam** (it is the long-lived `CreateQueryParams` path, NOT `RunTurnParams`) and **§8's maxSessions/adopt-lock** (they require a server-level cross-connection `ServerRegistry` injected into the per-connection managers — the "engine unchanged" framing needed this one optional, stdio-inert injection point). See [`ws-http-server-plan.md`](ws-http-server-plan.md) §11 Amendments A/B for the corrected approach; those supersede §5/§8 here where they differ.

~~**设计阶段,尚未实施。**~~ 本文是为 claude-acp 增加 **WS 与 HTTP 传输** + **基础 server 运维**(bearer 鉴权 + per-session 隔离)的设计依据,使三种 ACP 传输(stdio / ws / http)对等。它在一次独立对抗复审推翻了原"每 session 一子进程 + ACP 代理"方案后重写——见 [§13 复审记录](#13-review-record--复审记录)。

## 0. Hard prerequisite — long-lived-query B–E / 硬前置

Server mode is **built on** the long-lived per-session `query()` rewrite, not parallel to it. [`long-lived-query-plan.md`](long-lived-query-plan.md) is explicit that it is "the v2 server-mode foundation". Phase A (the rich `MessageIndex`) is on `main`; ~~**Phases B–E are not yet done**~~ **— B–E have since SHIPPED (2026-07-07) as the server prerequisite**. Server mode depends on what B–E deliver:

Server 模式是**建在** long-lived per-session `query()` 重写**之上**,不是平行关系。它提供 server 必需的生命周期基础,Phase A 已在 `main`,~~**B–E 未做**~~ **——B–E 已于 2026-07-07 作为 server 前置交付**:

- `dispose()` → teardown-all on `connection.closed` — **the load-bearing fix**: today [`src/index.ts:35`](../src/index.ts) does `connection.closed → process.exit(0)`, which in a multi-connection server would kill the whole server (and every other session) when any one client disconnects. 多连接 server 里一个客户端断开不能 `process.exit`,必须 per-connection `dispose()`。
- Husk-guard (`queryClosed`) on every entry, process-death classification (`processDied`) → `failAllTurns` + evict, orphan-reaping. server 的崩溃/孤儿清理依赖这些。
- Live `Query` handle (interrupt) for per-session cancel without tearing the process.

**Decision (user):** do long-lived-query B–E **first**, then server. This document designs the server assuming B–E have landed; it names the exact dependency surface in [§8](#8-lifecycle--errors--backpressure--生命周期--错误--背压) so the two stay aligned.

**决策(用户):先做 long-lived-query B–E,再做 server。** 本文在假设 B–E 已落地的前提下设计 server,并在 §8 点明依赖面以保持对齐。

## 1. Goals / non-goals — scope at a glance / 目标速览

**In scope / 目标范围:** three transports (stdio / ws / http) at parity · bearer-token auth · per-session isolation (`cwd` + `CLAUDE_CONFIG_DIR` + intercom namespace) · the modular front-end refactor that makes the three transports peers.

**Explicitly out (this feature) / 明确非目标:** multi-tenant policy/budget/audit scope · resource quotas / cost caps · telemetry/audit sinks · DLP/redaction · the Form B `CLAUDE_CODE_EXECUTABLE` stream-json shim · hand-rolled JSON-RPC / changing ACP wire semantics · same-session concurrent writes from multiple clients · clustering / horizontal scale / load-balancing.

Full four-way classification (phased / deferred / non-goal / evolution seam) is in [§10](#10-scope-boundaries--范围边界四分类).

完整的四分类(分阶段 / 暂不做 / 非目标 / 演进缝)见 §10。

## 2. Architecture — in-process on the SDK's AcpServer / 架构

The core decision: **the server runs the existing engine in-process**, behind the ACP SDK's own server transport. No per-session adapter subprocess, no ACP-over-stdio proxy hop.

核心决策:**server 在进程内跑现有引擎**,前面套 ACP SDK 自带的 server 传输。没有 per-session adapter 子进程,没有 ACP-over-stdio 代理跳。

```mermaid
flowchart TB
    subgraph clients["ACP clients / 客户端"]
        C1["neutral client<br/>(Zed)"]
        C2["enhanced client<br/>(_meta.claudeCode)"]
    end

    subgraph server["server process (Bun) · CLAUDE_ACP_MODE=server"]
        direction TB
        L["listen.ts — Bun.serve<br/>loopback default · TLS-off · route fetch vs WS-upgrade"]
        AU["auth.ts — bearer + Origin/Host<br/><b>before the SDK</b>"]
        WSA["ws-adapter.ts<br/>Bun ServerWebSocket → WebSocketLike (demux)"]
        ACP["SDK AcpServer<br/>HTTP/SSE + WS wire · ConnectionRegistry · route by sessionId"]
        subgraph perconn["per connection — createLegacyAgent(conn)"]
            EF["engine.ts factory<br/>createAgent → createSessionManager(conn)"]
        end
    end

    subgraph engine["engine (in-process, one runtime) — UNCHANGED mapping"]
        SM["sessions: Map&lt;sessionId, Session&gt;<br/>reducer · turn · driver(+env)"]
    end

    subgraph procs["claude binaries — Agent SDK spawns one per session"]
        B1["claude · session A<br/>cwd_A + CLAUDE_CONFIG_DIR_A"]
        B2["claude · session B<br/>cwd_B + CLAUDE_CONFIG_DIR_B"]
    end

    C1 & C2 -->|"WS / HTTP / SSE"| L
    L -->|"HTTP fetch"| AU
    L -.->|"WS upgrade"| WSA
    WSA --> AU
    AU -->|"authorized"| ACP
    ACP -->|"per connection"| EF
    EF --> SM
    SM -->|"query({options.env})"| B1
    SM --> B2

    style AU fill:#ffe9e9,stroke:#c0392b
    style engine fill:#eef7ee,stroke:#27ae60
    style L fill:#e9f0ff,stroke:#2c6fbf
    style WSA fill:#e9f0ff,stroke:#2c6fbf
```

图注:红=安全闸(进 SDK 前鉴权)、蓝=runtime 锁定区(`listen`/`ws-adapter`,换 runtime 只动这两块)、绿=引擎核心映射逐字不变。每 session 的 `claude` 子进程由 Agent SDK 自己 spawn,隔离边界即在此层(独立 `cwd` + `CLAUDE_CONFIG_DIR`)。

Why this shape:

- **The SDK already ships the server.** `AcpServer.handleRequest(req: Request): Promise<Response>` is Fetch-standard (no `node:*` deps) → it drops straight into `Bun.serve({ fetch })`. `prepareWebSocketUpgrade()` + a ~30-line Bun-`ServerWebSocket`→`WebSocketLike` shim handles WS. `ConnectionRegistry` does per-`sessionId` routing and SSE. We do **not** hand-roll listen/codec/routing. SDK 已提供 server,我们不重造 wire/路由。
- **`createAgent` is per-connection.** The SDK invokes the agent factory once per accepted connection, so each connection gets its own engine instance (`createAgent` → `createSessionManager(conn)`) — the existing engine, verbatim. 每连接一个 engine 实例,引擎逐字复用。
- **Process isolation already exists where it matters.** The Agent SDK spawns one `claude` binary **per session** with its own `cwd`/env; isolation is `CLAUDE_CONFIG_DIR` + `cwd`, not an extra Bun process. 进程隔离边界本就在 claude binary 那一层。

## 3. Module structure / 模块结构

The refactor introduces a **front-end layer** (chooses transport) above the unchanged engine. Right-sized — no speculative abstractions (see [§13](#13-review-record--复审记录) for what was cut).

重构引入**前端层**(选传输),在不变的引擎之上。按需大小,不预设投机抽象。

```
src/
  index.ts            CLI shell: read CLAUDE_ACP_MODE (default "agent"), dispatch (thin, non-testable)
  config.ts           config layer env<file<flag: mode/host/port/auth/isolation (pure, tested)
  engine.ts           engine factory (the createAgent → createSessionManager assembly, today split across agent.ts/serve.ts; reused by BOTH frontends)

  frontend/           ── front-end layer: decouples transport from engine; the two are peers ──
    stdio.ts          agent mode: process stdio → ndJsonStream → engine   (= today's index.ts testable logic)
    server.ts         server mode: Bun.serve + SDK AcpServer + bearer + per-connection engine factory

  server/             ── server shell; contains NO engine logic ──
    listen.ts         Bun.serve: bind (loopback default), route HTTP→handleRequest, WS→upgrade; the ONLY Bun-runtime-bound file
    ws-adapter.ts     Bun ServerWebSocket → SDK WebSocketLike shim: Bun has no per-socket addEventListener (its
                      websocket handlers are server-level callbacks), so the shim keeps a per-socket listener table
                      and demuxes the server-level message/close/error callback to the right socket. SDK only uses
                      send/close + message/close/error. (Small, but the demux is the real work — not literally trivial.)
    auth.ts           per-connection bearer check + Origin/Host allowlist (pure, tested)

  serve.ts            (kept) wire an Agent onto a Stream — already transport-agnostic; gains dispose() in long-lived-query B–E
  agent.ts turn.ts session.ts reducer/ driver/ helper/ version.ts   ── engine: core mapping UNCHANGED; driver seam gains an `env` field (§5) ──
```

Three boundaries, each independently testable: **frontend (pick transport) → server (listen + auth + wire SDK) → engine (in-process)**. Runtime-specific code is confined to `listen.ts` + `ws-adapter.ts` (the "swap runtime" seam).

Dependency direction (arrows point "depends on"); nothing in the engine knows about a transport:

依赖方向(箭头=依赖);引擎对传输一无所知:

```mermaid
flowchart LR
    idx["index.ts<br/>CLI dispatch"]
    cfg["config.ts"]

    subgraph fe["frontend/ — pick transport"]
        feS["stdio.ts"]
        feSrv["server.ts"]
    end

    subgraph srv["server/ — shell, no engine logic"]
        lis["listen.ts ⚙Bun"]
        wsa["ws-adapter.ts ⚙Bun"]
        au["auth.ts"]
    end

    sdk["SDK AcpServer<br/>(experimental/server)"]
    eng["engine.ts<br/>factory"]

    subgraph core["engine core — UNCHANGED mapping"]
        ag["agent.ts"]
        ss["session.ts"]
        tn["turn.ts"]
        rd["reducer/"]
        dv["driver/<br/>(+ env field)"]
    end

    idx --> cfg
    idx --> feS
    idx --> feSrv
    feS --> eng
    feSrv --> lis
    feSrv --> au
    feSrv --> sdk
    feSrv --> eng
    lis --> wsa
    lis --> au
    sdk --> eng
    eng --> ag
    ag --> ss
    ss --> tn
    ss --> dv
    tn --> rd

    style lis fill:#e9f0ff,stroke:#2c6fbf
    style wsa fill:#e9f0ff,stroke:#2c6fbf
    style au fill:#ffe9e9,stroke:#c0392b
    style core fill:#eef7ee,stroke:#27ae60
```

⚙ = Bun-runtime-bound (the only two files to touch for a runtime swap). The engine core (green) has zero inbound arrows from transports — it is reused verbatim by both frontends. ⚙=锁定 Bun 的文件(换 runtime 只动这两个);绿色引擎核心无来自传输层的入边,两个前端逐字复用。

**Scope of "engine unchanged":** the **core mapping** (reducer / turn / reduce) is verbatim — golden/neutral-compat/gap-8 tests stay green. The **one qualified change** is the driver seam: `RunTurnParams` + `local-sdk.ts` gain an `env` field to carry per-session `CLAUDE_CONFIG_DIR`/namespace ([§5](#5-isolation-model--隔离模型)). So "engine unchanged" means the mapping, not literally every file under the engine.

三层边界各自可测:**frontend → server → engine**。"引擎不变"指**核心映射**(reducer/turn/reduce)逐字不动;**唯一限定的改动**是 driver 接口加 `env` 字段以承载 per-session 隔离(§5)。runtime 相关代码只锁在 `listen.ts` + `ws-adapter.ts`。

**Not built (and why) / 不建及原因:** a parallel `Backend` interface (the existing `Driver` seam already abstracts execution); a `middleware.ts` decorator (governance must intercept the **reverse** flow — `session/update` + `request_permission` exit through the turn driver, not through any backend-outer decorator — so it belongs in turn/connection, not here; building an empty seam in the wrong place is worse than none). 不造平行 Backend(已有 Driver);不建 middleware 装饰器(治理要拦反向流,位置在 turn/connection 层,放错地方的空缝比没有更糟)。

## 4. Data flow — one prompt, no proxy hop / 数据流

In-process, the bidirectional ACP traffic stays in one runtime:

- **Request:** client `prompt` →(WS/HTTP)→ `AcpServer` → routed by `sessionId` → in-process `sessionManager.prompt()` → engine → Agent SDK → claude.
- **Notifications (`session/update`):** engine → `conn.sessionUpdate(...)` →(WS/SSE)→ client. Same `TurnConnection` the stdio path uses today.
- **Reverse (`session/request_permission`):** engine → `conn.requestPermission(...)` →(WS/HTTP)→ client → decision returns. A blocking `await` in one runtime — **no extra process boundary** on this latency-critical, human-in-the-loop path.

进程内,双向 ACP 流量留在同一 runtime;权限往返是单 runtime 内的阻塞 `await`,无额外进程边界。

```mermaid
sequenceDiagram
    actor Cl as ACP client
    participant Bun as Bun.serve + auth.ts
    participant ACP as SDK AcpServer
    participant Eng as engine<br/>(sessionManager)
    participant SDK as Agent SDK
    participant Cc as claude binary

    Cl->>Bun: session/prompt {sessionId, prompt}
    Bun->>Bun: bearer + Origin/Host check
    alt unauthorized
        Bun-->>Cl: 401 / close (before SDK)
    else authorized
        Bun->>ACP: forward request
        ACP->>Eng: route by sessionId → prompt()
        Eng->>SDK: query({ resume, options.env: {CLAUDE_CONFIG_DIR, namespace} })
        SDK->>Cc: spawn / resume (cwd + CONFIG_DIR isolated)

        loop streaming turn
            Cc-->>SDK: stream-json
            SDK-->>Eng: SdkMessage
            Eng->>Eng: reduce() → frames
            Eng-->>ACP: session/update (frame)
            ACP-->>Cl: WS / SSE notification
        end

        opt tool needs permission (reverse flow)
            Eng-->>ACP: session/request_permission
            ACP-->>Cl: request_permission
            Cl-->>ACP: outcome (allow / deny / cancel)
            ACP-->>Eng: outcome (resolves the awaited promise)
        end

        opt client cancels mid-turn
            Cl->>ACP: session/cancel {sessionId}
            ACP->>Eng: cancel()
            Eng->>SDK: query.interrupt()
        end

        Cc-->>SDK: result
        SDK-->>Eng: settle (stopReason, usage)
        Eng-->>ACP: PromptResponse
        ACP-->>Cl: response
    end
```

时序图要点:鉴权在进 SDK 之前(失败即拒,绝不触达引擎);`session/update` 是流式上行、`request_permission` 是反向下行(单 runtime 内阻塞 `await`、无进程跳);`session/cancel` 经 `query.interrupt()` 中断长命 query(依赖 long-lived-query B–E)。

**Backpressure / 背压:** because it is one runtime, streaming `session/update` fan-out uses the engine's existing `for await` async-iterator suspension — slow-client WS backpressure naturally suspends the producer. The original proxy design coupled WS backpressure to model progress through a fixed-size OS pipe (slow client → proxy stops draining child stdout → child pipe fills → child blocks write → stalls claude); **the in-process design eliminates that hazard.**

单 runtime 下,流式扇出用引擎现有的 `for await` 挂起,慢客户端的 WS 背压自然挂起生产者;原代理方案会把 WS 背压经固定 OS 管道传导到卡死 claude——in-process 设计消除该隐患。

## 5. Isolation model / 隔离模型

Per-session isolation is **day-1, not deferred** — deferring the mechanism would make "per-session isolation" a false claim (review §5).

per-session 隔离**第一天就做,不延后**——延后机制等于隔离声明造假。

- **`cwd`** — already per-session (`Session.cwd`, set at `newSession`). 已 per-session。
- **`CLAUDE_CONFIG_DIR`** — injected via the Agent SDK **`options.env`** (sdk.d.ts:1363 `env?: { [k]: string | undefined }`), i.e. `env: { ...process.env, CLAUDE_CONFIG_DIR: <per-session dir> }`. This isolates `~/.claude` history, auth, and transcripts between sessions. **Load-bearing seam work:** the current `RunTurnParams` ([`driver/types.ts`](../src/driver/types.ts)) has **no `env` field** and `local-sdk.ts` does not pass `env` — so day-1 isolation **requires extending the driver seam** (add an `env` field to `RunTurnParams`; thread it into `query({ options: { env } })`). This is the one place "engine unchanged" is qualified — see [§3](#3-module-structure--模块结构). 注入路径是 `options.env`,但现有 `RunTurnParams`/`local-sdk` 无 `env` 字段,day-1 隔离**必须扩 driver 接口**。
- **intercom namespace** — per-session `CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE`, via the same `options.env` passthrough. 经同一 `options.env` 注入。
- **`_meta.claudeCode.options` passthrough — disable the privilege fields in server mode, day-1.** This passthrough (which would let a client set `env`/`hooks`/`mcpServers`, spec §6's privilege-escalation footgun) is **not implemented today**, so this is not "add a whitelist to an existing surface" but "if/when options passthrough lands it must carry the whitelist". The safe default for server mode is to **disable** `env`/`hooks`/`mcpServers` from `_meta.options` outright, day-1 with the port (review M1/§5). server 模式 day-1 直接禁用 `_meta.options` 的 env/hooks/mcpServers(该 passthrough 尚未实现,非给既有面加白名单)。

**Future / 未来:** container/VM isolation via the Agent SDK `spawnClaudeCodeProcess(options)` hook — isolates just the claude binary, still one process layer. 未来容器级隔离用 SDK 自带 spawn 钩子,仍只一层进程。

## 6. Auth & network safety — same increment as "the port opens" / 鉴权与网络安全

Auth is a security property, not a late phase (review F3): an unauthenticated server that binds a port drives a real `claude` with tool execution (Bash, file writes) — a local-privilege-escalation / browser-reachable surface. These land **together with** the first version that opens a port:

鉴权不是后期阶段:裸监听端口=能跑真 claude 的工具执行=LPE/浏览器可达面。以下与"首个开端口的版本"同增量落地:

- **Bearer token** per connection — validated **at the `Bun.serve` entry, before the request reaches the SDK** (HTTP: read `Authorization` in the `fetch` handler; WS: check before `server.upgrade()`). This matches the figure (auth above `AcpServer`) and depends on **no SDK-internal hook** — the safest seam. 在 `Bun.serve` 入口、进 SDK 之前校验(HTTP 在 `fetch` 读 `Authorization`,WS 在 `upgrade()` 前),不依赖 SDK 内部钩子。
- **Default bind `127.0.0.1`** — non-loopback requires explicit opt-in. 默认环回,非环回须显式开启。
- **`Origin` / `Host` check** — defeats DNS-rebinding / a malicious web page POSTing to `http://localhost:PORT`. 防 DNS-rebinding 与恶意网页打本地端口。
- **TLS — deferred to a reverse proxy**, but **only safe because** of loopback-default: a bearer token over cleartext `ws://` on a routable interface is replayable (review §5). Non-loopback ⇒ document "requires reverse proxy + `wss://`". TLS 靠反代之所以安全,前提是默认环回;明文 `ws://` 过路由接口的 bearer 可被重放。

## 7. Configuration / 配置

Layered env < file < flag (extends spec §9):

- `CLAUDE_ACP_MODE = agent | server` (default `agent`; subprocess/stdio path is `agent`).
- `CLAUDE_ACP_HOST` (default `127.0.0.1`), `CLAUDE_ACP_PORT`.
- `CLAUDE_ACP_AUTH_TOKEN` (bearer; file/multi-token form TBD in plan).
- `CLAUDE_ACP_ALLOWED_ORIGINS` (Origin/Host allowlist).
- Per-session isolation inputs (config-dir template, namespace) — see §5.

## 8. Lifecycle / errors / backpressure / 生命周期·错误·背压

Two distinct buckets — what B–E **delivers** (server consumes) vs what B–E does **not** provide (server **must build**, in the phase that opens multi-connection). Keeping them separate is what makes the prerequisite honest (review M2).

分两桶——B–E **交付**的(server 消费)vs B–E **不提供**、server **必须自建**的(放在打开多连接的那个阶段)。分清才使前置依赖诚实。

**Delivered by long-lived-query B–E (server consumes) / B–E 交付,server 直接消费:**

- **Connection teardown:** `dispose()` per connection (NOT `process.exit`); on `connection.closed`, tear down that connection's sessions only. 每连接 dispose,只拆该连接的 session。
- **Session teardown / husk-guard:** `queryClosed` guard on prompt/cancel/load/resume/fork; `teardownSession`.
- **Process-death classification:** `processDied` → `failAllTurns` + evict (deferreds reject, never hang).

**NOT provided by B–E — server must build (Phase 2, with multi-connection) / B–E 不提供,server 自建(随多连接,Phase 2):**

- **`maxSessions` ceiling + idle eviction** — the WSL host has a documented orphan-accumulation crash vector ([[wsl-windows-commit-exhaustion-crash]]); a multi-session server **must** bound process count. 会话上限 + 空闲驱逐,守住进程数。
- **Per-`sessionId` adopt/resume-spawn lock** — today [`session.ts:122`](../src/session.ts) `adopt()` has no locking and a fresh record starts `busy:false`, so two racing reconnects both spawn (review §4/M3). **This lock must land in the same increment that opens multi-connection (Phase 2), not a later phase** — the moment >1 WS client can connect, the unsafe window is open. 必须与"打开多连接"同增量落地(Phase 2),不能拖到后面;一旦 >1 客户端能连,不安全窗口就开了。
- **Reconnect semantics:** ACP v1 reconnect = new transport connection + `session/load` (state from on-disk transcript via unified id). reconnect 语义自建。

Per-session lifecycle (green = B–E delivers the transition; orange = server must build it):

每 session 生命周期(绿=B–E 提供的转换;橙=server 自建):

```mermaid
stateDiagram-v2
    [*] --> New: newSession
    New --> Active: prompt (lazy query create, D6)
    Active --> Idle: turn settles (result)
    Idle --> Active: next prompt
    Active --> Cancelling: session/cancel → query.interrupt()
    Cancelling --> Idle: settled / 30s backstop
    Active --> Failed: processDied → failAllTurns
    Idle --> Evicted: idle timeout / maxSessions LRU
    Idle --> Resuming: reconnect (session/load)
    Resuming --> Idle: replay from on-disk transcript
    Failed --> [*]: teardownSession
    Evicted --> [*]: dispose
    Active --> [*]: connection.closed → dispose (this conn only)

    note right of Resuming
        per-sessionId lock —
        no double-spawn race
        (server-built, Phase 2)
    end note
    note right of Evicted
        maxSessions + idle eviction
        (server-built, Phase 2)
    end note
```

`New → Active → Idle → Cancelling → Failed → teardown` 等转换由 B–E 的 consumer 提供;`Evicted`(maxSessions/idle)与 `Resuming` 的 per-sessionId 锁是 server 在 Phase 2 自建(§8 第二桶)。`connection.closed → dispose` 只拆该连接的 session,不波及他人(对比今天的 `process.exit`)。

## 9. Implementation notes — SDK API corrections / 实现注意(SDK API 校正)

Verified against the installed `@agentclientprotocol/sdk` v1.0.0 (review confirmed feasibility; these are the corrections to encode):

经核验,以下是要写对的 SDK 接口细节:

- **Agent factory:** use `AcpServerOptions.createLegacyAgent: (conn) => Agent` (returns the bare `Agent`), **not** `createAgent` (which returns an `AgentApp` builder). createLegacyAgent 才接受裸 Agent。
- **Method names (ACP, not LSP/Claude-SDK):** cancel is `session/cancel` (carries `sessionId`), **not** `$/cancel_request`; permission is `session/request_permission` (`requestPermission`), **not** `can_use_tool`. 取消是 `session/cancel`、权限是 `session/request_permission`。
- **`initialize`:** participate locally in capability/version negotiation — do **not** blindly mirror a child's response (no child here anyway, but the server must advertise its own enhanced caps). initialize 本地参与协商。
- **Bun socket:** must be shimmed — a bare `ServerWebSocket` hits the SDK's "does not support event listeners" throw. SDK uses only `send`/`close` + `message`/`close`/`error` events. Bun socket 必须 shim。
- **sessionId:** the agent generates it in the `newSession` response; the SDK routes by it (`ensureSession`). In-process there is no mapping table to maintain. 由 agent 生成,SDK 按之路由,无需映射表。

## 10. Scope boundaries — 范围边界(四分类)

> Per the project discipline: record what is phased, deferred, non-goal, and the evolution seams — nothing silently dropped. 分阶段 / 暂不做 / 非目标 / 演进缝,均入档,不丢弃。

### Phased — will do, in order / 分阶段(会做,按序)

Prereq: **long-lived-query B–E** (separate plan-of-record). Then, server's own phases:

1. **Front-end refactor + stdio parity** — extract `frontend/stdio.ts` + `engine.ts` from `index.ts`; pure refactor, zero behaviour change, stdio smoke stays green.
2. **Server skeleton + WS + auth + isolation + multi-connection safety, single-session e2e** — `Bun.serve` + `AcpServer` + `ws-adapter` + bearer + loopback-default + Origin/Host + per-session `CLAUDE_CONFIG_DIR`/namespace (**extend `RunTurnParams` with an `env` field + thread into `local-sdk.ts`**, §5) + disable `_meta.options` privilege fields + **per-`sessionId` adopt/resume lock + `maxSessions`/idle eviction**, **all together**. Rationale: auth, isolation, and the adopt-lock are not later phases — the increment that opens a port to >1 client opens every one of these windows at once (review F3/M3/§5). One real WS client → one prompt e2e.
3. **HTTP/SSE parity** — `handleRequest` over `Bun.serve` fetch; SSE server→client; HTTP smoke at parity with WS.
4. **Reconnect + lifecycle hardening** — full reconnect semantics (resume after eviction), process-death reaping under load, three-transport parity behaviour suite.

Docs + three-transport parity tests run through every phase.

### Deferred — in the long-term goal, not this feature / 暂不做(目标内,本次不做)

multi-tenant policy/budget/audit scope · resource quotas / cost caps · telemetry/audit sinks (OTEL/HTTP) · DLP/redaction · `spawnClaudeCodeProcess` container/VM isolation · multi-token / token-file auth · file-checkpointing-backed `rewindFiles` (Phase-4, also out of long-lived-query scope).

### Non-goals — explicitly not in this feature / 非目标(明确不在内)

Form B `CLAUDE_CODE_EXECUTABLE` stream-json shim (independent v2 direction) · hand-rolled JSON-RPC / altering ACP wire semantics · same-session concurrent writes from multiple clients (server **must reject** a second prompt on a busy session with a typed error — declaring it a non-goal does not remove the need to enforce it; it is a tested behaviour) · clustering / horizontal scale / load-balancing.

### Evolution seams — kept open for the future / 演进缝(为未来留口)

- **Subprocess strong-isolation as a future front-end variant.** The proxy-subprocess approach (overturned for this feature, review §13) is the right tool **only** for hostile-tenant isolation (untrusted code that must not share a heap). If that need ever arises, it slots in as another `frontend/` variant over the same engine — **not** as a new `Backend`. Documented here so it is "deferred with a reason", not lost. 子进程强隔离=未来若需敌对租户隔离时的 frontend 变体,作为带理由的暂存保留。
- **Runtime swap** (Bun → Node/Deno): confined to `listen.ts` + `ws-adapter.ts`; `AcpServer` is Fetch-standard. 换 runtime 只动这两文件。
- **Governance/telemetry/audit:** intercepts the reverse flow — belongs in the **turn/connection** layer (where `session/update` + `request_permission` pass), not an outer backend decorator (review §3④). When built, that is the seam. 治理挂 turn/connection 层,不是 backend 外层。
- **Session store / clustering:** resume is currently filesystem-local (`getSessionMessages` reads cwd-local `~/.claude`); distributing needs shared session storage (the `SessionStore` seam names it; not designed here). 集群需共享会话存储,接口已命名、未设计。

## 11. Evolution matrix / 演进矩阵

| Future change | Smoothness | Why |
|---|---|---|
| Add hostile-tenant strong isolation | moderate | new `frontend/` variant (subprocess + ACP proxy) over the same engine; it is a *transport/front-end* concern, not a `Backend` swap |
| Swap runtime (Bun→Node/Deno) | smooth | runtime code only in `listen.ts`+`ws-adapter.ts`; `AcpServer` is Fetch-standard |
| Add governance/telemetry/audit | moderate | intercept at turn/connection (reverse flow); **not** the outer decorator the original design wrongly proposed |
| Cluster / horizontal scale | engineering | resume is filesystem-local → needs shared session storage; interface (`SessionStore`) stable, implementation is real work |

## 12. Testing strategy / 测试策略

- **Three-transport parity:** the existing stdio smoke + new ws smoke + http smoke run the **same behaviour assertions** (neutral-compat style) — behaviour/wire, not byte-pinned templates (`intercom-test-discipline`).
- **Independent oracle:** wire correctness uses the SDK's own client transports (`createWebSocketStream` / `createHttpStream`) as an **independent oracle** — not a self-consistent self-test (`self-consistent-needs-independent-oracle`).
- **Unit:** `auth` (bearer + Origin/Host), `ws-adapter` (Bun-WS mock → message/close/error), `config` (env<file<flag).
- **Integration:** real `Bun.serve` on a random port + real SDK client + in-process engine + programmable fake SDK → one prompt + one `request_permission` round-trip + one `session/cancel`, e2e.
- **Isolation:** assert two concurrent sessions get distinct `CLAUDE_CONFIG_DIR` (no transcript/auth bleed); run probes under an isolated test namespace + temp config dir (`redis-test-namespace-isolation`).
- **Security:** assert default bind is loopback; assert a missing/bad bearer is rejected; assert a disallowed `Origin` is rejected; assert `_meta.options` privilege fields (`env`/`hooks`/`mcpServers`) are **disabled/stripped** in server mode (§5/M1).

**Three-transport parity matrix / 三传输对等矩阵** — what each assertion covers, so "parity" is testable, not a slogan:

| Assertion | stdio | ws | http/sse |
|---|---|---|---|
| Same `session/update` frame **sequence** for a fixed prompt (identical reducer output) | ✓ | ✓ | ✓ |
| `request_permission` round-trip completes + decision honoured | ✓ | ✓ | ✓ |
| `session/cancel` interrupts the turn | ✓ | ✓ | ✓ |
| `_meta.claudeCode` enrichment present + neutral-client-ignorable | ✓ | ✓ | ✓ |
| Bearer required / Origin checked / loopback default | n/a (stdio has no port) | ✓ | ✓ |
| Reconnect = new connection + `session/load` replay | n/a | ✓ | ✓ |

Shared assertions (top group) are the **parity core** — same engine, same wire-level output across transports. Transport-specific assertions (bottom group) are tested per transport. 共享断言=对等核心(同引擎同 wire 输出);传输特有断言各自测。

## 13. Review record / 复审记录

This design replaced an earlier one after two independent adversarial subagents + fact-verification. Recorded so the reasoning is not lost.

本设计在两个独立对抗 subagent + 事实核验后替换了早期方案,记录于此以免理由丢失。

**Overturned approach:** "one Bun subprocess per session + ACP-over-stdio proxy (`ProxyAgent` + pool + child)". **被推翻方案:** 每 session 一 Bun 子进程 + ACP-over-stdio 代理。

**Why overturned / 推翻理由:**

- The Agent SDK **already** spawns one `claude` binary per session with its own `cwd`/`CLAUDE_CONFIG_DIR` — the process isolation boundary already exists; an extra Bun process per session adds a second process layer + second codec for **no isolation gain** at the stated trust level (no multi-tenant). 进程隔离边界本就存在,额外 Bun 进程对该信任级别零隔离增益。
- It re-implemented the SDK's shipped server (`AcpServer` / `ConnectionRegistry` / per-connection factory / SSE / WS). 重造了 SDK 已有的 server。
- The proxy's stdio pipe coupled upstream WS backpressure to model progress — a real stall hazard the in-process design removes. 代理的 stdio 管道把 WS 背压传导到卡死模型。
- The original "middleware decorator outside the backend" could not see the reverse permission/update flow it most needs to govern. 原 middleware 位置看不到要治理的反向流。

**Kept from the review / 复审采纳:** in-process on `AcpServer`; per-session `CLAUDE_CONFIG_DIR` day-1; auth/loopback/Origin with the port; long-lived-query B–E as the named prerequisite; `Driver` seam not duplicated; no premature `Backend`/`middleware` abstraction; SDK API corrections (§9).

**Verified facts / 已核验事实:** `AcpServer.handleRequest` is Fetch-standard, no `node:*` (drops into `Bun.serve`) · `ClientSideConnection`/`Client` supports the full reverse flow incl. `requestPermission` · Agent SDK `spawnClaudeCodeProcess`/`pathToClaudeCodeExecutable`/`CLAUDE_CONFIG_DIR` exist · `long-lived-query-plan.md` self-identifies as the v2 server foundation, B–E not yet on `main`.

**Bun HTTP/SSE integration facts (found building Phase 3, fixed in [`server/sse-prime.ts`](../src/server/sse-prime.ts)) / Bun SSE 集成事实:** `handleRequest` is Fetch-standard but two Bun behaviours make it unusable over `Bun.serve` unless wrapped — (1) **header-flush deadlock:** Bun withholds a streaming Response's headers until its first body byte, but the streamable-HTTP client `await`s the SSE GET headers BEFORE POSTing a session message and the SDK's SSE body is silent until that POST → a ~15s stall broken only by the SDK's 15s keep-alive; `primeSseHeaders` prepends one keep-alive comment (`:\n\n`, byte-identical to the SDK's, ignored by the parser) to flush headers at once. (2) **idle-reap:** Bun's default `idleTimeout` (10s, effective reap ~12s) is shorter than the SDK's 15s SSE keep-alive → a quiet-but-live stream is reaped before a keep-alive resets the timer; ship `idleTimeout: 255` (> keep-alive). Both empirically reproduced + documented in `server/sse-prime.ts`; the parity matrix's http leg guards primeSse, an invariant test guards the timeout. WS is unaffected (Bun's auto protocol pings keep it alive). 见 `server/sse-prime.ts`。
