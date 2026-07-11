# codex-subagent — a Claude session's private, task-scoped, steerable codex subagent
# codex-subagent —— Claude 会话的私有、task-scoped、可 steer 的 codex subagent

An MCP-server plugin (parallel to `intercom`) that lets a Claude session **proactively launch** a private, **task-scoped**, mid-flight-steerable codex subagent. Claude Code spawns the stdio MCP server per session; the model drives it with nine tools:

一个 MCP-server 插件（与 `intercom` 平行），让 Claude 会话**主动发起**私有、**task-scoped**、运行中可 steer 的 codex subagent。Claude Code 按会话 spawn stdio MCP server；模型用九个工具驱动它：

| Tool | 意图 |
|---|---|
| `codex_start` | 为一个任务开一个 codex 线程（app-server 首次 lazy spawn），返回 handle。 |
| `codex_send` | 注入文本：idle → `turn/start`，running → mid-turn `turn/steer`。 |
| `codex_poll` | 抽干助手输出、token 压力、requires-action gate（结构化 schema）。 |
| `codex_answer` | 结构化应答一个 held gate（approve/decline + user-input 结构化答案）。 |
| `codex_interrupt` | `turn/interrupt` 取消活跃 turn，不拆线程。 |
| `codex_stop` | 关闭该任务线程（`closeThread` 本地 detach；app-server 子进程存活给后续 handle）。 |
| `codex_list` | 列出打开的 handle（id、thread_id、状态 idle/running/gated、turn 年龄、open gates、空闲时长）——找回丢失的 handle id（如 driver 子代理死掉后）以便 `codex_stop`。 |
| `codex_resume` | 按 `thread_id` **或** `label`(caller 自定,可选 `owner_sid` 消歧）重挂一个已持久化的 codex 线程为新 handle——跨 app-server 重启 / 跨会话续长任务（恢复上下文、非在途 turn；须同一 CODEX_HOME）。durable label→thread registry 见下。 |
| `codex_spawn` | **纯异步 spawn**：发起蒸馏 turn、**立即返回 handle**（永不阻塞、不返回 text），结果经完成帧 push 或 `codex_await` 收取。撞 gate 让权回你 `codex_answer`（绝不 auto-decline）。`{handle}` 在空闲句柄上跑蒸馏续期；`keep_alive` 保活，否则完成即优雅回收。（旧 `codex_delegate` 更名+改异步。） |
| `codex_await` | **TaskOutput 对等**：阻塞至多 `attach_timeout_ms` 收取 spawn 句柄的在飞蒸馏 turn 结果；idle 即返（有快照/`{status:idle}`），撞 pinned gate 返 `{status:gated}`。谓词键 `distillTurn`（绝不阻塞 raw turn）。 |

## 三张委派面 / Three delegation faces

同一套后端,按需选面(均 additive,直驱是默认):
- **交互式直驱**(默认):主会话逐轮 `codex_send`/`codex_poll`,可 mid-flight steer、结构化答 gate。脏输出进主上下文。
- **`codex-driver` 子代理**([agents/codex-driver.md](agents/codex-driver.md)):薄操作员,内部跑完整循环、**只回蒸馏结论**——买到**上下文隔离**;支持 one-shot(收尾 `codex_stop`)/ keep-alive(quiesce 后 detach-idle 留 handle 供续派发)。worker 灵魂由派发经 `base_instructions`/`personality`/`permissions` 透传。
- **`codex_spawn` + `codex_await` 工具**:最轻,**无需 Claude 子代理**;`codex_spawn` 异步发起、立即返 handle,`codex_await` 取蒸馏终帖;撞 gate 让权回你答。

**选面 / 循环 / 坑的使用纪律见 skill [`driving-codex-subagent`](skills/driving-codex-subagent/SKILL.md)** ——「上下文隔离 × 是否需要 live 操控」二维选面决策表、直驱 poll 循环的 drain-after-completion 坑、handle 计费与收尾、approval 安全、跨会话 resume(消费侧使用指南,对称 intercom 的 `intercom-coordination`)。

Each `codex_start` opens a thread born for a task, steered throughout, gone at `codex_stop`/task-completion — it does **not** reside (unlike intercom's codex peer). Configuring codex (login or a working `model_provider`/endpoint) is the operator's out-of-band job; the plugin never probes it — a misconfigured codex surfaces its own error on the first turn. Full design: [ADR-034](../../claude-remote-3rd/docs/decisions/2026-07-04-codex-mcp-face.md) + [§5 spec](../../claude-remote-3rd/docs/spec/2026-07-07-codex-driver-face.md). Current architecture view: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md); change history: [CHANGELOG.md](CHANGELOG.md).

## Server push + durable resume / 主动推送与耐久续命

- **Server-initiated push(可靠主通道 + 带正文).** `codex_poll` 是 PULL 基线;**push 在内联直驱下把 codex 正文实时送达 main 上下文**,是内联交互的主路径(可靠性权威见 [ADR-0001](../../docs/decisions/0001-channel-push-reliability.md)——用户总是给 claude 打 channel 补丁、能力常驻,MCP notification 走 stdio pipe 背压不丢)。触发点下沉到**每条 agentMessage(mid-turn)完成即 push**,codex 边干活边说的每句话实时进 main。`PUSH_BODY`(默认 on)控是否带正文(`false`=nudge-only、正文走 poll)、`PUSH_BODY_MAX`(默认 2048B)截断;`push_filter`(per-handle,默认 `tagged`)控哪些 agentMessage 触发:`all`(旁观全程)/ `tagged`(只推带 sentinel `⟦to-claude⟧` 的,软约定写在 `base_instructions`)/ `gated-only`(仅 gate)。push 送达即推进投递水位、poll 不重投(截断者例外,留 poll 补全)。**仅内联直驱有效**:`codex-driver` 子代理及子代理发起的 `codex_spawn` 收不到落顶层的 push(路由墙,非丢失),故 push per-handle;`codex_spawn` 恒开 push(靠完成帧交付结果)。ring buffer / poll 服务**非 push 消费者**(driver 子代理 / 断连重连),不是「怕 push 丢」的兜底。真机 P-D0 归属已 live-confirmed(见 [docs/ARCHITECTURE.md §4](docs/ARCHITECTURE.md))。**问答**:`codex_start({config:{"features.default_mode_request_user_input":true}})` 开 feature,让 execute 模式下 codex 也能主动 `request_user_input` 问 Claude(零牺牲干活能力)。
- **Durable label→thread registry.** `codex_resume(label)` 按 caller 自定 label 重挂,免记 thread_id、跨会话续命。per-sid 文件(`${CLAUDE_PLUGIN_DATA}/codex-thread-registry-<sid>.json`,零跨进程写竞争、无锁);跨会话扫描 + 歧义按 distinct thread 判;保留期与 host 存活解耦(不进 orphan sweep)。详见 [docs/ARCHITECTURE.md §5](docs/ARCHITECTURE.md)。

## Vendored — edit in codex-broker, not here / 源在 codex-broker，勿在此改

The runtime is a **vendored copy** of codex-broker's MCP face + Codex core. codex-broker (`claude-remote-3rd/codex-broker/`) is the **source of truth**; this plugin ships a committed copy because a marketplace install copies only the plugin dir (so cross-repo imports would break self-containment, and the deps bootstrap can only fetch third-party npm deps, not first-party source).

**To change behavior:** edit `claude-remote-3rd/codex-broker/src/{codex,mcp}/…`, then regenerate the vendored copy:

```bash
bun plugins/codex-subagent/scripts/sync-core.mjs   # re-vendor the 10 files from codex-broker
bun plugins/codex-subagent/test-selfcheck.mjs       # $0 — drift-guard (vendored ≡ source) + boot smoke
```

The 10 drift-guarded files carry a provenance banner (`// ==VENDORED … ==END==`); the drift-guard fails if they diverge from codex-broker. Plugin-native files (the deps bootstrap, the `codex-server` split/shell, this selfcheck) are maintained here.

## Run & verify / 运行与验证

```bash
bun plugins/codex-subagent/test-selfcheck.mjs        # $0 — drift-guard + boot smoke
bun plugins/codex-subagent/mcp/codex-server.mjs      # the stdio MCP server (Claude Code spawns this per session)
```

**Install / 安装.** Registered in the repo-root [`.claude-plugin/marketplace.json`](../../.claude-plugin/marketplace.json) (parallel to intercom):

```text
/plugin marketplace add <this repo URL or local path>
/plugin install codex-subagent@xps-marketplace
```

Prerequisite: a configured, usable codex (login or a working `model_provider`) — the plugin does **not** check it; a misconfigured codex fails on the first turn, not at spawn. Like intercom, this plugin **pins no `version`** — Claude Code resolves it to the commit SHA, so every commit is a new version (`/plugin marketplace update xps-marketplace` + `/plugin update codex-subagent`, then a fresh session picks up new hooks/MCP).

**Wiring.** The `.mcp.json` registers a `codex` stdio server (`mcp/codex-server.mjs`); deps (`@modelcontextprotocol/sdk` + `zod`, no Redis) are installed by the SessionStart `ensure-deps` hook into `${CLAUDE_PLUGIN_DATA}/node_modules` (marketplace) or resolved from the workspace `node_modules` (dev).

**安装.** 已登记在仓库根 [`.claude-plugin/marketplace.json`](../../.claude-plugin/marketplace.json)（与 intercom 平行）：安装用上面两条 `/plugin` 命令。前置：codex 需已配置可用（登录或配好 `model_provider`）——插件**不检查**,配置不对会在第一个 turn 自然报错、而非 spawn 时。同 intercom，本插件**不固定 `version`**——Claude Code 回退到 commit SHA 当版本，每次提交即新版本（`/plugin marketplace update` + `/plugin update codex-subagent`，再新开会话生效）。`.mcp.json` 注册 `codex` stdio server；依赖（sdk + zod、无 Redis）由 SessionStart `ensure-deps` 钩子装进 `${CLAUDE_PLUGIN_DATA}/node_modules`（marketplace）或从 workspace `node_modules` 解析（dev）。

## Layout / 结构

```
plugins/codex-subagent/
├── .claude-plugin/plugin.json   manifest (userConfig: RUNTIME + MAX_HANDLES / GATE_TIMEOUT_MS / MAX_BUFFERED)
├── .mcp.json                    codex stdio server registration (+ the userConfig knobs as env)
├── hooks/hooks.json             SessionStart → ensure-deps (dep prewarm) + sweep-orphans (reap leaked app-servers)
├── package.json + package-lock.json   sdk + zod (committed lock; npm ci in the cache)
├── mcp/
│   ├── codex-server.mjs           [plugin] bootstrap: ensureDepsReady → import impl
│   ├── codex-server.impl.mjs      [plugin] buildServer/runStdio; sdk/zod via ./_deps.mjs
│   ├── _build-server|manager|handle|tools|_exit-on-disconnect.mjs   [VENDORED from codex-broker/src/mcp]
│   └── _bootstrap|_deps|_ensure-deps-core.mjs         [plugin] deps bootstrap (from intercom)
├── codex/  connection|transport|session|events|protocol.mjs   [VENDORED from codex-broker/src/codex]
├── lib/depskey.mjs              [plugin] lockfile-hash sentinel key
├── scripts/{ensure-deps,sync-core,sweep-orphans}.mjs
├── skills/driving-codex-subagent/  [plugin] 消费侧使用 skill(选面决策 + 直驱循环 + 坑清单)
├── test-selfcheck.mjs           $0: drift-guard + boot smoke + orphan-sweep tier
├── CHANGELOG.md                 按里程碑归类的演进史(SHA 版本化)
└── docs/                        README(文档索引) · ARCHITECTURE(现状权威) · ROADMAP(前瞻) · BACKLOG(推迟清单) · archive/
```

## Configuration & lifecycle / 配置与生命周期

**userConfig knobs** (`.claude-plugin/plugin.json`, passed to the server as env): `RUNTIME` (bun|node), `MAX_HANDLES` (concurrent task threads, default 8), `GATE_TIMEOUT_MS` (gate self-decline timeout, default 30 min), `MAX_BUFFERED` (per-handle event ring, default 1000), `STALE_HANDLE_MS`/`TURN_STALLED_MS` (watchdog thresholds), `IDLE_STALE_MS` (idle-handle notice threshold, default 60 min) + `IDLE_REAP` (auto-stop idle handles, default off), `PUSH_NUDGES` (server-initiated push master switch, default on), `PUSH_BODY` (push carries the codex body, default on), `PUSH_BODY_MAX` (body truncation bytes, default 2048). Per-handle `push_filter` (default `tagged`) selects which agentMessages push. `codex_poll` emits a `near-cap` heads-up before the ring starts dropping.

> **Tests live in the source repo, by design.** Behavioral / contract / billed-E2E tests are in [`claude-remote-3rd/codex-broker/scenarios/`](../../claude-remote-3rd/codex-broker/scenarios/) (the source of truth); this plugin's `test-selfcheck.mjs` is the **$0** drift-guard + boot smoke + orphan-sweep. That split is inherent to the vendored architecture (a marketplace copy has no source `scenarios/`), not a gap — see [docs/ARCHITECTURE.md §8](docs/ARCHITECTURE.md).

**No-orphan teardown.** The one app-server per session is spawned `detached` (its own process group) and reaped whole — grandchildren (tool shell/exec) included — on `codex_stop`/disconnect via `kill(-pid)` + SIGTERM→SIGKILL escalation. If the MCP host is SIGKILL'd (uncatchable), a `{hostPid,appServerPid}` pidfile under `${CLAUDE_PLUGIN_DATA}` lets the next session's SessionStart `sweep-orphans` reap the leaked app-server (host-dead + `/proc`-verified codex → group-kill; a live host is skipped).

**userConfig 旋钮**（`.claude-plugin/plugin.json`、作为 env 传给 server）：`RUNTIME`（bun|node）、`MAX_HANDLES`（并发任务线程、默认 8）、`GATE_TIMEOUT_MS`（gate 自动 decline 超时、默认 30 分钟）、`MAX_BUFFERED`（每 handle 事件环、默认 1000）、`STALE_HANDLE_MS`/`TURN_STALLED_MS`（看门狗阈值）、`IDLE_STALE_MS`（空闲 handle 提示阈值、默认 60 分钟）+ `IDLE_REAP`（自动回收空闲 handle、默认关）、`PUSH_NUDGES`（server 主动 push 总开关、默认 on）、`PUSH_BODY`（push 是否带 codex 正文、默认 on）、`PUSH_BODY_MAX`（正文截断字节、默认 2048）；per-handle `push_filter`（默认 `tagged`）选哪些 agentMessage 触发 push。`codex_poll` 在环形缓冲开始丢弃前给 `near-cap` 提示。**无孤儿拆除：** 每会话一个 app-server 以 `detached`（自己的进程组）启动，`codex_stop`/断开时经 `kill(-pid)` + SIGTERM→SIGKILL 整组回收（含孙进程）；若 MCP host 被 SIGKILL（不可捕获），`${CLAUDE_PLUGIN_DATA}` 下的 `{hostPid,appServerPid}` pidfile 让下个会话的 SessionStart `sweep-orphans` 回收泄漏的 app-server（host 死 + `/proc` 验明是 codex → 组杀；活 host 跳过）。

Future work + deferred items: [docs/ROADMAP.md](docs/ROADMAP.md) (forward-looking) + [docs/BACKLOG.md](docs/BACKLOG.md) (deferred). / 未来与推迟项见 [docs/ROADMAP.md](docs/ROADMAP.md) 与 [docs/BACKLOG.md](docs/BACKLOG.md)。文档索引见 [docs/README.md](docs/README.md)。
