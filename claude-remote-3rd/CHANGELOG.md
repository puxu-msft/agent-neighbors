# Changelog / 变更日志

All notable changes to **claude-remote-3rd** are recorded here. Format follows [Keep a Changelog](https://keepachangelog.com/); versions follow [SemVer](https://semver.org/). Each entry is written English-first with a Chinese mirror, per the project's documentation convention.

**claude-remote-3rd** 的重要变更记录于此。格式遵循 [Keep a Changelog](https://keepachangelog.com/),版本遵循 [SemVer](https://semver.org/)。按本项目文档约定,每条目英文在先、附中文镜像。

## [Unreleased] — 2026-07-04

New **external** member `codex-broker/`: drive Codex as a subagent with bidirectional SendMessage. Orthogonal to the reverse-engineered Claude-surface trio — it bridges to Codex's official `app-server`, not a Claude surface.

新增**外部**成员 `codex-broker/`：以 subagent 方式双向 SendMessage 驱动 Codex。与逆向 Claude-面三件套正交——它桥接 Codex 官方 `app-server`、非 Claude 面。

### Added — codex-broker / 新增 —— codex-broker

**Enhancement — 17-tool high-level intent + pull/push MCP surface** ([spec](docs/spec/2026-07-12-codex-highlevel-face-pullpush.md) / [plan](docs/plans/2026-07-12-codex-highlevel-face-plan.md)). The MCP face now exposes 11 full-parameter `ll_*` primitives plus 6 high-level `spawn/send/poll/recv/stop/resume` intents. `ll_open`/`ll_resume` initialize in pull; `ll_recv_mode` persistently owns pull/push, shared categories, and push-body policy; the high-level tools compose those primitives, while `ll_await` now waits only for the next accepted state change. Codex output is split into forced directed `message`, opt-in non-directed `text`, and exactly one ring-backed `completion` for every accepted `TURN_COMPLETED` or synthetic timeout; a successful interrupt produces state only. Push and poll share category filtering and escaped `<codex>` presentation. Push reaches the top-level inline driver only, so subagents must stay in pull and collect via `ll_poll`. Broker 29-tier + plugin 17-tool/drift guards and billed real-Codex acceptance cover message/text/completion, runtime pull↔push, rich-category push, presentation escaping, state-only await, send intent exclusivity, interrupt semantics, and durable resume.

**增强 —— 17-tool 高层意图 + pull/push MCP 面**（[规格](docs/spec/2026-07-12-codex-highlevel-face-pullpush.md) / [计划](docs/plans/2026-07-12-codex-highlevel-face-plan.md)）。MCP 面现为 11 个全参数 `ll_*` 低层原语 + 6 个高层 `spawn/send/poll/recv/stop/resume` 意图。`ll_open`/`ll_resume` 从 pull 初始化，`ll_recv_mode` 持久拥有 pull/push、共享 categories 与 push-body policy；高层工具组合低层原语，`ll_await` 反转为只等下一次 accepted 状态变化。Codex 输出分成强制定向 `message`、可选非定向 `text`，以及每个 accepted `TURN_COMPLETED` 或 synthetic timeout 恰一个、写入 ring 的 `completion`；成功 interrupt 只产状态。push/poll 共用 category 过滤与转义后的 `<codex>` 呈现。push 只落顶层内联 driver，子代理必须保持 pull 并以 `ll_poll` 收取。broker 29 Tier、plugin 17-tool/drift 门禁与 billed 真 Codex 验收覆盖 message/text/completion、运行时 pull↔push、富类别 push、呈现转义、状态型 await、send 意图互斥、interrupt 语义及 durable resume。

Decision record: [`docs/decisions/2026-07-04-codex-broker-transport.md`](docs/decisions/2026-07-04-codex-broker-transport.md) (ADR-027). ACP (`codex-acp`) disqualified by a source-verified probe: it drops 15 notification classes, degrades 7, and has no `turn/steer` (mid-turn injection unrepresentable). Transport is a pluggable `CodexDriver` seam; ACP kept as a future driver.
- **Three orthogonal axes.** transport driver (`src/codex/`) · pluggable message bus (`src/bus/`, intercom-Redis first adapter) · relationship mode (`src/relationship/`, subagent first). Any axis extends without touching the others; the core is ignorant of both intercom and "subagent".
- **Bidirectional subagent loop.** parent SendMessage → `turn/start` (idle) / `turn/steer` (running); Codex output + approval/`requestUserInput` gates flow back as messages (single-parent binding, held-gate timeout + safe defaults). Verified end to end by a billed real-codex E2E.
- **传输 = 直连 `codex app-server` JSON-RPC。** ACP（`codex-acp`）被 source 实测淘汰：丢 15 类通知、降级 7 类、无 `turn/steer`（mid-turn 注入不可表达）。传输是可插拔 `CodexDriver` 接缝；ACP 留作未来 driver。
- **三条正交轴。** transport driver（`src/codex/`）· 可插拔消息总线（`src/bus/`、intercom-Redis 首个 adapter）· relationship mode（`src/relationship/`、subagent 首个）。任一轴扩展不碰其余；核心不认识 intercom 也不认识「subagent」。
- **双向 subagent 闭环。** 父 SendMessage → `turn/start`（idle）/ `turn/steer`（running）；Codex 输出 + approval/`requestUserInput` 闸门作为消息回流（单父绑定、held-gate 超时 + 安全默认）。经 billed real-codex E2E 端到端验证。

**Enhancement — pooling, crash-resume & peer mode** (ADR-028, [`docs/decisions/2026-07-04-codex-broker-pooling.md`](docs/decisions/2026-07-04-codex-broker-pooling.md)):
- **Multi-session pool over one connection.** `CodexConnection` multiplexes many threads on a single app-server client, routing by threadId (`thread/started` keyed by `thread.id` fallback). Single-connection tradeoff (death → all threads) mitigated by resume; multi-connection seam reserved.
- **Crash-resume.** SQLite thread registry (`peerId -> {threadId, sessionId, path, alias}`) + boot `thread/resume` per row. Cross-process resume verified at runtime (fresh app-server re-attaches a dead process's rollout, context intact — billed `e2e-multi`); threadId-only, path/cwd not sent by default; resume pre-registers before replay; timeout-bounded, drop-on-fail.
- **peer relationship mode** (`--mode peer --max-threads N`). Many parents, one thread each, per-peer gate isolation (concurrent gates don't cross-wire); over-cap gets a capacity receipt. Shared gate LOGIC (`_gate.mjs`), per-instance gate STATE.
- **增强 —— 池化、崩溃续跑与 peer 模式**（ADR-028）：单连接多 thread 池（按 threadId 路由）；SQLite thread 注册表 + boot `thread/resume`（跨进程 resume 真机坐实、仅 threadId、超时兜底丢弃）；`peer` 模式（多父各一 thread、闸门隔离、超 maxThreads 回执）。9 层 $0 selfcheck + billed `e2e-multi` 验证。

**Enhancement — codex as a third managed-agents-api backend** (ADR-029, [`docs/decisions/2026-07-04-codex-broker-ma-backend.md`](docs/decisions/2026-07-04-codex-broker-ma-backend.md)):
- **codex execution backend.** `managed-agents-api/codex-driver/` makes codex-broker's Codex core a third MA backend (cloud, bridge, **codex**) — the cloud-driver analog wrapping the shared `CodexConnection` pool. `POST /environments{config:{type:"codex"}}` → sessions run on Codex; `MA_CODEX=1` spawns one shared app-server, off by default. Gate correlation mints its own `sevt_` id; gateTimeout widened to 30min (human confirmation wins codex's self-decline race); connection-death observed (`exitPromise`→terminateLive). 13 $0 tests + a billed real-codex E2E through MA HTTP ("READY" end to end).
- **Lifecycle hardening.** `codex-broker` `transport.close()` gained a SIGKILL escalation (SIGTERM → bounded grace → SIGKILL guarded by `exitCode===null`, not `killed`; bounded waits) so a wedged app-server neither orphans on shutdown nor hangs close(). Tier-11 close-lifecycle guard.
- **增强 —— codex 作 MA 第三后端**（ADR-029）：`managed-agents-api/codex-driver/` 使 codex-broker 的 Codex 核心成为 MA 第三后端（cloud、bridge、**codex**）；`type:"codex"` 环境的 session 在 Codex 上跑（`MA_CODEX=1`、默认关）；gate 关联自 mint id、gateTimeout 调 30min、连接死亡观测；13 个 $0 测试 + billed real-codex E2E。生命周期加固：`transport.close()` 加 SIGKILL 兜底（守卫 `exitCode===null`、有界等待），wedged app-server 不成孤儿/不 hang。

**Enhancement — long-lived robustness: naming, compaction & live-death** (ADR-030/031/032). Three gaps the OpenAI `codex` reference plugin surfaced against codex-broker's own long-lived subagent/peer use — informed by a billed wire probe (`scenarios/probe-nonsteerable.mjs`, $0-skip) and an adversarial design review:
- **thread naming** (ADR-030, [`docs/decisions/2026-07-04-codex-broker-thread-naming.md`](docs/decisions/2026-07-04-codex-broker-thread-naming.md)). The broker now names each app-server thread (`thread/name/set`) with the bound parent's alias, so `codex resume` / other clients see who owns the rollout (subagent: after the lazy parent bind; peer: at `openThread`). Best-effort — a naming failure never breaks the thread. Tier-12.
- **context compaction — observe + guard** (ADR-031, [`docs/decisions/2026-07-04-codex-broker-context-compaction.md`](docs/decisions/2026-07-04-codex-broker-context-compaction.md)). Long-lived threads eventually hit the context window; the app-server auto-compacts, but a compact turn is NON-STEERABLE. `inject`'s running→`turn/steer` now returns a neutral `INJECT_DEFERRED` sentinel (the relationship does NOT ack → the bus redelivers once idle — native at-least-once, no in-memory queue a crash could lose). `thread/tokenUsage/updated` surfaces as `EVENT.TOKEN_USAGE`; a `contextCompaction` item as `EVENT.COMPACTED` (the deprecated `thread/compacted` notification does not fire — probe-verified). Opt-in `autoCompact`/`compactRatio`, default OFF. Tier-13.
- **live connection-death handling** (ADR-032, [`docs/decisions/2026-07-04-codex-broker-connection-death.md`](docs/decisions/2026-07-04-codex-broker-connection-death.md)). The standalone daemon now reacts to a mid-run app-server death (previously it kept beating false liveness + polling unserviceable messages): stop beat/poll immediately, then **clean-exit** (default: close + `onFatal`/`exit(1)`, supervisor boot-resumes) or **reconnect** (opt-in: in-process rebuild from the durable store, a strict superset of the boot path). Mirrors the MA C2 handler (ADR-029) for the daemon. No `transport.mjs` edit. Tier-14. $0 selfcheck 11→14 tiers.
- **增强 —— 长命鲁棒性：命名、压缩与活体死亡**（ADR-030/031/032）。参考 OpenAI `codex` 插件对读、经 billed wire 探针 + 对抗设计复审，补 codex-broker 对自身长命 subagent/peer 用例的三处缺口：thread 命名（`thread/name/set` 回写父别名、best-effort，Tier-12）；上下文压缩 observe+guard（compact turn 不可 steer → `inject` 返回 `INJECT_DEFERRED` 哨兵、经 bus 重投、原生 at-least-once；`EVENT.TOKEN_USAGE`/`EVENT.COMPACTED`；opt-in 阈值默认关，Tier-13）；活体连接死亡（daemon 订阅 `exitPromise`、死亡时停 beat/poll、默认 clean-exit / opt-in reconnect，镜像 MA C2、不碰 transport.mjs，Tier-14）。$0 selfcheck 11→14 层。

**Enhancement — MA codex shared-connection auto-restart** (ADR-033, [`docs/decisions/2026-07-04-ma-codex-connection-auto-restart.md`](docs/decisions/2026-07-04-ma-codex-connection-auto-restart.md); supersedes ADR-029's v1 terminate-only posture). The MA codex backend's shared single `CodexConnection` now AUTO-RESTARTS on a mid-run app-server death instead of going permanently dark until an MA process restart. `buildServer` holds a mutable `codexConn` + an injected `codexConnect` respawn factory (`main.ts` reuses its initial-spawn factory); `onCodexDeath` sweep-terminates live codex sessions, closes the dead conn, respawns + swaps + re-arms the death watch. Bounded retry (CODEX_MAX_RESPAWNS=5 + linear backoff, mirrors the standalone daemon's ADR-032). Race-safe across three windows: `codexConn` nulled synchronously before any await + a dispatch post-`openThread` re-check (open-during-death zombie), `codexRespawnEpoch` (respawn-in-flight supersession), `codexShutdown`-first (shutdown vs respawn). Post-death dispatch → 503 `overloaded_error`; a never-configured codex env stays 400. Terminate-only remains the default without a factory (backward compatible). +5 `codex-dispatch` tests; MA 124 pass / 0 fail; two adversarial review rounds AGREED-RESOLVED.

**增强 —— MA codex 共享连接自动重启**（ADR-033，取代 ADR-029 的 v1 terminate-only 姿态）。MA codex 后端的共享单 `CodexConnection` 现在在运行中途 app-server 死亡时 AUTO-RESTART，而非永久变暗到 MA 进程重启。`buildServer` 持可变 `codexConn` + 注入的 `codexConnect` respawn 工厂（`main.ts` 复用其初始 spawn 工厂）；`onCodexDeath` sweep-终止 live codex session、关死 conn、respawn + swap + re-arm 死亡观测。有界重试（CODEX_MAX_RESPAWNS=5 + 线性 backoff、镜像独立 daemon 的 ADR-032）。三窗口竞态安全：`codexConn` 先于任何 await 同步置 null + dispatch `openThread` 后重查（open-during-death 僵尸）、`codexRespawnEpoch`（respawn-in-flight 取代）、`codexShutdown`-first（shutdown vs respawn）。post-death dispatch → 503 `overloaded_error`；never-configured codex env 仍 400。无工厂时 terminate-only 仍默认（向后兼容）。+5 个 `codex-dispatch` 测试；MA 124 pass / 0 fail；两轮对抗复审 AGREED-RESOLVED。

**Enhancement — codex-broker's MCP-server face (the 4th face)** (ADR-034, [`docs/decisions/2026-07-04-codex-mcp-face.md`](docs/decisions/2026-07-04-codex-mcp-face.md); implements spec `2026-07-04-codex-mcp-subagent-face.md`, flipped Draft→Accepted). A Claude session can now **proactively launch** a private, **task-scoped**, mid-flight-steerable codex subagent: Claude Code spawns a stdio MCP server per session (`src/mcp/server.mjs`, registered via `.mcp.json`), and the model calls `codex_start/send/poll/answer/interrupt/stop`. Each `codex_start` opens a thread born for a task, steered throughout (`codex_send` → `turn/start` idle / mid-turn `turn/steer` running), gone at `codex_stop`/task-completion — NOT resident, unlike the peer face.
- **Direct-drive, not a bus adapter (recorded divergence).** Each handle (`src/mcp/handle.mjs`) DIRECT-DRIVES a `CodexSession` — the MA `codex-driver` shape — rather than the spec's "thin `direct-parent` bus adapter + `SubagentRelationship`" (spec §3.2/#7); this gives structured gate answering natively (a `USER_INPUT` gate keeps its per-question schema instead of collapsing to one free-text answer) and reuses the `src/codex/` core + both relationship state machines UNCHANGED. Spec-owner signed off (spec Draft→Accepted); the kick-off's OPEN DECISION #1 co-authorized it.
- **Per-handle buffer + structured gates.** `codex_poll` drains a bounded per-handle ring (monotonic cursor + drop-oldest `dropped` notice); requires-action gates mint a stable handle-scoped id (`g<n>`; the raw JSON-RPC id never reaches the model) and re-surface on every poll so eviction can't strand a gate; `codex_answer` resolves them structurally. `gateTimeoutMs` widened to 30min (mirrors ADR-029).
- **Task-scoped teardown + no orphan.** `McpCodexManager` (`src/mcp/manager.mjs`) lazily spawns ONE app-server child on first `codex_start`; `codex_stop` = best-effort `interrupt` + `closeThread` (a LOCAL detach — the child SURVIVES); a later `codex_start` reuses the same child; only MCP disconnect reaps it, via a vendored **async** `exitOnDisconnect` that awaits `connection.close()` before exit (a sync copy would orphan the child).
- **Death = fail-loud-next-call + respawn.** On app-server death a synchronous `connectionDead` flag (off `client.exitPromise`) makes every RPC-issuing tool fail loudly at the boundary BEFORE any client call (the transport does not reject post-death requests — that would hang); a fresh `codex_start` respawns (a task-scoped thread has nothing to resume — mirrors neither ADR-032 reconnect nor ADR-033 auto-restart).
- **Deps + auth.** `@modelcontextprotocol/sdk` + `zod` declared in `package.json`, resolving from the workspace `node_modules` (repo-local Bun module — no ensure-deps shim, no Redis). Auth prechecked via `codex login status` before spawning; ambient `CODEX_HOME` (not reset per session). Verified: $0 selfcheck 14→17 tiers (Tier 15 handle / 16 manager / 17 server) + a billed real-codex E2E (child survives `codex_stop`, second `codex_start` reuses the same pid — criterion #6). Two adversarial-review rounds AGREED-RESOLVED.

**增强 —— codex-broker 的 MCP-server 面（第四张面）**（ADR-034，[`docs/decisions/2026-07-04-codex-mcp-face.md`](docs/decisions/2026-07-04-codex-mcp-face.md)；实现 spec `2026-07-04-codex-mcp-subagent-face.md`、Draft→Accepted）。Claude 会话现在能**主动发起**私有、**task-scoped**、运行中可 steer 的 codex subagent：Claude Code 按会话 spawn stdio MCP server（`src/mcp/server.mjs`、经 `.mcp.json` 注册），模型调 `codex_start/send/poll/answer/interrupt/stop`。每个 `codex_start` 开一个为任务而生、全程被 steer（`codex_send` → idle `turn/start` / running mid-turn `turn/steer`）、`codex_stop`/任务完成即逝的线程——不驻留，异于 peer 面。**直驱、非 bus adapter（记录在案的偏离）：** 每 handle（`src/mcp/handle.mjs`）**直驱** `CodexSession`（MA `codex-driver` 形态），而非 spec 的「薄 `direct-parent` bus adapter + `SubagentRelationship`」（§3.2/#7）；这天然支持结构化 gate 应答（`USER_INPUT` gate 保逐问 schema、不压成一条自由文本）、并原样复用 `src/codex/` core + 两个 relationship 状态机。spec-owner 签核（spec Draft→Accepted）；kick-off OPEN DECISION #1 同等授权。**per-handle 缓冲 + 结构化 gate：** `codex_poll` 抽干有界环形缓冲（单调游标 + 丢旧 `dropped` 通知）；gate 铸稳定 handle-scoped id（`g<n>`；原始 JSON-RPC id 不到模型）、每次 poll 重浮（驱逐不丢 gate）；`codex_answer` 结构化解析。`gateTimeoutMs` 调 30min（镜像 ADR-029）。**task-scoped 拆除 + 无孤儿：** `McpCodexManager`（`src/mcp/manager.mjs`）首次 `codex_start` lazy spawn 一个 app-server 子进程；`codex_stop` = best-effort `interrupt` + `closeThread`（本地 detach——子进程存活）；后续 `codex_start` 复用同子进程；仅 MCP 断开经**异步** `exitOnDisconnect`（exit 前 await `connection.close()`；同步拷贝会孤儿化子进程）回收。**死亡 = fail-loud-next-call + 重开：** app-server 死亡时同步 `connectionDead` 标志（挂 `client.exitPromise`）使每个发 RPC 的工具在边界、任何 client 调用前大声失败（transport 不拒 post-death 请求——否则挂死）；新 `codex_start` 重开（task-scoped 线程无可 resume——既不镜像 ADR-032 reconnect 也不镜像 ADR-033 auto-restart）。**依赖 + 鉴权：** `@modelcontextprotocol/sdk` + `zod` 声明于 `package.json`、从 workspace `node_modules` 解析（repo-local Bun 模块——无 ensure-deps shim、无 Redis）；spawn 前经 `codex login status` precheck 鉴权；ambient `CODEX_HOME`（不按会话重设）。验证：$0 selfcheck 14→17 层（Tier 15 handle / 16 manager / 17 server）+ billed real-codex E2E（子进程扛过 `codex_stop`、第二次 `codex_start` 复用同 pid——准则 #6）。两轮对抗复审 AGREED-RESOLVED。

**Packaging — codex-subagent as a marketplace plugin** (ADR-034 follow-up). The MCP face also ships as `plugins/codex-subagent/` — a marketplace-registered plugin parallel to `plugins/intercom/`, spawned per session by Claude Code (`.mcp.json` → `codex` stdio server; SessionStart `ensure-deps` installs sdk+zod into `${CLAUDE_PLUGIN_DATA}`, no Redis). codex-broker stays the source of truth; the plugin carries a **committed vendored copy** of the 5 `src/codex/*` core + 4 `src/mcp/*` face files (a marketplace install copies only the plugin dir, so cross-repo imports would break self-containment; the ensure-deps bootstrap only fetches third-party npm deps, not first-party source). `scripts/sync-core.mjs` regenerates the copy from codex-broker; a **drift-guard** in the plugin's `test-selfcheck.mjs` asserts vendored≡source byte-exact (skips when codex-broker absent). Only `server.mjs` is adapted (into the impl — sdk/zod via a `_deps.mjs` shim + bootstrap/impl split, mirroring intercom); the 9 vendored files copy verbatim. Registered in `.claude-plugin/marketplace.json`. Verified: plugin `$0` selfcheck (drift-guard + boot smoke) + real stdio boot (6 tools via the bootstrap) + marketplace dep-bootstrap (`npm ci` into `CLAUDE_PLUGIN_DATA`). Two adversarial-review rounds AGREED-RESOLVED.

**打包 —— codex-subagent 作 marketplace 插件**（ADR-034 后续）。MCP 面亦以 `plugins/codex-subagent/` 交付——与 `plugins/intercom/` 平行、marketplace 注册、Claude Code 按会话 spawn 的插件（`.mcp.json` → `codex` stdio server；SessionStart `ensure-deps` 把 sdk+zod 装进 `${CLAUDE_PLUGIN_DATA}`、无 Redis）。codex-broker 仍是源；插件带 5 个 `src/codex/*` core + 4 个 `src/mcp/*` face 文件的**已提交 vendored 副本**（marketplace 安装只拷贝插件目录，跨仓库 import 会破坏自洽；ensure-deps 只取第三方 npm 依赖、取不了第一方源）。`scripts/sync-core.mjs` 从 codex-broker 再生成；插件 `test-selfcheck.mjs` 的 **drift-guard** 断言 vendored≡source byte-exact（codex-broker 缺席时跳过）。仅 `server.mjs` 适配（进 impl——sdk/zod 经 `_deps.mjs` shim + bootstrap/impl 拆分、镜像 intercom）；9 个 vendored 文件 verbatim。登记于 `.claude-plugin/marketplace.json`。验证：插件 `$0` selfcheck（drift-guard + boot smoke）+ 真 stdio boot（经 bootstrap 出 6 工具）+ marketplace dep-bootstrap（`npm ci` 进 `CLAUDE_PLUGIN_DATA`）。两轮对抗复审 AGREED-RESOLVED。

**Hardening — codex-subagent teardown & robustness (2026-07-06, external review)** (ADR-034 follow-up; source in codex-broker, re-vendored). An external review (vs the official codex plugin) drove four fixes, all landed in codex-broker + drift-guard green + broker 17-tier & MA (187, 0 fail) green:
- **P1 process-group reaping.** `transport.mjs` gained an opt-in `detached` spawn + a `_signal(sig)` group-kill (`process.kill(-pid, sig)`, fallback direct); `close()` now reaps the app-server's *grandchildren* (tool shell/exec). Opt-in — the MCP face (`manager.mjs`) enables it; the broker daemon + MA are unchanged. Verified vs the real app-server cmdline `["codex","app-server"]`.
- **P2 orphan sweep.** The manager writes a `${CLAUDE_PLUGIN_DATA}`-guarded `{hostPid,appServerPid}` pidfile; the plugin's SessionStart `sweep-orphans.mjs` reaps app-servers orphaned by a SIGKILL of the MCP host (host-dead + `/proc`-verified codex → group-kill; a live host is skipped; stale pidfiles cleaned). The pid-reuse guard matches `argv[0]` basename `codex` + an `app-server` arg (not a loose substring).
- **P4 configurable capacity + pre-overflow warning.** `MAX_HANDLES` / `GATE_TIMEOUT_MS` / `MAX_BUFFERED` as plugin `userConfig` (env-read defaults, unchanged); `codex_poll` emits a `near-cap` heads-up when the undelivered backlog crosses 90% of the ring cap (before drop-oldest loses output).
- **P6 reaper backstop + comment-rot.** `_exit-on-disconnect.mjs` also reaps on `SIGTERM/SIGINT/beforeExit` (a graceful `kill` of the MCP host no longer orphans the child); fixed a stale `close()` comment.
- Closeout review GO (no blockers); two hardening follow-ups applied (tightened sweep guard, `close()` SIGTERM `exitCode` guard). Deferred items (a context-isolating `codex-driver` subagent face, unattended-handle safety) tracked in `plugins/codex-subagent/docs/ROADMAP.md`.

**加固 —— codex-subagent 拆除与健壮性（2026-07-06、外部审查）**（ADR-034 后续；源在 codex-broker、再 vendor）。外部审查（对标官方 codex 插件）促成四项修复，全落 codex-broker + drift-guard 绿 + broker 17 层与 MA（187、0 fail）绿：**P1** 进程组回收——`transport.mjs` 加 opt-in `detached` spawn + `_signal(sig)` 组杀（`process.kill(-pid, sig)`、回退直杀），`close()` 连 app-server 孙进程一起回收；opt-in——MCP 面（`manager.mjs`）开启、daemon + MA 不变；对真机 cmdline `["codex","app-server"]` 验证。**P2** 孤儿清扫——manager 写 `${CLAUDE_PLUGIN_DATA}`-guarded `{hostPid,appServerPid}` pidfile，插件 SessionStart `sweep-orphans.mjs` 回收因 MCP host SIGKILL 泄漏的 app-server（host 死 + `/proc` 验明是 codex → 组杀；活 host 跳过；清陈旧）；pid-复用防护按 `argv[0]` basename `codex` + `app-server` 参数匹配（非松散子串）。**P4** 可配容量 + 事前提示——`MAX_HANDLES`/`GATE_TIMEOUT_MS`/`MAX_BUFFERED` 作插件 `userConfig`（env 读默认、值不变）；`codex_poll` 在未投递 backlog 越过环上限 90% 时给 `near-cap` 提示（先于丢弃）。**P6** reaper 兜底 + 注释订正——`_exit-on-disconnect.mjs` 也在 `SIGTERM/SIGINT/beforeExit` 回收（graceful `kill` MCP host 不再孤儿化子进程）；修过时 `close()` 注释。收尾复审 GO（无 blocker）；两条加固后续已应用。推迟项（上下文隔离的 `codex-driver` subagent 面、unattended-handle 安全）记于 `plugins/codex-subagent/docs/ROADMAP.md`。

## [Unreleased] — 2026-07-01

`managed-agents-api` production-readiness pass, executed against the spec [`docs/specs/2026-06-30-managed-agents-api-prod-readiness.md`](docs/specs/2026-06-30-managed-agents-api-prod-readiness.md) (measured against the ADR-017…020 North Star): the durability residue closed, plus service hardening + polish.

### Durability — MA store on SQLite (Role-4-preserving) / durability —— MA store 改 SQLite（保留 Role-4）
Decision record: [`docs/decisions/2026-06-30-ma-sqlite-persistence.md`](docs/decisions/2026-06-30-ma-sqlite-persistence.md) (ADR-023). **Supersedes ADR-020's jsonl+catalog *mechanism* for the MA store only** (rc-bridge's `engine/store.mjs` unchanged — the 2026-06-29 temp-rename entry still stands for it); ADR-013 synchronous-durability bar preserved.
- **Persistence actually wired + on by default.** `managed-agents-api/core/store.ts` reimplemented on embedded SQLite (`bun:sqlite`, WAL) with a write-through cache; `main.ts`/compose now pass a data dir (`MA_DATA_DIR ?? $HOME/.managed-agents`, `MA_EPHEMERAL=1` opts out). Closes the gap where the durable store was never reachable from a real entrypoint (in-memory in production).
- **ULID ids** (collision-free across restart) — replaces the per-process counter that reset to 0 each boot.
- **Boot reconciliation** — orphaned cloud sessions reloaded from disk are closed honestly (409, not a bare 404); bridge sessions left to lease-reclaim.
- **持久化真正接线 + 默认开。** `core/store.ts` 改嵌入式 SQLite（`bun:sqlite`、WAL）+ 写穿缓存;`main.ts`/compose 现传数据目录（`MA_DATA_DIR ?? $HOME/.managed-agents`,`MA_EPHEMERAL=1` 退出）。修掉 durable store 从没接进真入口（生产纯内存）的缺口。
- **ULID id**（跨重启无碰撞）—— 替换每进程归零的计数器。
- **Boot 对账** —— 从盘重载的孤儿 cloud session 诚实闭合（409、非裸 404）;bridge 留给租约回收。

### Service hardening & polish / 服务硬化与打磨
- **Idle-session reclaim.** A cloud session idle beyond `MA_IDLE_MS` (default 30m; `0` disables; any activity resets) is terminated and its session-cap slot freed.
- **Dependency-aware `/readyz`.** Returns 503 unless `claude` is resolvable on PATH + the data dir writable; `/healthz` stays liveness-only.
- **Deterministic SSE closure on archive.** Archiving a live session emits `session.status_terminated` to subscribers so streams close (shared `terminateLive` helper).
- **Deploy artifact.** `managed-agents-api/Dockerfile` (build from repo root) + a README "run as a long-lived service" recipe (env table, Docker/Kubernetes/systemd).
- **Bounded in-RAM events.** MA events paged straight from SQLite — dropped the unbounded per-session in-RAM arrays (a long session no longer grows the process).
- **Translation verified.** The `tool_use` / `tool_result` / `thinking` claude→MA translation rows (long unverified) are verified against a live `claude` CLI stream-json capture; pinned in `test/translate.test.ts`.
- **Deferred by scope:** P1-5 (child-env allowlist) + P2-9 (chunked-body bound) — external-attack hardening, per user's functionality-first steer; P2-8 (input schema) — tightening risks Role-4 SDK compat.
- **idle session 回收** —— cloud session 空闲超 `MA_IDLE_MS`（默认 30m;`0` 关;任何活动重置）即终止并释放会话额度。
- **依赖感知 `/readyz`** —— 除非 `claude` 在 PATH 可解析 + 数据目录可写否则 503;`/healthz` 保持 liveness-only。
- **archive 确定性关闭 SSE** —— archive 活动 session 时向订阅者发 `session.status_terminated`,使流关闭（共享 `terminateLive`）。
- **部署物** —— `Dockerfile`（仓库根构建）+ README「作为长驻服务运行」配方（env 表、Docker/K8s/systemd）。
- **内存事件有界** —— MA 事件直接从 SQLite 分页,去掉每 session 常驻数组。
- **翻译已验证** —— `tool_use`/`tool_result`/`thinking` 映射行经现场 `claude` CLI stream-json 捕获验证,`test/translate.test.ts` 钉死。
- **按范围推迟:** P1-5（child-env 白名单）+ P2-9（chunked body 上限）—— 外部侵害硬化,按用户功能优先;P2-8（输入 schema）—— 收紧有损 Role-4 SDK 兼容。

## [Unreleased] — 2026-06-29

Post-restructure functional work off the ROADMAP — the mid/near-term items that needed code, not re-verification (review-only items deferred).

### Production hardening (Role-4-preserving) / 生产硬化（保留 Role-4）
Decision record: [`docs/decisions/2026-06-29-production-hardening.md`](docs/decisions/2026-06-29-production-hardening.md) (ADR-017…020). Posture: preliminary-mature → **production-hardened**, impersonator semantics intact.
- **Observability** — shared zero-dep structured JSONL logger (`shared/log.mjs`), per-request correlation id via AsyncLocalStorage (`x-request-id` in/out + error envelope, replacing `req_local`), `/healthz`·`/readyz`, counters, silent-failure warns.
- **Perimeter** — bind `127.0.0.1` by default (`CCR_BIND`/`MA_BIND` to widen; closes the `0.0.0.0`-exposed unauthenticated `/__inject`); body-size/event-batch/live-session/SSE-subscriber limits; `shared/lifecycle.mjs` crash guards + graceful shutdown (stops in-proc cloud sessions only — bridge workers self-exit + lease-reclaim). Auth stays no-op by design.
- **Performance** — MA event log → per-session append-only `events/<sid>.jsonl` (O(1) sync durable append), dropping the per-event whole-catalog rewrite; synchronous durability (ADR-013) preserved.
- **可观测** —— 共享零依赖结构化 JSONL logger、AsyncLocalStorage 每请求 correlation id（`x-request-id` 进出 + 错误信封，替 `req_local`）、`/healthz`·`/readyz`、计数器、静默失败 warn。
- **周界** —— 默认绑 `127.0.0.1`（`CCR_BIND`/`MA_BIND` 放开；关掉 `0.0.0.0` 暴露的无鉴权 `/__inject`）；body/event-batch/会话/SSE 上限；`shared/lifecycle.mjs` crash guard + 优雅关停（只停进程内 cloud 会话——bridge worker 自退 + 租约回收）。auth 按设计保持 no-op。
- **性能** —— MA 事件日志改 per-session append-only `events/<sid>.jsonl`（O(1) 同步 durable 追加），去掉每事件整 catalog 重写;同步durability（ADR-013）保持。

### Added / 新增
- **Co-mount beta dispatch.** `POST /v1/sessions` is dispatched on `anthropic-beta` via a registry (`managed-agents-*`→MA, `ccr-byoc-*`/`environments-*`→RC, default RC); fall-through clones the request so MA still sees the body after RC drains it. Both creates reachable on one listener.
- **HTTP remote client.** `managed-agents-api/remote-client/` — pure-HTTP create + events-stream SSE + send (the claude.ai/code side); cloud path unbilled-tested, bridge path opt-in real-worker scenario.
- **Server-driven push decision.** `rc-bridge/api/notifications.mjs` models `decidePush(worker_status, prefs)` + the `/api/claude_code/notification/preferences` endpoint (honest default: never push uninvited); APNs/FCM delivery stays out of scope.

### Changed / 变更
- **Durable stores.** `managed-agents-api/core/store.ts` + `rc-bridge/engine/store.mjs` now write temp-then-rename atomically and set a corrupt file aside on load (was whole-file non-atomic). List `?limit/?page` guard malformed input to capped defaults.

- **Co-mount beta 分派。** `POST /v1/sessions` 按 `anthropic-beta` 经注册表分派(`managed-agents-*`→MA、`ccr-byoc-*`/`environments-*`→RC、缺省 RC);fall-through 克隆请求,使 RC 排干 body 后 MA 仍能读到。一 listener 上两条 create 可达。
- **HTTP 远程客户端。** `managed-agents-api/remote-client/`——纯 HTTP create+events-stream SSE+send(claude.ai/code 侧);cloud 不计费测试、bridge opt-in 真 worker 场景。
- **服务端推送决策。** `rc-bridge/api/notifications.mjs` 建模 `decidePush` + prefs 端点(缺省绝不主动推);投递负载域外。
- **耐久 store。** 两 store 改原子写(temp+rename)+ 损坏搁置;list 分页畸形回落封顶。

## [Unreleased] — 2026-06-27

Restructure + maturation: the three reverse-engineering members were renamed to match the wire surface each impersonates, and the stack was matured from a POC into a **preliminary-mature, durable** third-party remote stack. Full rationale in the decision record [`docs/decisions/2026-06-27-restructure-and-maturation.md`](docs/decisions/2026-06-27-restructure-and-maturation.md); the implementation contract in the spec [`docs/specs/2026-06-27-restructure-and-maturation.md`](docs/specs/2026-06-27-restructure-and-maturation.md).

重构 + 成熟化:三个逆向成员按各自冒充的 wire 面改名,整栈从 POC 成熟为一个**初步成熟、持久**的第三方远端栈。完整理由见决策记录 [`docs/decisions/2026-06-27-restructure-and-maturation.md`](docs/decisions/2026-06-27-restructure-and-maturation.md);实现契约见 spec [`docs/specs/2026-06-27-restructure-and-maturation.md`](docs/specs/2026-06-27-restructure-and-maturation.md)。

### Changed / 变更
- **Three-pillar rename.** Members renamed by impersonated wire surface: `ingress` → `ccr-ingress` (CCR data plane), `control` → `rc-bridge` (RC server / control plane), `sessions` → `managed-agents-api` (public Managed Agents `/v1/sessions` backend).
- **Bun unification + one-server co-mount.** The members run on a single runtime; `rc-bridge/api` and `managed-agents-api` co-mount behind one listener, dispatching the overlapping route (`POST /v1/sessions`) on `anthropic-beta`.
- **三支柱改名。** 成员按冒充的 wire 面改名:`ingress` → `ccr-ingress`(CCR 数据面)、`control` → `rc-bridge`(RC server / 控制面)、`sessions` → `managed-agents-api`(公开 Managed Agents `/v1/sessions` 后端)。
- **Bun 统一 + 一 server co-mount。** 成员跑在单一 runtime 上;`rc-bridge/api` 与 `managed-agents-api` co-mount 到一个 listener 之后,重叠路由(`POST /v1/sessions`)按 `anthropic-beta` 分派。

### Added / 新增
- **Durable persistence** — state survives restart (no longer pure in-memory).
- **Resource collections + pagination** — list endpoints enumerate resources with pagination.
- **Referential integrity** — requests citing an unknown environment / agent are rejected instead of dangling.
- **Lease-reclaiming work-queue** — dead work is reclaimed (`reclaim_older_than_ms`), replacing claim-once `shift()`.
- **Both execution drivers wired** — `POST /v1/sessions` dispatches by environment type (cloud → in-process `cloud-driver`; bridge → `bridge-driver`, delegating to `rc-bridge`).
- **`api-compat` version seam** — canonical internal model `managed-agents-2026-04-01`; version differences absorbed at `managed-agents-api/api-compat/`, dispatching on `anthropic-beta` (the `2025-11` environments-beta wire re-verification now lives at this seam).
- Two billed real-worker E2Es pass against this stack — the in-process joint bridge E2E (real `claude` worker → `ccr-ingress` data plane → real turn, `result success`) and the `managed-agents-api` cloud-driver path — both billing-gated.
- **持久化** —— 状态跨重启存活(不再纯内存)。
- **资源集合 + 分页** —— list 端点带分页枚举资源。
- **引用完整性** —— 引用未知 environment / agent 的请求被拒,而非悬空。
- **租约回收 work-queue** —— 死任务被回收(`reclaim_older_than_ms`),取代 claim-once 的 `shift()`。
- **两条执行 driver 接线** —— `POST /v1/sessions` 按 environment 类型分流(cloud → 进程内 `cloud-driver`;bridge → `bridge-driver`,委派给 `rc-bridge`)。
- **`api-compat` 版本缝** —— 规范内部模型 `managed-agents-2026-04-01`;版本差异在 `managed-agents-api/api-compat/` 按 `anthropic-beta` 吸收(`2025-11` environments-beta wire 的复核现落在此缝)。
- 两个计费的真 worker E2E 在本栈上通过——进程内联合 bridge E2E(真 `claude` worker → `ccr-ingress` 数据面 → 真回合,`result success`)与 `managed-agents-api` cloud-driver 路径——均计费加闸。

## [0.1.0] — 2026-06-26

First consolidated release: three reverse-engineered third-party servers — `ingress` (CCR data plane), `control` (RC bridge control plane), `sessions` (Managed Agents `/v1/sessions` backend) — promoted from loose experiments into one in-repo project, unified by the four-role taxonomy and composed into a real-worker end-to-end demo.

首个整合版:三个逆向出来的第三方 server——`ingress`(CCR 数据面)、`control`(RC bridge 控制面)、`sessions`(Managed Agents `/v1/sessions` 后端)——从零散实验提升为仓库内一个项目,由四角色 taxonomy 统一,并组合成真 worker 端到端演示。

### Added / 新增
- `claude-remote-3rd/` project with a bilingual orientation README (four-role taxonomy, one-engine/three-surfaces, the execution-location spectrum), pointing at the shared `exp/patch-full-claude-binary/extract-bundle.mjs` (the canonical Bun-binary extractor).
- `control/scenarios/e2e-joint.mjs`: the full third-party bridge E2E in **one bun process** — `control`'s control plane + orchestrator spawn a real `claude` worker that connects to an in-process `ingress` data plane and runs a real turn (`assistant: "E2E-OK"`, `result success`). Billing-gated (`RC_E2E_BILL=1`).
- `control` 3-tier `test-selfcheck.mjs` + `scenarios/spawn-contract.mjs` (no-billing contract guards).
- 新增 `claude-remote-3rd/` 项目:双语定位 README(四角色 taxonomy、一引擎三面、执行位置谱系),指向共享的 `exp/patch-full-claude-binary/extract-bundle.mjs`(标准 Bun 二进制提取器)。
- `control/scenarios/e2e-joint.mjs`:**单 bun 进程**内的完整第三方 bridge E2E——`control` 控制面 + orchestrator spawn 真 `claude` worker、连上进程内 `ingress` 数据面、跑真回合(`assistant: "E2E-OK"`、`result success`)。计费加闸(`RC_E2E_BILL=1`)。
- `control` 三层 `test-selfcheck.mjs` + `scenarios/spawn-contract.mjs`(零计费契约守卫)。

### Changed / 变更
- `control`: the single-file `bridge-server.mjs` was split into named-export modules (`src/{log,state,work,http-util,data-plane,control-plane,operator,server,orchestrator}.mjs`) + `bin/` entrypoints, mirroring `ingress`. Behavior is byte-identical (selfcheck tier 3).
- `control` now consumes the spawn contract **directly from `ingress/src/spawn.mjs`** — eliminating the duplicated `spawnArgsFor` (previously two copies kept manually in sync).
- The joint E2E moved from a multi-process shell driver (`e2e-joint.sh` + path-spawn + wire-log grep) to in-process promises.
- `control`:单文件 `bridge-server.mjs` 拆为具名导出模块(`src/{…}.mjs`)+ `bin/` 入口,对齐 `ingress`;行为逐字节不变(selfcheck tier 3)。
- `control` 现**直接从 `ingress/src/spawn.mjs`** 消费 spawn 契约——消除重复的 `spawnArgsFor`(原先两份手动同步)。
- 联合 E2E 从多进程 shell 驱动(`e2e-joint.sh` + path-spawn + grep wire-log)改为进程内 promise。

### Provenance / 出处
- Reverse-engineered from a locally-installed `claude` — `ingress` analyzed against **2.1.181**, `control` against **2.1.191**. Raw binary extraction and runtime secrets (TLS certs, wire logs) stay git-ignored / local-only.
- 逆向自本地安装的 `claude`——`ingress` 逆 **2.1.181**、`control` 逆 **2.1.191**。原始二进制提取与运行时机密(TLS 证书、wire log)保持 git-ignore / 仅本地。

### History before consolidation / 整合前的里程碑
The members carry their own findings; the stack's empirical lineage: **L1** worker connects to a fake ingress (approved-host TLS bypass) · **L2** inject stream-json drives a real turn · **L3** the full control⨝ingress bridge E2E. Provenance forgery (`origin: peer/channel`) is sealed in the binary; the dummy-auth boundary is the relay only —the model channel is user-owned and out of scope.

各成员各自带 findings;本栈的实证脉络:**L1** worker 连上假 ingress(approved-host TLS 旁路)· **L2** 注入 stream-json 驱动真回合 · **L3** 完整 control⨝ingress bridge E2E。provenance 伪造(`origin: peer/channel`)在二进制里封死;dummy-auth 边界只覆盖 relay——模型渠道由用户自管、属域外。
