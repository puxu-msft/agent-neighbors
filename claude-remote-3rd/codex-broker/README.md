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

## MCP-server face — 17-tool high/low surface / MCP-server 面

The fourth face (`src/mcp/`, [ADR-034](../docs/decisions/2026-07-04-codex-mcp-face.md)) lets a Claude session proactively launch private, task-scoped, steerable Codex threads. Its final surface has **17 tools**: 11 full-parameter low-level primitives (`ll_open`, `ll_send`, `ll_answer`, `ll_interrupt`, `ll_poll`, `ll_recv_mode`, `ll_status`, `ll_await`, `ll_stop`, `ll_list`, `ll_resume`) plus 6 high-level intent compositions (`spawn`, `send`, `poll`, `recv`, `stop`, `resume`). `ll_open` only opens a pull-mode handle; `ll_recv_mode` is the sole runtime owner of pull/push, shared categories, and push-body policy. High-level `spawn`/`resume` enter push, `poll` enters pull, and `recv` enters push. The low-level `ll_await` waits for an accepted state change and never returns the conclusion; there is no high-level bare await.

第四张面（`src/mcp/`，[ADR-034](../docs/decisions/2026-07-04-codex-mcp-face.md)）让 Claude 会话主动发起私有、task-scoped、可 steer 的 Codex thread。最终工具面共 **17 个工具**：11 个全参数低层原语（`ll_open`、`ll_send`、`ll_answer`、`ll_interrupt`、`ll_poll`、`ll_recv_mode`、`ll_status`、`ll_await`、`ll_stop`、`ll_list`、`ll_resume`）+ 6 个高层意图组合（`spawn`、`send`、`poll`、`recv`、`stop`、`resume`）。`ll_open` 只开 pull-mode handle；`ll_recv_mode` 独占 pull/push、共享 categories 与 push-body policy 的运行时写入口。高层 `spawn`/`resume` 进入 push，`poll` 进入 pull，`recv` 进入 push。低层 `ll_await` 只等 accepted 状态变化、不返回结论；高层没有裸 await。

The MCP face direct-drives one `CodexSession` per handle and reuses the same `src/codex/` core as the daemon/MA integrations without crossing the bus/relationship axes. One lazily spawned app-server is shared by the session's handles and survives `ll_stop`; MCP disconnect reaps its process group. Durable label→thread registration lets `ll_resume`/`resume` reattach complete Codex conversation context across an app-server restart or a new Claude session. Codex configuration is an out-of-band operator responsibility; the first real turn reports the authoritative endpoint/auth error.

MCP 面每 handle 直驱一个 `CodexSession`，原样复用 daemon/MA 使用的 `src/codex/` core，不经过 bus/relationship 轴。一个 lazy-spawn 的 app-server 由会话内 handles 共享并扛过 `ll_stop`；MCP 断开时整进程组回收。durable label→thread registry 让 `ll_resume`/`resume` 可跨 app-server 重启或跨 Claude 会话恢复完整 Codex conversation context。Codex 配置属于 operator 的 out-of-band 职责，首个真实 turn 返回 endpoint/auth 的权威错误。

Output is split into three stable semantic streams. Sentinel-directed `message` is forced-core and always delivered; non-directed `text` is opt-in work output whose turn tail forms the distilled conclusion; every accepted `TURN_COMPLETED` and synthetic timeout produces a forced-core `completion` frame and writes it to the ring, while a successful interrupt only changes state and produces no completion. Push mode sends every category allowed by the same persistent filter over the reliable `claude/channel` primary path. Gate/message/completion retain dedicated rich frames while error/lifecycle and opt-in reasoning/command/file-change/mcp-tool/plan use the unified event presentation seam; all full pushes record their ring seq for poll de-duplication. Channel push reaches only the top-level inline driver. A subagent must remain in pull and obtain completion from `ll_poll` (optionally `ll_await` then poll), never use `spawn`/`recv` or select push until subagent push routing exists. Both paths render attributed, entity-escaped `<codex>` blocks (`message`/`text`/`gate`/`completion`/`status`) so Codex-authored text cannot forge control boundaries. Receive mode/categories/cursor are shared by all roles using one handle; switching that handle to pull stops its push, an accepted and documented same-session coordination limitation.

输出分为三条稳定语义流：带 sentinel、定向给 Claude 的 `message` 属于强制核心、恒送；非定向 `text` 是 opt-in 工作输出，其 turn 尾部形成蒸馏结论；每个 accepted `TURN_COMPLETED` 或 synthetic timeout 都生成强制核心 `completion` 并写入 ring，成功 interrupt 只产生状态变化、不生成 completion。push mode 经可靠 `claude/channel` 主通道发送同一持久 filter 允许的所有类别：gate/message/completion 保留专用富帧，error/lifecycle 与 opt-in 的 reasoning/command/file-change/mcp-tool/plan 走统一 event presentation seam；所有完整 push 都记录对应 ring seq 供 poll 去重。channel push 只落会话顶层内联 driver。子代理必须保持 pull，以 `ll_poll` 取 completion，也可先 `ll_await` 等状态再 poll；在 subagent push 路由实现前，绝不用 `spawn`/`recv` 或主动切 push。两路统一呈现为带归属且 entity-escaped 的 `<codex>` 结构化块（`message`/`text`/`gate`/`completion`/`status`），Codex 正文不能伪造控制边界。一个 handle 的 receive mode/categories/cursor 被所有使用角色共享；切 pull 会停掉该 handle 的 push，这是知情接受并写进工具警告的同会话协作限制。

`collected` now means a specific completion was fully pushed or polled. An `after-completion` handle waits for collection or the `IDLE_STALE_MS` grace before reap. The former reap-persist text snapshot was removed; complete thread resume is the recovery authority. The obsolete global `PUSH_NUDGES` default was also removed because low-level open/resume always initialize in pull and high-level tools explicitly set receive mode; keeping it would expose a knob with no reader. Resume now uses a synchronous session-before-RPC seam: the connection pre-registers the session, the manager attaches an invisible provisional handle, and only then may `thread/resume` replay; success publishes that same handle, while failure unsubscribes it, closes the session, compare-deletes the registration, and releases reservations. A resume timeout removes its abandoned transport pending resolver and permanently poisons that thread id on the current connection, so uncancellable late server replay cannot be routed into a same-connection retry; retry requires reconnect/re-open. Manager connection initialization is single-flight across concurrent open/resume, and teardown/reset generation-checks both initialization and provisional resume publication so a stale continuation cannot recreate a closed handle. MCP `GATE_TIMEOUT_MS` remains a 30-minute orphan/unmanaged-gate backstop; normally attached gates pin immediately and are not controlled by that timeout. `STALE_HANDLE_MS` remains meaningful for non-pinned, non-background unattended turns; pinned gates are exempt. `PUSH_BODY`/`PUSH_BODY_MAX` remain meaningful defaults for pushed-frame carriage and truncation.

`collected` 现在表示具体 completion 已被完整 push 或 poll 收取。`after-completion` handle 在收取后或 `IDLE_STALE_MS` grace 到期后才回收。旧 reap-persist text snapshot 已删除，完整 thread resume 是恢复权威。无效全局 `PUSH_NUDGES` 默认也已删除：低层 open/resume 固定从 pull 开始，高层工具显式设 receive mode，继续暴露它只会留下没有读者的假旋钮。Resume 现采用同步 session-before-RPC 接缝：connection 先预注册 session，manager 再订阅不可见 provisional handle，之后才允许 `thread/resume` replay；成功发布同一 handle，失败则 unsubscribe、关闭 session、compare-delete registration 并释放 reservation。Resume timeout 会移除已放弃的 transport pending resolver，并永久 poison 当前 connection 上的该 thread id；app-server 侧无法保证取消的 late replay 因而不能路由进同 connection retry，重试必须显式 reconnect/re-open。Manager 对并发 open/resume 使用单一 connection initialization promise；teardown/reset 以 generation 同时约束初始化与 provisional resume publish，旧 continuation 不能重建已关闭 handle。MCP `GATE_TIMEOUT_MS` 保留为默认 30 分钟的 orphan/unmanaged gate backstop；正常 attached gate 会立即 pin，不受该 timeout 控制。`STALE_HANDLE_MS` 仍约束非 pinned、非 background 的无人照看 turn；pinned gate 按契约豁免。`PUSH_BODY`/`PUSH_BODY_MAX` 仍作为 pushed-frame 正文与截断默认值生效。

This same face ships as [`plugins/codex-subagent/`](../../plugins/codex-subagent/). codex-broker is the source of truth; run `bun plugins/codex-subagent/scripts/sync-core.mjs` after changing `src/{codex,mcp}`. The plugin drift guard verifies 11 vendored files byte-for-byte and its boot smoke asserts the exact 17-tool list. Current usage/architecture lives in the plugin [README](../../plugins/codex-subagent/README.md) and [ARCHITECTURE](../../plugins/codex-subagent/docs/ARCHITECTURE.md).

同一张面以 [`plugins/codex-subagent/`](../../plugins/codex-subagent/) 上架。codex-broker 是行为源；修改 `src/{codex,mcp}` 后运行 `bun plugins/codex-subagent/scripts/sync-core.mjs`。plugin drift guard 逐字节验证 11 个 vendored 文件，boot smoke 断言精确 17-tool 名单。当前用法与架构见插件 [README](../../plugins/codex-subagent/README.md) / [ARCHITECTURE](../../plugins/codex-subagent/docs/ARCHITECTURE.md)。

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
│   │   │                       guard (fail-loud, no hang); ll_stop=closeThread (child survives)
│   │   ├── tools.mjs          17 tools: 11 ll_* primitives + 6 high-level intent compositions
│   │   ├── presentation.mjs   attributed escaped <codex> event/status blocks
│   │   ├── server.mjs         stdio MCP entry Claude Code spawns per session (zod schemas + registration)
│   │   └── _exit-on-disconnect.mjs  vendored reaper, made ASYNC so teardown reaps the app-server child
│   ├── broker.mjs          daemon: connection ⨝ bus ⨝ relationship; --mode subagent|peer;
│   │                        boot-resume; poll/beat loops + pidfile reap
│   └── bin.mjs             CLI: auth + namespace fail-fast; --mode/--max-threads; graceful shutdown
├── .mcp.json              MCP registration snippet (the `codex` stdio server; merge into project .mcp.json)
├── scenarios/             standalone runners (steer/bus/subagent/pool/store/resume/peer/mcp-* + billed e2e)
└── test-selfcheck.mjs     tiered no-billing guard (29 tiers)
# ADR -> repo-root docs/decisions/2026-07-04-codex-broker-transport.md … codex-mcp-face.md (ADR-027…034)
# shared infra via ../shared/{log,lifecycle,redis/conn}.mjs
```

## Run & verify / 运行与验证

**Prerequisites:** Codex must be configured/usable (`codex login` or a working `model_provider`), and — for the intercom bus — the broker must run in the **same repo namespace** as the Claude peers (set `INTERCOM_PROJECT_DIR`/cwd to the repo, or `CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE`). `bin.mjs` does **not** check codex config (a misconfigured codex surfaces its own error on the first turn); it warns on namespace.

**前置：** Codex 须已配置可用（`codex login` 或配好 `model_provider`），且——对 intercom 总线——broker 须与 Claude 同伴跑在**同一 repo 命名空间**（把 `INTERCOM_PROJECT_DIR`/cwd 设为该 repo，或设 `CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE`）。`bin.mjs` **不检查** codex 配置（配置不对会在第一个 turn 自然报错）、仅对命名空间告警。

The tiered self-check needs no real binary and **no billing**. The E2E spawns a real Codex turn (~$0.3 on your own model channel) and is therefore opt-in.

分层自检无需真二进制、**零计费**。E2E 会跑一次真 Codex 回合（~$0.3、走你自管模型渠道），故需显式开启。

```bash
bun test-selfcheck.mjs                                   # $0 — 29 tiers (core + MCP 17-tool surface, receive policy, completion, presentation)
bun scenarios/subagent-contract.mjs                      # $0 — subagent bidirectional loop (fakes)
bun scenarios/peer-contract.mjs                          # $0 — multi-parent isolation + cap
bun scenarios/mcp-handle-contract.mjs                    # $0 — MCP handle: buffer/cursor + structured gates
bun scenarios/mcp-tools-contract.mjs                     # $0 — MCP manager: lazy spawn, isolation, task-scoped teardown, death
CODEX_BROKER_E2E_BILL=1 bun scenarios/e2e-subagent.mjs   # ~$0.3 — real turn + turn/steer (subagent face)
CODEX_BROKER_E2E_BILL=1 bun scenarios/e2e-mcp-subagent.mjs  # ~$0.3 — real MCP loop; child survives ll_stop + reuse (ADR-034 #6)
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
