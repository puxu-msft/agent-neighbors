# codex-broker — drive Codex as a subagent, with bidirectional SendMessage
# codex-broker —— 以 subagent 方式驱动 Codex，双向 SendMessage

The `codex-broker` member lets a Claude session **drive Codex like a subagent**: the parent (a Claude peer) and the Codex "subagent" exchange **SendMessages mid-flight** — the parent injects instructions into a running Codex turn, and Codex's output, questions, and approval gates flow back as messages the parent answers. Unlike the other members of this stack (which impersonate Claude Code's own cloud surfaces), `codex-broker` bridges to **Codex's official `app-server` protocol** — it is not reverse-engineered and not Claude. It is deliberately **self-contained**: intercom is one pluggable message-bus adapter, not a hard dependency.

`codex-broker` 成员让一个 Claude 会话**像对待 subagent 那样驱动 Codex**：父方（一个 Claude 同伴）与 Codex「subagent」**运行中互发 SendMessage**——父把指令注入正在跑的 Codex turn，Codex 的输出、提问、审批闸门作为消息回流、由父应答。与本栈其他成员（冒充 Claude Code 自家云面）不同，`codex-broker` 桥接的是 **Codex 官方 `app-server` 协议**——非逆向、非 Claude。它刻意**自成一体**：intercom 是一个可插拔的消息总线 adapter，而非硬依赖。

Analyzed surface: **Codex CLI 0.139.0** `app-server` v2 JSON-RPC. Protocol types are generated via `codex app-server generate-ts --experimental` into [`src/codex/.generated/`](src/codex/.generated/). Transport decision recorded in [ADR-027](../docs/decisions/2026-07-04-codex-broker-transport.md).

所逆面：**Codex CLI 0.139.0** 的 `app-server` v2 JSON-RPC。协议类型经 `codex app-server generate-ts --experimental` 生成到 [`src/codex/.generated/`](src/codex/.generated/)。传输决策记于 [ADR-027](../docs/decisions/2026-07-04-codex-broker-transport.md)。

## Three orthogonal axes / 三条正交轴

The design is three axes composed in `broker.mjs`. Adding an implementation to any axis touches none of the others — this is how the first scenario (subagent) does not pollute future extensibility.

设计是三条轴在 `broker.mjs` 组合。任一轴新增实现都不碰其余轴——这是第一场景（subagent）不污染未来可扩展性的方式。

| Axis / 轴 | Now / 本期 | Later (no core change) / 未来（不改核心） |
|---|---|---|
| **transport driver** `src/codex/` | direct `codex app-server`, pooled (one connection, many threads by threadId) | ACP driver, another runtime, multi-connection pool |
| **bus adapter** `src/bus/` | intercom-Redis | managed-agents events, direct-parent channel |
| **relationship mode** `src/relationship/` | **subagent** (single parent) + **peer** (many parents, one thread each) | group collaboration |

The seam rule: `src/codex/` knows neither intercom nor "subagent"; the relationship layer knows no app-server details; the bus layer knows neither Codex nor relationship semantics.

接缝规则：`src/codex/` 不认识 intercom 也不认识「subagent」；relationship 层不认识 app-server 细节；bus 层不认识 Codex 也不认识关系语义。

## Pooling, peer mode & crash-resume / 池化、peer 模式与崩溃续跑

A `CodexConnection` owns ONE `codex app-server` client and multiplexes many threads, routing each notification / server-request to the owning `CodexSession` by `threadId` (`thread/started` carries `thread.id`, keyed with a fallback). One connection is enough — a connection death takes all threads down, but the daemon now reacts to it (clean-exit or opt-in reconnect; see [Live-death, compaction & naming](#live-death-compaction--naming--活体死亡上下文压缩与命名) below) and boot-resume re-attaches on restart; the interface keeps a multi-connection seam.

**peer mode** (`--mode peer`) opens a thread per distinct parent (bounded by `--max-threads`, default 8; over-cap gets a capacity receipt), so several Claude peers drive Codex concurrently with isolated conversations and non-cross-wiring gates. **subagent mode** (default) keeps one thread bound to a single parent.

**crash-resume**: the thread registry (`peerId -> {threadId, sessionId, path, alias}`) is persisted to embedded SQLite (`CODEX_BROKER_DATA_DIR ?? ~/.codex-broker`). On boot the broker `thread/resume`s each persisted thread on a fresh connection — verified: a new app-server process re-attaches a prior dead process's rollout with context intact. A resume that fails (rollout GC'd) or hangs (timeout-bounded) is dropped honestly, never crash-looping. Resume needs a **stable identity across restarts** — the broker persists its bus sid in a `meta` singleton and re-applies it before registering (else a fresh `codex-<ulid>` each boot would change the registry key and silently disable subagent-mode resume). In **peer mode**, a periodic liveness sweep evicts offline parents (`closeThread` + `deleteThread` + free the slot) so rows/threads/`maxThreads` slots don't accumulate forever.

一个 `CodexConnection` 拥有单个 `codex app-server` 客户端、多路复用多 thread，按 `threadId` 把每条通知 / server-request 路由到拥有它的 `CodexSession`（`thread/started` 带 `thread.id`、用 fallback 键）。单连接够用——连接死则全 thread 一起死（接受的健壮性取舍，由下面的 resume 兜底）；接口保留多连接接缝。

**peer 模式**（`--mode peer`）为每个不同的父开一个 thread（受 `--max-threads` 限、默认 8；超限回执告知）——多个 Claude 同伴并发驱动 Codex、会话隔离、闸门不串线。**subagent 模式**（默认）保持单 thread 绑定单父。

**崩溃续跑**：thread 注册表（`peerId -> {threadId, sessionId, path, alias}`）持久化到嵌入式 SQLite（`CODEX_BROKER_DATA_DIR ?? ~/.codex-broker`）。boot 时 broker 在新连接上 `thread/resume` 每个持久化 thread——已验证：全新 app-server 进程能 re-attach 前一个已死进程的 rollout、上下文完整。resume 失败（rollout 被 GC）或挂起（超时兜底）诚实丢弃、绝不 crash-loop。resume 需要**跨重启的稳定身份**——broker 把 bus sid 存进 `meta` 单例、注册前重新应用（否则每次启动全新 `codex-<ulid>` 会改注册表键、静默禁用 subagent 模式 resume）。**peer 模式**下周期性 liveness sweep 驱逐 offline 父（`closeThread` + `deleteThread` + 释放槽），使 行/thread/`maxThreads` 槽不永久累积。

## Live-death, compaction & naming / 活体死亡、上下文压缩与命名

**live connection death**: when the shared app-server dies MID-RUN (not just on restart), every thread dies with it but nothing else notices — so by default the daemon would keep `beat()`-ing (false liveness to peers) and `poll()`-ing (accepting messages it can't serve). The broker subscribes to the client's `exitPromise`: on death it **stops beat/poll immediately**, then either (default **clean-exit**) closes the connection — keeping the thread rows so a supervisor restart boot-resumes them — and `process.exit(1)`; or (opt-in `--reconnect`) rebuilds the connection + relationships in-process from the durable store (a strict superset of the boot path: sequential resume, drop-on-fail, bounded retry). `bin.mjs` runs no supervisor, so clean-exit stops the service until an operator restarts — hence `--reconnect` is offered.

**context compaction**: long-lived threads injected/steered many turns eventually hit the model context window. The app-server auto-compacts on its own; the broker's job is to **not break on the compact turn** and **observe pressure**. A compact (or review) turn is NON-STEERABLE, so `inject`'s running→`turn/steer` returns a neutral `INJECT_DEFERRED` sentinel (the relationship then does NOT ack, so the bus redelivers once the thread is idle — native at-least-once, no in-memory queue). `thread/tokenUsage/updated` becomes a neutral `TOKEN_USAGE` session event (total + `modelContextWindow`) observed inside the session (not yet forwarded to the parent — a reserved seam); the opt-in `--reconnect`-style `autoCompact`/`compactRatio` broker deps (default OFF) can trigger a manual `thread/compact/start` that self-defers to idle. Compaction completion is read from the `contextCompaction` item (the deprecated `thread/compacted` notification does not fire — billed-probe verified).

**thread naming**: the broker names each app-server thread (`thread/name/set`) with the bound parent's alias so `codex resume` / other clients see who owns the rollout (subagent: after the parent binds on first inbound; peer: at `openThread`). Best-effort — a naming failure never breaks the thread.

**活体连接死亡**：共享 app-server **运行中途死亡**（非仅重启）时，全 thread 随之死、但别处无感——故默认 daemon 会继续 `beat()`（向同伴谎报存活）与 `poll()`（收它服务不了的消息）。broker 订阅 client 的 `exitPromise`：死亡时**立即停 beat/poll**，然后要么（默认 **clean-exit**）关连接——保留 thread 行使 supervisor 重启时 boot-resume——并 `process.exit(1)`；要么（opt-in `--reconnect`）进程内从持久 store 重建连接 + relationship（boot 路径的严格超集：顺序 resume、失败即弃、有限重试）。`bin.mjs` 无 supervisor，故 clean-exit 会停服务直到人工重启——因此提供 `--reconnect`。

**上下文压缩**：长命 thread 被 inject/steer 多轮后终会撞上下文窗口。app-server 自带 auto-compact；broker 的职责是**不在 compact turn 上崩** + **观测压力**。compact（或 review）turn **不可 steer**，故 `inject` 的 running→`turn/steer` 返回中立哨兵 `INJECT_DEFERRED`（relationship 遂**不 ack**、bus 在 thread idle 后重投——原生 at-least-once、无内存队列）。`thread/tokenUsage/updated` 化为 session 内的中立 `TOKEN_USAGE` 事件（total + `modelContextWindow`）、在 session 内观测（尚未转发给父——预留接缝）；opt-in 的 `autoCompact`/`compactRatio` broker dep（默认关）可触发自延后到 idle 的 `thread/compact/start`。压缩完成从 `contextCompaction` item 读取（deprecated 的 `thread/compacted` 通知不触发——billed 探针证实）。

**thread 命名**：broker 用绑定父的别名给每个 app-server thread 命名（`thread/name/set`），使 `codex resume` / 其他客户端看到 rollout 归属（subagent：父在首条 inbound 绑定后；peer：`openThread` 时）。best-effort——命名失败绝不破坏 thread。

## MCP-server face — a Claude session's private, task-scoped codex subagent / MCP-server 面

The **fourth face** (`src/mcp/`, [ADR-034](../docs/decisions/2026-07-04-codex-mcp-face.md)) lets a Claude session **proactively launch** a private, **task-scoped**, mid-flight-steerable codex subagent. Claude Code spawns the stdio MCP server per session (`.mcp.json`); the model calls `codex_start` → `codex_send` (idle: `turn/start`; running: mid-turn `turn/steer`) → `codex_poll` (drain assistant output, token pressure, and requires-action gates) → `codex_answer` (structured) → `codex_interrupt` / `codex_stop`. Each `codex_start` opens a thread born for a task, steered throughout, gone at `codex_stop`/task-completion — it does NOT reside (unlike the peer face's residency-scoped thread). A session may hold several concurrent task-scoped handles, each isolated.

**Direct-drive, not a bus adapter (ADR-034).** Unlike the intercom/peer faces (which drive a `CodexSession` over the `src/bus/` + `src/relationship/` axes), the MCP face **direct-drives** a `CodexSession` per handle — the same shape MA's `codex-driver` uses — reusing the `src/codex/` core unchanged but bypassing the bus/relationship axes. This gives structured gate answering natively (a `USER_INPUT` gate keeps its per-question schema, not flattened to one free-text answer) and drops the relationship's single-parent/alias machinery, which is dead weight for one in-process client. `codex app-server` is spawned lazily on the first `codex_start` and SURVIVES `codex_stop` (`closeThread` is a local detach); only session end / MCP disconnect reaps it (async teardown, so no orphan). App-server death fails the next call loudly (a synchronous `connectionDead` guard, since the transport does not reject post-death calls) and a fresh `codex_start` respawns — or `codex_resume` reattaches a persisted thread by id (durable reattach across an app-server restart / a new session; restores context, not an in-flight turn — an opt-in amendment to ADR-034's ephemeral posture, §5). Configuring codex (login or a working `model_provider`/endpoint) is the operator's out-of-band job — the plugin runs **no** auth precheck; a misconfigured codex surfaces its own error on the first turn, and a missing `codex` binary surfaces as a transport spawn error. A per-session **stale-handle watchdog** bounds an unattended handle — an un-polled open gate or a runaway/wedged unattended turn is auto-reaped with a `[stale]`/`[turn-stalled]` notice; "attended" counts any tool interaction (poll/send/answer/interrupt), and the auto-interrupt is bounded (2s) and retries on failure so a single failure never disarms it. **Three additive delegation faces** (§5): interactive direct-drive (default), the `codex-driver` Claude subagent (context-isolated, distilled), and `codex_spawn`+`codex_await` (a pure-async spawn that returns a handle immediately, its distilled result collected via codex_await or a pushed completion frame, with no subagent; gates are surfaced to you, never auto-declined); the codex worker's identity ("soul") is caller-supplied per `codex_start` (`base_instructions`/`personality`/`permissions`/…), and `codex_list` enumerates handles for observability + abort recovery. **Server-initiated push (ADR-0001):** for a handle driven inline in the main session, the server pushes codex output to the driving context in real time over `notifications/claude/channel` — a reliable primary channel (the user always patches claude's channel capability), not a lossy accelerator. It carries the codex body by default (`PUSH_BODY`), triggered per mid-turn agentMessage, filtered by `push_filter` (`all`/`tagged`-with-`⟦to-claude⟧`-sentinel/`gated-only`); poll/ring-buffer serve the non-push consumers (driver subagent / reconnect) and the subagent routing wall, not a "push might drop" fallback. Verified $0 (Tiers 15–17) + a billed real-codex E2E (child survives `codex_stop`, second `codex_start` reuses the same pid).

**第四张面**（`src/mcp/`，[ADR-034](../docs/decisions/2026-07-04-codex-mcp-face.md)）让 Claude 会话**主动发起**私有、**task-scoped**、运行中可 steer 的 codex subagent。Claude Code 按会话 spawn stdio MCP server（`.mcp.json`）；模型调 `codex_start` → `codex_send`（idle：`turn/start`；running：mid-turn `turn/steer`）→ `codex_poll`（抽干助手输出、token 压力、requires-action gate）→ `codex_answer`（结构化）→ `codex_interrupt` / `codex_stop`。每个 `codex_start` 开一个为任务而生、全程被 steer、`codex_stop`/任务完成即逝的线程——不驻留（异于 peer 面的 residency-scoped 线程）。一个会话可并发持有多个 task-scoped handle、各自隔离。**直驱、非 bus adapter（ADR-034）：** 异于 intercom/peer 面（经 `src/bus/` + `src/relationship/` 轴驱动 `CodexSession`），MCP 面每 handle **直驱** `CodexSession`——同 MA `codex-driver` 形态——原样复用 `src/codex/` core 但绕过 bus/relationship 轴。这天然支持结构化 gate 应答（`USER_INPUT` gate 保住逐问 schema、不压成一条自由文本）、并去掉对单进程内客户端是死重的 relationship 单父/别名机制。`codex app-server` 首次 `codex_start` lazy spawn、扛过 `codex_stop`（`closeThread` 是本地 detach）；仅会话结束 / MCP 断开才回收（异步 teardown、无孤儿）。app-server 死亡使下一次调用大声失败（同步 `connectionDead` 守卫，因 transport 不拒 post-death 调用），新 `codex_start` 重开——或 `codex_resume` 按 thread_id 重挂持久线程（跨 app-server 重启/跨会话续；恢复上下文、非在途 turn——对 ADR-034「无可 resume」姿态的 opt-in 修订，§5）。配置 codex（登录或配好 `model_provider`/endpoint）是使用者在插件外的职责——插件**不做** auth 预检；配置不对会由 codex 在第一个 turn 自然报错,缺 `codex` 二进制则由 transport spawn 时报错暴露。每会话 **stale-handle 看门狗**给无人照看的 handle 兜底——无人 poll 的 open gate、或无人照看且跑长的 runaway/wedged turn 会被自动回收并给 `[stale]`/`[turn-stalled]` 提示；「照看」认任何工具交互（poll/send/answer/interrupt），自动 interrupt 有界（2s）且失败重试、单次失败绝不缴械。**三张 additive 委派面**（§5）：交互直驱（默认）、`codex-driver` Claude 子代理（上下文隔离、蒸馏）、`codex_spawn`+`codex_await`（纯异步 spawn:立即返 handle、结果经 codex_await 或完成帧收取、无需子代理;撞 gate 让权回你、绝不 auto-decline）；worker 身份（灵魂）由 caller 经 `codex_start`（`base_instructions`/`personality`/`permissions`/…）透传，`codex_list` 枚举 handle 供观测 + abort 恢复。**server 主动 push（ADR-0001）：** 主会话内联直驱的 handle,server 经 `notifications/claude/channel` 把 codex 正文**实时**推进驱动上下文——是**可靠主通道**（用户总是给 claude 打 channel 补丁）、非有损加速副本。默认带 codex 正文（`PUSH_BODY`）、每条 mid-turn agentMessage 触发、按 `push_filter`（`all`/带 `⟦to-claude⟧` sentinel 的 `tagged`/`gated-only`）过滤;poll/ring-buffer 服务非 push 消费者（driver 子代理 / 断连重连）与子代理路由墙,不是「怕 push 丢」的兜底。$0 验证（Tier 15–17）+ billed real-codex E2E（子进程扛过 `codex_stop`、第二次 `codex_start` 复用同 pid）。

**Also packaged as a plugin (parallel to intercom).** This same face ships as [`plugins/codex-subagent/`](../../plugins/codex-subagent/) — a marketplace-registered plugin Claude Code spawns per session. codex-broker here stays the **source of truth**; the plugin carries a **committed vendored copy** of `src/{codex,mcp}` (a marketplace install copies only the plugin dir, so cross-repo imports would break self-containment). To change behavior, edit here, then `bun plugins/codex-subagent/scripts/sync-core.mjs` to re-vendor; a drift-guard in the plugin's selfcheck asserts vendored ≡ source. See [ADR-034](../docs/decisions/2026-07-04-codex-mcp-face.md) + the plugin README.

**亦打包为插件（与 intercom 平行）。** 同一张面以 [`plugins/codex-subagent/`](../../plugins/codex-subagent/) 交付——一个 marketplace 注册、Claude Code 按会话 spawn 的插件。此处 codex-broker 仍是**源**；插件带 `src/{codex,mcp}` 的**已提交 vendored 副本**（marketplace 安装只拷贝插件目录，跨仓库 import 会破坏自洽）。改行为在此处改，然后 `bun plugins/codex-subagent/scripts/sync-core.mjs` 再生成；插件 selfcheck 的 drift-guard 断言 vendored ≡ source。**加固（2026-07-06 外部审查）：** 进程组回收（opt-in `detached` + `kill(-pid)`，连孙进程；MCP 面开启、daemon/MA 不变）、SIGKILL-窗口的 pidfile + SessionStart 孤儿清扫、可配容量旋钮（`MAX_HANDLES`/`GATE_TIMEOUT_MS`/`MAX_BUFFERED`）+ `near-cap` 提示——详见 [ADR-034](../docs/decisions/2026-07-04-codex-mcp-face.md) 加固节 + 插件 README；推迟项见 [插件 ROADMAP](../../plugins/codex-subagent/docs/ROADMAP.md)。

## Layout / 结构

```
codex-broker/
├── src/
│   ├── codex/            CORE — Codex app-server driver (ignorant of intercom/subagent)
│   │   ├── transport.mjs   JSONL app-server client (vendored + 3 changes: experimentalApi,
│   │   │                     server-request answering, turn/steer; direct-spawn only)
│   │   ├── connection.mjs   pool: one client, many CodexSessions routed by threadId;
│   │   │                     open/resume/close thread; server-request reply fan-out
│   │   ├── protocol.mjs     pure method/param/response builders; turn/steer needs expectedTurnId;
│   │   │                     threadResumeParams; safe-default server-request responses
│   │   ├── events.mjs       agent-neutral event model; server-request gates -> neutral
│   │   │                     requires-action events (no app-server method names leak upward)
│   │   ├── session.mjs      bidirectional state machine: idle inject -> turn/start,
│   │   │                     running inject -> turn/steer; held-gate map + timeout + reject-all
│   │   └── .generated/      exact protocol types from `codex app-server generate-ts` (regenerable)
│   ├── state/
│   │   ├── store.mjs        SQLite thread registry (peerId -> {threadId,sessionId,path,alias})
│   │   └── reconcile.mjs    boot-resume: thread/resume each persisted row, drop-on-fail
│   ├── bus/
│   │   ├── port.mjs         MessageBusPort contract + InMemoryBus (register/beat/send/poll+ack)
│   │   └── intercom.mjs     intercom-Redis adapter: synthetic codex-<ulid> sid, beat, per-message claim
│   ├── relationship/
│   │   ├── _gate.mjs        shared gate-correlation logic (per-instance maps, no cross-wire)
│   │   ├── subagent.mjs     single-parent binding; output + gate round-trips to the bound parent
│   │   └── peer.mjs         many parents, one thread each (maxThreads cap); per-peer gate isolation
│   ├── mcp/                 4th FACE — a Claude session's private, task-scoped, steerable codex subagent
│   │   ├── handle.mjs         per-handle DIRECT-DRIVE of a CodexSession (MA codex-driver shape, ADR-034):
│   │   │                       ring buffer + cursor + drop-notice; stable gate ids; structured answers
│   │   ├── manager.mjs        one lazy CodexConnection/session + task-scoped handles; connectionDead
│   │   │                       guard (fail-loud, no hang); codex_stop=closeThread (child survives)
│   │   ├── tools.mjs          the 9 codex_* tool defs (transport-free; format manager output as MCP text)
│   │   ├── server.mjs         stdio MCP entry Claude Code spawns per session (zod schemas + registration)
│   │   └── _exit-on-disconnect.mjs  vendored reaper, made ASYNC so teardown reaps the app-server child
│   ├── broker.mjs          daemon: connection ⨝ bus ⨝ relationship; --mode subagent|peer;
│   │                        boot-resume; poll/beat loops + pidfile reap
│   └── bin.mjs             CLI: auth + namespace fail-fast; --mode/--max-threads; graceful shutdown
├── .mcp.json              MCP registration snippet (the `codex` stdio server; merge into project .mcp.json)
├── scenarios/             standalone runners (steer/bus/subagent/pool/store/resume/peer/mcp-* + billed e2e)
└── test-selfcheck.mjs     tiered no-billing guard (17 tiers)
# ADR -> repo-root docs/decisions/2026-07-04-codex-broker-transport.md … codex-mcp-face.md (ADR-027…034)
# shared infra via ../shared/{log,lifecycle,redis/conn}.mjs
```

## Run & verify / 运行与验证

**Prerequisites:** Codex must be configured/usable (`codex login` or a working `model_provider`), and — for the intercom bus — the broker must run in the **same repo namespace** as the Claude peers (set `INTERCOM_PROJECT_DIR`/cwd to the repo, or `CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE`). `bin.mjs` does **not** check codex config (a misconfigured codex surfaces its own error on the first turn); it warns on namespace.

**前置：** Codex 须已配置可用（`codex login` 或配好 `model_provider`），且——对 intercom 总线——broker 须与 Claude 同伴跑在**同一 repo 命名空间**（把 `INTERCOM_PROJECT_DIR`/cwd 设为该 repo，或设 `CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE`）。`bin.mjs` **不检查** codex 配置（配置不对会在第一个 turn 自然报错）、仅对命名空间告警。

The tiered self-check needs no real binary and **no billing**. The E2E spawns a real Codex turn (~$0.3 on your own model channel) and is therefore opt-in.

分层自检无需真二进制、**零计费**。E2E 会跑一次真 Codex 回合（~$0.3、走你自管模型渠道），故需显式开启。

```bash
bun test-selfcheck.mjs                                   # $0 — 17 tiers (protocol/session/bus/relationship/pool/store/resume/peer/broker/close/naming/compaction/death + MCP handle/manager/server)
bun scenarios/subagent-contract.mjs                      # $0 — subagent bidirectional loop (fakes)
bun scenarios/peer-contract.mjs                          # $0 — multi-parent isolation + cap
bun scenarios/mcp-handle-contract.mjs                    # $0 — MCP handle: buffer/cursor + structured gates
bun scenarios/mcp-tools-contract.mjs                     # $0 — MCP manager: lazy spawn, isolation, task-scoped teardown, death
CODEX_BROKER_E2E_BILL=1 bun scenarios/e2e-subagent.mjs   # ~$0.3 — real turn + turn/steer (subagent face)
CODEX_BROKER_E2E_BILL=1 bun scenarios/e2e-mcp-subagent.mjs  # ~$0.3 — real MCP loop; child survives codex_stop + reuse (ADR-034 #6)
CODEX_BROKER_E2E_BILL=1 bun scenarios/e2e-multi.mjs      # ~$1   — real multi-thread + cross-process resume
bun src/bin.mjs --alias codex --cwd /path/to/repo [--mode peer] [--max-threads 8]
bun src/mcp/server.mjs                                   # the 4th face: stdio MCP server (Claude Code spawns it per session; see .mcp.json)
```

The billed E2Es were verified end to end. `e2e-subagent`: parent SendMessage → `turn/start`, mid-turn `turn/steer` while running, assistant `"READY"` back over an **in-memory** loopback. `e2e-multi`: two threads on one connection each recalled their own secret with no cross-wire, and a **fresh connection resumed a dropped thread with context intact** (cross-process resume). The **intercom** adapter's wire (send-ref threading + per-message claim) is verified by the Redis-gated `scenarios/intercom-roundtrip.mjs`.

billed E2E 均端到端验证。`e2e-subagent`：父 SendMessage → `turn/start`、运行中 mid-turn `turn/steer`、助手 `"READY"` 经**内存** loopback 回流。`e2e-multi`：一连接两 thread 各自召回自己的 secret、不串线，**全新连接 resume 掉线 thread、上下文完整**（跨进程 resume）。**intercom** adapter 的 wire（send-ref threading + 逐条 claim）由 Redis-gated 的 `scenarios/intercom-roundtrip.mjs` 验证。

## Not done (seams kept) / 未做（留接缝）

- ACP driver — disqualified by the source-verified info-loss probe (ADR-027); the `CodexDriver` seam is kept.
- Multi-connection pool — the interface reserves it; one connection suffices for now.
- Human co-drive (remote-control `--remote` shared session) — future bus/relationship addition.
- MCP face — marketplace-plugin packaging (with the intercom-style ensure-deps bootstrap) shipped, and server-initiated push into the conversation is now shipped too (reliable primary channel with the codex body, inline direct-drive; ADR-034 amendment + ADR-0001). What remains deferred is a **hook-bridged** push fallback that would reach a truly *idle* session (the server-emit no-ops there) — that needs a server↔hook bridge (ADR-034 §4/§7).

- ACP driver——被 source 实测的信息丢失探针淘汰（ADR-027）；`CodexDriver` 接缝保留。
- 多连接池化——接口已预留，单连接目前够用。
- 人类共驾（remote-control `--remote` 共享会话）——未来 bus/relationship 新增。
- MCP 面——marketplace-plugin 打包（含 intercom 式 ensure-deps bootstrap）已交付,server 主动 push 进对话也已交付（可靠主通道、带 codex 正文、内联直驱;ADR-034 amendment + ADR-0001）。仍推迟的是**经 hook 桥接**、能触及真正 *idle* 会话的 push 兜底（server 自发在那里 no-op）——需 server↔hook 桥（ADR-034 §4/§7）。

## Also usable as a managed-agents-api backend / 亦可作 managed-agents-api 后端

Beyond the intercom-driven subagent/peer relationships above, `codex-broker`'s Codex core (`src/codex/`) is reused by **`managed-agents-api/codex-driver/`** as a third MA execution backend (cloud, bridge, **codex**) — an MA `/v1/sessions` client runs a session on Codex via the shared `CodexConnection` pool. That integration lives in `managed-agents-api/` (importing this module's `src/codex/`), not here; it does not touch this module's bus/relationship axes. See [ADR-029](../docs/decisions/2026-07-04-codex-broker-ma-backend.md).

除上面 intercom 驱动的 subagent/peer 关系外，`codex-broker` 的 Codex 核心（`src/codex/`）被 **`managed-agents-api/codex-driver/`** 复用为 MA 的第三个执行后端（cloud、bridge、**codex**）——MA `/v1/sessions` 客户端经共享 `CodexConnection` 池在 Codex 上跑一个 session。该集成住在 `managed-agents-api/`（import 本模块的 `src/codex/`）、不在此处，也不碰本模块的 bus/relationship 轴。见 [ADR-029](../docs/decisions/2026-07-04-codex-broker-ma-backend.md)。
