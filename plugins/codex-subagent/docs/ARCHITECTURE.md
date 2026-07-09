# ARCHITECTURE — codex-subagent

> 常驻活文档:codex-subagent 插件的当前架构视图(是什么 / 在哪里)。设计决策的「为什么」见 [ADR-034](../../../claude-remote-3rd/docs/decisions/2026-07-04-codex-mcp-face.md);路线与推迟项见 [ROADMAP](../ROADMAP.md);变更史见 [CHANGELOG](../CHANGELOG.md)。**源在 codex-broker,本插件是 drift-guarded vendored 拷贝**(见 §7)。

## 1. 一句话

一个 Claude Code 按会话 spawn 的 stdio MCP server,暴露 **9 个 `codex_*` 工具**,让会话**主动发起**私有、task-scoped、运行中可 steer 的 codex subagent。异于 intercom 的 peer 面(驻留、N 会话共享),这张面**私有、按会话、随任务生灭**。

## 2. 三层生命周期(核心心智)

- **MCP host 进程 = 会话。** Claude Code 按会话 spawn [`mcp/codex-server.mjs`](../mcp/codex-server.mjs)(stdio)。断开即回收(连带回收下面的 app-server)。
- **`codex app-server` 子进程 = 共享 plumbing。** 首次 `codex_start` lazy spawn,扛过 `codex_stop`(`closeThread` 是本地 detach),仅 teardown 回收。以 `detached`(自己的进程组)启动,`kill(-pid)` 整组回收(连孙进程)。
- **一个 handle 的 thread = task-scoped。** `codex_start` 开、`codex_stop` 关;`MAX_HANDLES`(默认 8)并发。

## 3. 九个工具 + 三张委派面

**工具**([`mcp/tools.mjs`](../mcp/tools.mjs))驱动 [`manager.mjs`](../mcp/manager.mjs) → [`handle.mjs`](../mcp/handle.mjs) → codex core([`codex/session.mjs`](../codex/session.mjs) → `connection.mjs` → `transport.mjs`,spawn 的 JSONL stdio 客户端)。

| 工具 | 意图 |
|---|---|
| `codex_start` | 为一个任务开线程,返回 handle + thread_id。透传 worker 身份(`base_instructions`/`developer_instructions`/`personality`/`permissions`/`model`/`sandbox`/`approval_policy`/…)+ 可选 `label`(稳定 handle id)、`keep_alive`、`push`(per-handle 唤醒-nudge 开关,见 §4)。 |
| `codex_send` | 注入文本:idle→`turn/start`,running→mid-turn `turn/steer`。 |
| `codex_poll` | 抽干助手输出、token 压力、requires-action gate(结构化 schema);near-cap / stale / dropped 通知。**PULL 基线。** |
| `codex_answer` | 结构化应答一个 held gate(approve/decline + user-input 逐问答案)。 |
| `codex_interrupt` | 取消活跃 turn,不拆线程。 |
| `codex_stop` | 关闭该任务线程(本地 detach;app-server 存活)。 |
| `codex_list` | 枚举 handle(id、thread_id、gate-first 状态、turn 年龄、open gates、空闲时长)——观测 + driver abort 后找回孤儿 handle。 |
| `codex_resume` | 按 `thread_id` **或** `label`(可选 `owner_sid`)重挂持久线程为新 handle。见 §5。 |
| `codex_delegate` | server 侧阻塞一次性委派:开 worker、跑 prompt 到完成、只回 codex 终帖(中间噪声不入调用者上下文)。预授权非交互(`approval_policy:"never"`+紧 sandbox)。 |

**三张 additive 委派面**(同一后端按需选面):
1. **交互式直驱**(默认):主会话逐轮 `codex_send`/`codex_poll`,mid-flight steer、结构化答 gate。脏输出进主上下文。
2. **`codex-driver` 子代理**([`agents/codex-driver.md`](../agents/codex-driver.md)):薄操作员,内部跑完整循环、只回蒸馏结论——买**上下文隔离**。worker 灵魂由派发经 `base_instructions`/`personality`/`permissions` 透传(L2),不烤进 driver。
3. **`codex_delegate` 工具**:最轻,server 侧阻塞、只回终帖、无需 Claude 子代理。

> **消费侧使用纪律**(怎么选面 / 怎么驱动 / 别踩哪些坑)见 skill [`driving-codex-subagent`](../skills/driving-codex-subagent/SKILL.md)——本节答「有哪些面」,skill 答「按『隔离 × 是否需要 live 操控』二维怎么选、直驱 poll 循环的 drain 坑、handle 计费/收尾、approval 安全」。

## 4. Server-initiated push(唤醒-nudge)

`codex_poll` 是纯 PULL。push 是一个 **best-effort 加速层**:当一个 `emitPush` 打开的 handle 撞 gate 待答 / turn 完成时,server 经 `notifications/claude/channel`(capability 在 [`mcp/_build-server.mjs`](../mcp/_build-server.mjs) 声明)直发一条**紧凑 nudge**(`[codex nudge] handle=… reason=… — codex_poll it`),提示驱动方去 poll。

- **nudge ≠ payload:** push 只推信号、**不搬 codex 正文**;内容仍由 `codex_poll` 结构化交付一次 → 天然规避 channel at-most-once 丢失(内容留 ring buffer 直到被 poll)、不双投、不污染上下文。
- **适用面:仅主会话内联直驱。** server 每会话一进程、一条 stdout 绑会话顶层;Task 子代理共享同进程无独立传输 → nudge 必落顶层会话。故 `codex-driver` 子代理(在子代理里 poll)与 `codex_delegate`(阻塞不 poll)**不受益**。开关分两层:**全局默认 `PUSH_NUDGES` 插件选项**(默认 on)+ **模型面 per-handle opt-in `push` 参**(`codex_start` / `codex_resume` 的可选 boolean,覆盖全局默认;nullish 语义 `opts.push ?? pushNudges`,显式 `false` 不回落默认)。`codex_delegate` 内部**强制关**(`push:false`,阻塞不 poll、nudge 无意义)。已从「仅全局 `PUSH_NUDGES`、per-handle 只是内部 seam(被 zod strip)」升级为已暴露的模型面开关(M-1,2026-07-10)。
- **notify seam:** post-connect 可写(`manager.notify = makeNotify(server)`,在 `runStdio` 里 connect 后设;未设时全链 no-op)。best-effort:notify 抛错(CC 无补丁静默丢弃 / 断连)绝不阻断 buffer/poll/gate。debounce 按 gate 身份(一 turn 内第二个不同 gate 仍推)。
- **前置 + 脆弱性:** 需 CC 以 `--dangerously-load-development-channels server:codex` 启动,否则 push 静默 no-op(退化纯 poll)。CC 自更会悄悄抹掉该 flag(实证 2.1.181/2.1.205),故 push 永远是加速层、非可靠通道。
- **真机验收 LIVE-CONFIRMED(P-D0,2026-07-10):** 「nudge 真机归属」已在真插件 + channel-patched claude 上端到端确认——① **主会话内联直驱**:真 turn 完成 nudge 渲染进驱动会话上下文;② **子代理归属**:一个 codex-driver 子代理驱动的 handle(`codex_3`)其 turn-completed nudge 落进**顶层主会话**上下文、子代理自己**收不到**(`saw_nudge_in_my_subagent_context=no`)。这坐实了「一进程一 stdout 绑顶层 → push 仅内联直驱有效」的收窄,也是 driver 需能 `push:false` 关掉无用 nudge 的实证依据。

## 5. 生命周期与耐久性

- **无孤儿拆除:** app-server `detached` 进程组 + `kill(-pid)` 整组回收(含孙进程);`_exit-on-disconnect`(stdin end/close/error + transport onclose)+ SIGTERM/SIGINT/beforeExit 三重兜底;SIGKILL 窗口靠 `${CLAUDE_PLUGIN_DATA}/app-server-<sid>.pid` + SessionStart `sweep-orphans`(host 死 + `/proc` 验明是 codex → 组杀)。
- **死连接:** transport 不拒 post-death 调用,故 manager 同步置 `connectionDead` 标志 + 每个发 RPC 工具边界 `_live()` 守卫;新 `codex_start` 重开。
- **stale-handle 看门狗:** 四层策略(open gate 无人照看→安全默认 decline;runaway 长 turn→有界 interrupt;短 turn/attended→只提示),`keepAlive` 豁免;liveness=任何工具交互。
- **durable label→thread registry:** `codex_resume(label)` 按 caller 自定 label 重挂,免记 thread_id,跨 app-server 重启 / 跨会话续命。
  - **per-sid 文件:** 每会话只写自己的 `${CLAUDE_PLUGIN_DATA}/codex-thread-registry-<sid>.json`(内存 Map 权威 + 整表 temp+rename 原子写)→ 零跨进程写竞争、无锁、免 stranding。
  - **解析:** 只给 label → 先查本 sid,未命中扫所有 `codex-thread-registry-*.json`(过 age-cap);多个**不同** thread_id 命中 → 报歧义错(caller 用 thread_id/owner_sid 消歧),绝不静默串线程;同一 thread 多引用不算歧义。
  - **保留期与 host 解耦:** 死会话的 registry 恰是跨会话续命的宝贵数据,**绝不**进 orphan sweep;staleness 仅 resume-miss(prune 本 sid 条目)/ 显式 prune / age-cap。真机字段口径(P-B billed 实测):`session_id` + `rollout_path` 均真填,`session_id === thread_id`。

## 6. 配置(userConfig,经 [`.mcp.json`](../.mcp.json) 作 env 传给 server)

`RUNTIME`(bun|node)、`MAX_HANDLES`(8)、`GATE_TIMEOUT_MS`(30min)、`MAX_BUFFERED`(1000)、`STALE_HANDLE_MS`/`TURN_STALLED_MS`(看门狗)、`IDLE_STALE_MS`(60min)+ `IDLE_REAP`(默认关)、`PUSH_NUDGES`(默认 on)。

## 7. Vendored — 源在 codex-broker,勿在此改

运行时是 codex-broker MCP 面 + Codex core 的**已提交 vendored 拷贝**(marketplace 安装只拷贝插件目录)。**改行为:** 编辑 `claude-remote-3rd/codex-broker/src/{codex,mcp}/…`,然后 `bun plugins/codex-subagent/scripts/sync-core.mjs` 再生成,`bun plugins/codex-subagent/test-selfcheck.mjs` 的 drift-guard 断言 vendored ≡ source(**10 个** byte-exact 文件:`codex/{events,connection,transport,session,protocol}.mjs` + `mcp/{_build-server,manager,handle,tools,_exit-on-disconnect}.mjs`)。插件原生文件(deps bootstrap、`codex-server` split/shell、selfcheck、agent、docs)在此维护;两侧薄 shell(broker `server.mjs` vs 插件 `codex-server.impl.mjs`)平行手工维护,差异仅 import,`_build-server.mjs` 抽取后漂移面已最小化。

## 8. 测试分工(vendored 架构固有)

- **真·行为 / 契约 / billed E2E 测试住在源仓 [`claude-remote-3rd/codex-broker/scenarios/`](../../../claude-remote-3rd/codex-broker/scenarios/)**(`mcp-*-contract`、`resume-contract`、`label-registry-contract`、`push-nudge-contract`、`e2e-mcp-faces`、`probe-resume-edges` 等),接入 broker `test-selfcheck.mjs` 的分层(Tier 15–19)。
- **插件侧 [`test-selfcheck.mjs`](../test-selfcheck.mjs)** 是 **$0**:drift-guard(10 文件 byte-exact)+ boot smoke(9 工具注册 + zod schema + teardown-before-exit)+ orphan-sweep 三态。
- 这是 vendored 架构的**固有分工**(marketplace 拷贝无源仓 scenarios),**非缺陷**:插件保证「与源一致 + 能启动」,行为正确性由源仓套件保证。billed 真机门(`CODEX_BROKER_E2E_BILL=1`)覆盖真 codex 路径。
