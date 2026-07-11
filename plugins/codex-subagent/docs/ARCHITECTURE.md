# ARCHITECTURE — codex-subagent

> 常驻活文档:codex-subagent 插件的当前架构视图(是什么 / 在哪里)。设计决策的「为什么」见 [ADR-034](../../../claude-remote-3rd/docs/decisions/2026-07-04-codex-mcp-face.md);channel push 可靠性模型见 [ADR-0001](../../../docs/decisions/0001-channel-push-reliability.md);路线与推迟项见 [ROADMAP](ROADMAP.md) / [BACKLOG](BACKLOG.md);变更史见 [CHANGELOG](../CHANGELOG.md)。**源在 codex-broker,本插件是 drift-guarded vendored 拷贝**(见 §7)。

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
| `codex_start` | 为一个任务开线程,返回 handle + thread_id。透传 worker 身份(`base_instructions`/`developer_instructions`/`personality`/`permissions`/`model`/`sandbox`/`approval_policy`/…)+ 可选 `label`(稳定 handle id)、`keep_alive`、`push`(per-handle push 开关)/`push_body`/`push_filter`(见 §4)、`config`(点分键透传,如开 request_user_input feature)。 |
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
3. **`codex_delegate` 工具**:最轻,server 侧阻塞、只回终帖、无需 Claude 子代理。auto-decline gates 到安全默认(建议配 `approval_policy=never` 预授权)、由显式 `timeout_ms` 有界(app-server-death backstop)。decline 时**清该 handle 的 gate map**(no ghost gate → 看门狗不会自 interrupt)、并**surface codex 错误而非吞掉**。

> **消费侧使用纪律**(怎么选面 / 怎么驱动 / 别踩哪些坑)见 skill [`driving-codex-subagent`](../skills/driving-codex-subagent/SKILL.md)——本节答「有哪些面」,skill 答「按『隔离 × 是否需要 live 操控』二维怎么选、直驱 poll 循环的 drain 坑、handle 计费/收尾、approval 安全」。

## 4. Server-initiated push(可靠主通道 + 带正文)

> **可靠性模型权威见 [ADR-0001 channel-push-reliability](../../../docs/decisions/0001-channel-push-reliability.md)。** 内联直驱 + patched + 已连接下,`notifications/claude/channel` push 是**可靠的主交付通道**(用户总是给 claude 打 channel 补丁、能力常驻;MCP notification 走 stdio pipe 背压不丢)。~~push 永远是加速层、非可靠通道~~(旧叙事,已被 ADR-0001 正面推翻:CC 自更抹 flag 是用户自招的退化态、非系统常态,不据此牺牲主通道设计)。

`codex_poll` 是 PULL 基线。push 在内联直驱下**把 codex 正文实时送达 main 上下文**,是内联交互的主路径。当一个 `emitPush` 打开的 handle 在一个 turn **中途**吐出一条 agentMessage(或撞 gate / turn 完成)时,server 经 `notifications/claude/channel`(capability 在 [`mcp/_build-server.mjs`](../mcp/_build-server.mjs) 声明)直发一帧,携(截断后)正文。

- **触发点下沉到 per-agentMessage(mid-turn):** push 触发从「仅 `TURN_COMPLETED` / gate」下沉到**每条 `EVENT.MESSAGE`(`item.type==="agentMessage"`)完成即 push**([`handle.mjs`](../mcp/handle.mjs) `_onEvent`)。codex 边干活边说的每句话实时进 main,而非攒到 turn 末。粒度是「每条完成态」(非逐 token delta);非-agentMessage item(review / compact turn 产物)不误触发正文 push。
- **push 带正文(`PUSH_BODY`,默认 true):** push 默认携带 `EVENT.MESSAGE` 完整 assistant 文本。`PUSH_BODY=false` 切回 nudge-only(只推信号、正文走 poll)。正文经 `PUSH_BODY_MAX`(默认 2048 字节)截断 + 尾注「…(truncated, codex_poll for full)」。gate push 恒不带 body(gate 无 assistant 正文)。
- **`push_filter` 谓词(哪些 agentMessage 触发 push,per-handle):**
  - `all` — 每条 agentMessage 正文都 push(让 Claude 旁观全程,最吵,发起方主动选;N 条 → N 帧,不隐式合并/限流)。
  - `tagged`(默认) — 只推带 sentinel `⟦to-claude⟧`(trim 后 exact-prefix)标记的 agentMessage(codex 自主干活、只在**有意对监督者说**时打扰;sentinel 约定写在 `base_instructions`,是软约定、可靠性依模型遵守);无 sentinel 约定时等价 `gated-only`。
  - `gated-only` — agentMessage 不 push、只 gate 触发。
- **投递水位去重(不双投):** 一条**未截断**的 MESSAGE 经 push **完整**送达内联消费者后,把该 seq 记入该 handle 的 `pushedFullSeqs` 侧集,随后为答 gate / 取 lifecycle 而 `codex_poll` 时**过滤跳过**已 push 的正文(内联 handle 只有一个消费者=主会话,push 与 poll 共享同一投递去重)。**不推进 `deliveredSeq` 游标**——以免连带跳过游标与该 seq 之间尚未推送的低 seq 事件;`deliveredSeq` 仅由 poll 推进,`pushedFullSeqs` 中落于游标之后的项在推进时顺带清理。**例外:被 `PUSH_BODY_MAX` 截断的 push 故意不记入侧集**——留给后续 poll 补全整条。`push=false` 的 handle 只由 poll 推进/去重。
- **meta 全 string(wire 正确性):** 一切 `notifications/claude/channel` 的 meta 值发送前 `String(...)`——CC 通知 params schema 形状 `{content:string, meta:record(string,string).optional}`,发数字会致 CC zod parse 失败、整条通知非法。
- **buffer/poll 的定位(非「怕丢」兜底):** codex 正文照常入 ring buffer,服务**非 push 消费者**:`codex_poll` 直驱、`codex_delegate` 阻塞拉、`codex-driver` 子代理长轮询、断连重连 / 历史补取。这是「非内联消费者的存储 + 架构墙兜底」,**不是**「因 push 会丢的权威兜底」(ADR-0001 §Decision 3)。
- **适用面:仅主会话内联直驱(路由墙,非丢失)。** server 每会话一进程、一条 stdout 绑会话顶层;Task 子代理共享同进程无独立传输 → push 必落顶层会话。故 `codex-driver` 子代理(在子代理里 poll)与 `codex_delegate`(阻塞不 poll)**不受益**——这是子代理到不了的**路由墙**,不是「push 会丢」。
- **四旋钮组合:** 全局 `PUSH_NUDGES`(总开关,默认 on)· per-handle `push`(覆盖全局,`codex_delegate` 恒 false)· `PUSH_BODY`(push 时是否带 body)· per-handle `push_filter`(哪些 agentMessage 触发)。`codex_start`/`codex_resume` 暴露模型面 `push`/`push_body`/`push_filter`(nullish 语义,显式值覆盖插件默认);`codex_delegate` 内部强制 `push:false`。
- **notify/body seam:** post-connect 可写(`manager.notify` 在 `runStdio` connect 后设;未设时全链 no-op)。notify 抛错(未 patch 静默丢弃 / 断连)绝不阻断 buffer/poll/gate。gate debounce 按 gate 身份(一 turn 内第二个不同 gate 仍推)。
- **问答(request_user_input)零牺牲解锁:** codex 原生 `item/tool/requestUserInput`(模型主动结构化提问 + 超时)已完整接线(`protocol.mjs` → USER_INPUT gate → `codex_answer`),但原生仅 Plan 模式可用。经 `codex_start({config:{"features.default_mode_request_user_input":true}})` 开 `DefaultModeRequestUserInput` feature,使 **Default(execute)模式**直接支持问答——**零牺牲干活能力**(apply_patch/exec 在 Default/Plan 都无 mode 硬门;billed 真机坐实问答与改文件/跑命令并存)。无需改插件代码,纯 config 点分键透传。
- **真机验收 LIVE-CONFIRMED(P-D0,2026-07-10):** push 真机归属已在真插件 + channel-patched claude 上端到端确认——① **主会话内联直驱**:真 turn 完成 push 渲染进驱动会话上下文;② **子代理归属**:一个 codex-driver 子代理驱动的 handle(`codex_3`)其 push 落进**顶层主会话**上下文、子代理自己**收不到**(`saw_nudge_in_my_subagent_context=no`)。坐实「一进程一 stdout 绑顶层 → push 仅内联直驱有效」的路由墙,也是 driver 需能 `push:false` 关掉无用 push 的实证依据。

## 5. 生命周期与耐久性

- **无孤儿拆除:** app-server `detached` 进程组 + `kill(-pid)` 整组回收(含孙进程);`_exit-on-disconnect`(stdin end/close/error + transport onclose)+ SIGTERM/SIGINT/beforeExit 三重兜底;SIGKILL 窗口靠 `${CLAUDE_PLUGIN_DATA}/app-server-<sid>.pid` + SessionStart `sweep-orphans`(host 死 + `/proc` 验明是 codex → 组杀)。**POSIX 默认姿态:** `kill(-pid)` 组语义仅 POSIX;非 Linux 主机上 sweep 的 `/proc` 验返回 false → 组杀退化为直杀(Windows 支持为 demand-driven backlog,见 [BACKLOG A-4](BACKLOG.md))。
- **死连接:** transport 不拒 post-death 调用,故 manager 同步置 `connectionDead` 标志 + 每个发 RPC 工具边界 `_live()` 守卫;新 `codex_start` 重开。
- **auth precheck seam:** spawn app-server 前 precheck `codex login`。`makeAuthCheck` 缓存**成功**的 `codex login status` 一个短 TTL(`CODEX_AUTH_TTL_MS`,内部 env,默认 60s)——reconnect 不重复 `spawnSync`;**失败从不缓存**(故 `codex login` 后 retry 立即生效)。codex 二进制不在 PATH(ENOENT)时抛清晰的 "not found on PATH" 错误,而非误导性的 "not authenticated"。
- **stale-handle 看门狗:** manager 跑一个 `unref()`'d 的定时 interval(`CODEX_WATCHDOG_INTERVAL_MS`,内部旋钮;`connectionDead` 时跳过),驱动每 handle 的四层策略——open gate + 无人照看→拒掉 held gates(安全默认 decline,独立于 `activeTurnId`)+ interrupt;running + 无人照看 + **长** turn→interrupt(runaway/wedged 上界);running + 无人照看 + 短 turn→只 notice(健康 turn 自完成,不丢 billed 成果);running + **有人照看** + 长 turn→只 `turn-stalled` 提示。**liveness = 任何工具交互**(poll/send/answer/interrupt,非仅 poll,故只 steer 的活跃 driver 不被误 reap)。interrupt **有界**(2s 竞态,死 transport 不能挂住它)且**仅成功才 debounce**——失败的 interrupt 下 tick 重试、绝不因此解除看门狗。`turn-stalled` **仅按 `turnStartedAt` 判**(绝不用 `isRunning`——它 eager 置位会误触发)。`keepAlive` 豁免 runaway-interrupt + idle-reap;`STALE_HANDLE_MS`/`TURN_STALLED_MS` 是 userConfig,interval 保持内部。
- **durable label→thread registry:** `codex_resume(label)` 按 caller 自定 label 重挂,免记 thread_id,跨 app-server 重启 / 跨会话续命。
  - **per-sid 文件:** 每会话只写自己的 `${CLAUDE_PLUGIN_DATA}/codex-thread-registry-<sid>.json`(内存 Map 权威 + 整表 temp+rename 原子写)→ 零跨进程写竞争、无锁、免 stranding。
  - **解析:** 只给 label → 先查本 sid,未命中扫所有 `codex-thread-registry-*.json`(过 age-cap);多个**不同** thread_id 命中 → 报歧义错(caller 用 thread_id/owner_sid 消歧),绝不静默串线程;同一 thread 多引用不算歧义。
  - **保留期与 host 解耦:** 死会话的 registry 恰是跨会话续命的宝贵数据,**绝不**进 orphan sweep;staleness 仅 resume-miss(prune 本 sid 条目)/ 显式 prune / age-cap。真机字段口径(P-B billed 实测):`session_id` + `rollout_path` 均真填,`session_id === thread_id`。

## 6. 配置(userConfig,经 [`.mcp.json`](../.mcp.json) 作 env 传给 server)

`RUNTIME`(bun|node)、`MAX_HANDLES`(8)、`GATE_TIMEOUT_MS`(30min)、`MAX_BUFFERED`(1000)、`STALE_HANDLE_MS`/`TURN_STALLED_MS`(看门狗)、`IDLE_STALE_MS`(60min)+ `IDLE_REAP`(默认关)、`PUSH_NUDGES`(默认 on)、`PUSH_BODY`(push 是否带正文,默认 on)、`PUSH_BODY_MAX`(正文截断字节,默认 2048)。push 的默认过滤 `push_filter=tagged`(per-handle,`codex_start`/`codex_resume` 覆盖)。`codex_poll` 在未投递 backlog 越过 `MAX_BUFFERED` 的 **90%** 时给 `near-cap` 事前提示(先于 ring buffer drop-oldest 丢弃)。另有两个内部 env(非 userConfig):`CODEX_WATCHDOG_INTERVAL_MS`(看门狗扫描节律,默认 60s)、`CODEX_AUTH_TTL_MS`(auth precheck 成功缓存 TTL,默认 60s)。

## 7. Vendored — 源在 codex-broker,勿在此改

运行时是 codex-broker MCP 面 + Codex core 的**已提交 vendored 拷贝**(marketplace 安装只拷贝插件目录)。**改行为:** 编辑 `claude-remote-3rd/codex-broker/src/{codex,mcp}/…`,然后 `bun plugins/codex-subagent/scripts/sync-core.mjs` 再生成,`bun plugins/codex-subagent/test-selfcheck.mjs` 的 drift-guard 断言 vendored ≡ source(**10 个** byte-exact 文件:`codex/{events,connection,transport,session,protocol}.mjs` + `mcp/{_build-server,manager,handle,tools,_exit-on-disconnect}.mjs`)。插件原生文件(deps bootstrap、`codex-server` split/shell、selfcheck、agent、docs)在此维护;两侧薄 shell(broker `server.mjs` vs 插件 `codex-server.impl.mjs`)平行手工维护,差异仅 import,`_build-server.mjs` 抽取后漂移面已最小化。

## 8. 测试分工(vendored 架构固有)

- **真·行为 / 契约 / billed E2E 测试住在源仓 [`claude-remote-3rd/codex-broker/scenarios/`](../../../claude-remote-3rd/codex-broker/scenarios/)**(`mcp-*-contract`、`resume-contract`、`label-registry-contract`、`push-nudge-contract`、`e2e-mcp-faces`、`probe-resume-edges` 等),接入 broker `test-selfcheck.mjs` 的分层(Tier 15–19)。
- **插件侧 [`test-selfcheck.mjs`](../test-selfcheck.mjs)** 是 **$0**:drift-guard(10 文件 byte-exact)+ boot smoke(9 工具注册 + zod schema + teardown-before-exit)+ orphan-sweep 三态。
- 这是 vendored 架构的**固有分工**(marketplace 拷贝无源仓 scenarios),**非缺陷**:插件保证「与源一致 + 能启动」,行为正确性由源仓套件保证。billed 真机门(`CODEX_BROKER_E2E_BILL=1`)覆盖真 codex 路径。
