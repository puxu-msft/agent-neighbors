# CHANGELOG — codex-subagent

本插件不固定 `version`(Claude Code 回退到 commit SHA 当版本),故本 CHANGELOG 按里程碑而非语义版本记。最新在上。现状视图见 [ARCHITECTURE](docs/ARCHITECTURE.md),前瞻见 [ROADMAP](docs/ROADMAP.md),推迟项见 [BACKLOG](docs/BACKLOG.md)。

## 2026-07-16 — Resume session-before-RPC 接缝

- `CodexConnection.resumeThread()` 新增内部同步 `onSessionPrepared(session)` 生命周期接缝：session 原子预注册后先完成 consumer attach，再发送 `thread/resume`；connection 不依赖也不导入 MCP handle。
- manager 在 await 前预留 handle id／label 与 thread id，hook 内构造并订阅不可见 provisional handle，RPC 成功后发布同一实例；所有 session 已接受并 emit 的 replay 事件沿用既有 ring／gate／completion 路径。
- rejection／timeout／hook failure 统一执行 provisional unsubscribe → `session.close()` safe-default held gate → session compare-delete，reservation 在 `finally` 释放。Timeout 额外移除 transport pending resolver，并 poison 当前 connection 上的 thread id，禁止 late replay 污染同 connection retry；重试须 reconnect/re-open。30 分钟 `GATE_TIMEOUT_MS` 保留为 orphan/unmanaged gate backstop。
- manager connection initialization 改为 single-flight，并用 lifecycle generation 协调 reset／teardown；pending resume 在 publish 前 compare-own 复验 reservation、connection 与 manager lifecycle，teardown 后的旧 continuation 只会幂等 cleanup，不会重写 handle／label registry。
- 新增 `$0` resume pre-attach 契约并并入 broker Tier 8，覆盖同步 gate 可答、非 gate replay、Phase 3 completion 不双产、rollback、并发 reservation、timeout late-replay poison、并发 connection init、teardown-vs-resume、身份与 backstop；plugin vendored drift guard 保持 byte-exact。

## 2026-07-13 — 17-tool 高层意图面 + pull/push 模式化

完成第二轮工具面重构：11 个低层 `ll_*` 原语 + 6 个高层 `spawn/send/poll/recv/stop/resume` 意图，共 17 个工具。实现按 [spec](../../claude-remote-3rd/docs/spec/2026-07-12-codex-highlevel-face-pullpush.md) / [plan](../../claude-remote-3rd/docs/plans/2026-07-12-codex-highlevel-face-plan.md) 分 8 Phase 落地并逐阶段 GPT 异血统复审。

- **BREAKING：** open 原语改为 `ll_open`，准确表达“只开 handle、不起 turn”；删除高层裸 `await`，`ll_await` 改为等待下一次 accepted 状态变化且不返回结论。
- **高层 6 意图组合：** `spawn/send/poll/recv/stop/resume` 均由低层原语组合；spawn prompt 路径也不再走 legacy injection 旁路。
- **pull/push runtime policy：** 新增 `ll_recv_mode`/`ll_status`，`ll_open`/`ll_resume` 默认 pull；categories 持久在 handle 并由 pull/push 共用。删除已无读者的全局 `PUSH_NUDGES` userConfig/env。
- **message/text/completion 分流：** sentinel-directed `message` 强制恒送；非定向 `text` 的尾部形成 completion；每个 accepted `TURN_COMPLETED` 或 synthetic timeout 唯一生成 completion、无条件写 ring，内联可 push、子代理可 poll；成功 interrupt 只产生状态变化，不生成 completion。
- **生命周期与收取：** session 成为 accepted lifecycle 单一来源；completion 完整 push/poll 后才 collected；删除 reap-persist text snapshot，以 durable thread resume 的完整 conversation context 为恢复权威。
- **呈现：** push/poll/status/`ll_await` 统一为带 handle/type/turn/thread 的 `<codex>` 结构化块，正文和属性 entity-escape，Codex 无法伪造控制边界。
- **当时的语义收窄与说明修正：** `GATE_TIMEOUT_MS` userConfig/env/reader 恢复为默认 30 分钟，以缓解当时仍存在的 resume pre-attach replay 窗口；正常 attached gate 会立即 pin，不受该 timeout 控制。该窗口已在 2026-07-16 由 session-before-RPC 接缝根治，timeout 现仅作为 orphan/unmanaged gate backstop。`STALE_HANDLE_MS` 仍约束非 pinned、非 background 的无人照看长 turn，但 pinned gate 永不由看门狗自动处理。
- **验证：** broker 29 Tier；plugin 17-tool boot smoke + 11-file byte-exact drift guard；billed 真机覆盖 sentinel `message`/非定向 `text`/每 accepted completion、pull↔push 切换、富类别 push、结构化转义、`ll_await` 状态等待、`send` 三意图互斥、成功 interrupt 无 completion，以及 durable resume 上下文恢复。

## 2026-07-12 — 移除 codex auth 预检(有意反转 review-P6)

用户裁定:配置 codex 是使用者在插件外的职责,插件不该探测或设门。删掉 `codex login` 预检——它查的是默认 openai/chatgpt 凭据是否在 `auth.json`,与配好的 `model_provider` endpoint 能否用**正交**(对纯 `env_key` 的自定义 provider 假失败、对挂掉的 endpoint 假通过);权威错误只能来自 codex 发第一个真请求时。wedged 的 app-server 已由 transport initialize 超时兜住,去掉预检不挂 boot。$0 契约全绿、drift-guard vendored≡source。理由记于 [ADR-034](../../claude-remote-3rd/docs/decisions/2026-07-04-codex-mcp-face.md) 的 dated 反转注解。commit 9e81476。

- **删 `makeAuthCheck`/`defaultAuthCheck` + `authCheck` 构造器注入 seam + 未用的 `spawnSync` import(manager)**;`_ensureConnection` 无条件直接 spawn。
- **删 `bin.mjs` 的 `precheckAuth` + 其 `process.exit(1)` 门**(codex-broker 守护进程面同样不再因未登录退出)。
- **去掉工具/instructions 文案里的 "Requires `codex login`"**,改为「codex 需在插件外配置可用、插件不检查」。
- **测试:** auth-precheck 断言改为「未登录也照常 spawn(无预检)」;各 scenario 里已失效的 `authCheck: () => {}` 注入清扫。
- **内部 env `CODEX_AUTH_TTL_MS` 随之移除。**

## 2026-07-11 — codex_spawn 异步对等(Agent 家族对等 + gate-yield + 优雅回收)

用户改造 `codex_delegate` → **纯异步 spawn 家族**,补齐 Claude Code 完整 Agent 家族对等([spec 2026-07-11-codex-delegate-async-parity v5](../../claude-remote-3rd/docs/spec/2026-07-11-codex-delegate-async-parity.md) + [plan](../../claude-remote-3rd/docs/plans/2026-07-11-codex-spawn-async-parity-plan.md)),subagent-driven 实现、每阶段独立对抗复审 + 非空 revert-proof。$0 契约 Tier 23–28 全绿,drift-guard vendored≡source。commit 2ab61a8/baa2bf7/3b6a249/a71fb78/d9f0ebc/be5c156/2134f7a/1f981ca。

- **BREAKING(pre-1.0,取更简一致模型):`codex_delegate` 更名 `codex_spawn`,语义由「阻塞一次性」改为「纯异步 spawn」**。`codex_spawn` 发起蒸馏 turn、**立即返回 handle**(永不阻塞、不返回 text),结果经**完成帧 push** 或新工具 `codex_await` 收取。旧「阻塞一次性」用例 = `codex_spawn({prompt}) + codex_await(handle)`,槽由 after-completion 优雅回收自动释放。工具 9→10。
- **feat: `codex_await`(TaskOutput 对等)**。阻塞至多 `attach_timeout_ms` 收取一个 spawn 句柄的在飞蒸馏 turn 结果;**idle 即返**(有快照返快照、无快照返 `{status:idle}`),谓词键 `distillTurn`(绝不阻塞 raw turn),撞 pinned gate 返 `{status:gated}`。私有 `TURN_COMPLETED` 监听器 race(绝不 `waitForIdle`,无 `_idleWaiter` 泄漏 / unhandledRejection)。
- **feat: gate 让权(gate-yield)——删除插件层一切 auto-decline**。任何 turn 撞 gate → **pin**(`session.pinGate` 取消 self-default 计时器)+ surface(`openGate` + push gate 帧),由 Claude/用户 `codex_answer`。删除看门狗 tier-1 gate-kill、`spawn` 的 decline 闭包、`rejectOpenGates` 方法(零调用者)。唯一自主不 gate = codex 原生 `approval_policy:"never"`。
- **feat: 蒸馏累积器上移到 handle(两存储 + per-turn arm)**。`liveAccumulator`(arm 清)/`lastFinalizedSnapshot`(仅 `TURN_COMPLETED` 替换)分离——re-arm 不毁前快照(两存储不丢);ring buffer 对**所有** turn(含蒸馏)持续喂入(`codex_poll` 可 peek)。
- **feat: 优雅回收(reapMode)+ reap 前落盘**。`reapMode` after-completion(默认)完成后回收、**独立于 `IDLE_REAP`**;until-stop(`keep_alive`)保活至 `codex_stop`。回收前对未 `codex_await` 收取的句柄把蒸馏快照落 registry(`upsertSnapshot`/`getSnapshot`,按 thread_id),`codex_resume(thread_id)` 拿回。完成/超时/死亡帧按 `(handle,turnId)` 去重(三源恰一帧);death-backstop interrupt 2s 有界。
- **SEAM-5:看门狗 tier-2 runaway 豁免从 `keepAlive` 改绑 `distillTurn`∪`gatedPinned`**。`keep_alive` 现只管 idle-reap;一个 keep_alive 句柄的长无人照看**原始** turn 不再豁免。
- **feat: `MAX_HANDLES` 默认 8→1024**(代码常量 + `plugin.json.userConfig.MAX_HANDLES.default` 生产真源两处)。after-completion 优雅回收兜底、`keep_alive` 只受 1024 硬上界。
- **docs: SKILL / ARCHITECTURE / ROADMAP / BACKLOG 同步**(§3 工具表 codex_spawn/codex_await、§4 三类 push 帧、§5 gate-yield + reclaim、§6 1024;3 条真机 billed follow-up 记 BACKLOG §C)。

## 2026-07-11 — codex 主动发声(带正文 push + 问答解锁)+ 可靠性翻转

设计经多轮对抗 + 合并态复审 + 最优性反思收敛([ADR-0001](../../docs/decisions/0001-channel-push-reliability.md) + [active-messaging spec](../../claude-remote-3rd/docs/spec/2026-07-10-codex-active-messaging.md)),subagent-driven 实现,每阶段独立对抗复审。commit 549f804/b6144b8/3db2afb/eabbe6d/3c28c02/e93346b。

- **可靠性模型翻转(ADR-0001,仓库级)**:channel push 在内联直驱 + patched + 已连接下是**可靠的主交付通道**(用户总是给 claude 打 channel 补丁、能力常驻;MCP notification 走 stdio pipe 背压不丢)。撤回旧叙事「push 永远是加速层 / 非可靠通道 / 规避 at-most-once 丢失 / 双投去重」——ring buffer / poll 的定位改为「服务非 push 消费者(delegate / driver 子代理 / 断连)+ 架构墙(子代理路由)」,不是「怕 push 丢」的权威兜底。
- **feat: push 带正文 + 触发点下沉 per-agentMessage(mid-turn)**。push 触发从「仅 turn 完成 / gate」下沉到**每条 `agentMessage` 完成即 push**,codex 边干活边说的每句话实时进 main。`PUSH_BODY`(默认 on)控是否带正文、`PUSH_BODY_MAX`(默认 2048B)截断 + 尾注;meta 全 `String()` 化(wire 正确性,CC 通知 schema 要 record(string,string))。push 送达推进 handle `deliveredSeq`、随后 poll **不重投**(修正双投),截断者例外(留 poll 补全)。$0 独立 oracle(CC 真通知 zod schema)验 wire。
- **feat: `push_filter` 谓词(per-handle)**:`all`(每条 agentMessage 都推,旁观全程)/ `tagged`(默认,只推带 sentinel `⟦to-claude⟧` 的,trim 后 exact-prefix)/ `gated-only`(仅 gate)。取代 v3「两模式」;默认 `tagged` 安静兜底,不让升级用户静默突变为狂刷。sentinel 约定写 `base_instructions`,是**软约定**(可靠性依模型遵守,砍掉 relay 硬工具的唯一降级点)。
- **feat: request_user_input 零牺牲解锁问答**。经 `codex_start({config:{"features.default_mode_request_user_input":true}})` 开 `DefaultModeRequestUserInput` feature,使 **Default(execute)模式**直接支持 codex 主动结构化提问——**保留全部 execute 干活能力**(apply_patch/exec 在 Default/Plan 都无 mode 硬门)。纯 config 点分键透传,无需改插件代码。billed 真机坐实「问答与改文件/跑命令并存」。
- **模型面新参**:`codex_start`/`codex_resume` 的 `push_body`/`push_filter`(既有 `push` 语义更新:不再是「never the codex body」,而是「push 带什么由 push_body/push_filter 控」)。
- **砍掉 message-tool relay MCP server(v2/v3 曾设计)**:被「复用 codex 原生 agentMessage mid-turn push + request_user_input + sentinel」取代,零新增传输/路由/孤儿进程(反思 + 真码核验坐实)。完整设计上下文存档于 spec §3 供未来重估。

## 2026-07-10 — server push + durable registry + 收口

设计经 3 轮对抗复审闭环([spec](../../claude-remote-3rd/docs/spec/2026-07-10-codex-subagent-push-registry.md) / [plan](../../claude-remote-3rd/docs/plans/2026-07-10-codex-subagent-push-registry-plan.md)),subagent-driven 实现,每阶段独立对抗任务复审。

- **feat: server-initiated push nudges**(仅主会话内联直驱、per-handle opt-in、`codex_delegate` 强制关)。撞 gate / turn 完成时经 `notifications/claude/channel` 发**唤醒-nudge**(不搬 codex 正文,payload 仍由 poll 交付);best-effort,无 `--dangerously-load-development-channels server:codex` flag 时静默 no-op、退化纯 poll。notify 是 post-connect 可写 seam;debounce 按 gate 身份。$0 独立 oracle(真 McpServer + 捕获帧,Tier 19)。真机 nudge 归属(P-D0)为待验收项。`PUSH_NUDGES` userConfig(默认 on)。
- **feat: durable label→thread registry**。`codex_resume(label)` 按 caller 自定 label 重挂,免记 thread_id、跨会话续命。per-sid 文件(`codex-thread-registry-<sid>.json`,内存 Map 权威 + temp+rename 原子写)→ 零跨进程写竞争、无锁;跨 sid 扫描 + 歧义按 distinct thread 判(同一 thread 多引用不算歧义);保留期与 host 存活解耦(不进 orphan sweep)。`codex_resume` param 增 `label`/`owner_sid`,`thread_id` 变可选(两者至少其一)。
- **refactor: 抽 `mcp/_build-server.mjs`**(DI sdk/zod)纳入 drift-guard(vendored 9→10),消除 server 构造层双改漂移面。
- **test: billed 探针 `probe-resume-edges.mjs`**。实测:unknown/malformed thread_id → fail-loud;`session_id`+`rollout_path` 真机均填(`session_id===thread_id`);gate-replay-on-resume inconclusive。
- **收口:** driver tool-scope 前缀 **2026-07-10 活会话确证** `mcp__plugin_codex-subagent_codex__codex_*`(保持 inherit-all,收窄块随时可用)+ 回退条款;Windows 姿态改「按需可加」;REVIEW.md 归档 `docs/archive/` + banner(findings 全交付);新建 ARCHITECTURE.md + 本 CHANGELOG。
- **真机验收(2026-07-10):** push 端到端**活确认**(两向)——① 真插件 + channel-patched claude(无需 flag),真 codex turn 完成 emit nudge、**CC 渲染进驱动会话上下文**;② **B1 子代理归属**:codex-driver 子代理的 handle(`codex_3`)的 turn-completed nudge 落**顶层主会话**、子代理自己收不到(`saw_nudge_in_my_subagent_context=no`)——决定性坐实"push 仅内联直驱有效、driver/delegate 不受益"。另 billed `probe-push-emit.mjs` 证真 stdio server emit 路径。
- **feat: `push` 参暴露(M-1)**:`codex_start`/`codex_resume` 加可选 boolean `push`,模型可 per-handle 开关 nudge(覆盖 `PUSH_NUDGES` 全局默认;delegate 仍强制关);让 driver 子代理能 `push:false` 关掉落顶层、对己无用的 nudge。
- **fix: runtime 选择改经共享 `scripts/run-js.sh` 探测包装**(采纳自 intercom)。原 `.mcp.json` command + `hooks.json` 两钩子(`ensure-deps`/`sweep-orphans`)裸用 `${user_config.RUNTIME}`——**CC 展开 hooks command 里的 `${user_config.X}` 时不回落 default**,插件重装/未设 RUNTIME 时 command 报 `"RUNTIME" isn't set`、两 SessionStart 钩子静默全废(同 intercom 已修的真机根因;mcp command 侧虽回落 default 但 node-only 机器仍挂)。改为 `bash run-js.sh <入口>`:按 `$CC_PLUGIN_RUNTIME`(跨插件共享 override)→ `$CLAUDE_PLUGIN_OPTION_RUNTIME`(经非空+`command -v` 校验)→ 探测 bun→node→`exec`。run-js.sh 与 intercom 逐字节相同(仓库级 `run-js-sync` drift 测试守住);`.mcp.json` env 补 `CLAUDE_PLUGIN_OPTION_RUNTIME`。codex MCP 经 run-js.sh 握手实测 OK。**范围外(记录以免误读)**:vendoring 源 `claude-remote-3rd/codex-broker/.mcp.json` 仍 hard-bun——它是 project-scoped dev MCP(非 marketplace 插件、无 hooks、无 userConfig、无重装重置),**不含** hooks 侧致命 trap,只有「node-only dev 机器起不来」的轻侧 facet;不套 run-js.sh(它非插件、走 project-relative 路径,套了会破坏 `plugins/*/scripts/run-js.sh` byte-identical 不变量),node-only dev 机需手动改。

## 2026-07-07 — §5:身份感知直驱 + 三张委派面

- **feat: `codex_start` 身份/能力面**(`base_instructions`/`developer_instructions`/`personality`/`permissions`/`model_provider`/`service_tier`/`config` + `thread_options` 逃生舱 + 合并态校验)。修一个 shipped 的 `sandbox` no-op(thread 级 `sandbox` 枚举,非 turn 级 `sandboxPolicy`)。
- **feat: `codex_list`**(观测 + abort 恢复)、`codex_delegate`(server 侧阻塞一次性)、`codex_resume`(按 thread_id 耐久 reattach)、`codex-driver` 子代理(上下文隔离)。工具 6→9。
- **feat: 阻塞/keep-alive 原语**(`waitForIdle`、watchdog 豁免、idle-GC)。
- billed E2E 验证(identity 透传 / delegate / resume 保上下文)。

## 2026-07-06 — 外部审查加固

- **P1** 进程组回收(`detached` + `kill(-pid)`,连孙进程)。**P2** SIGKILL 窗口 pidfile + SessionStart `sweep-orphans`。**P3/P6** stale-handle 看门狗(四层)+ auth precheck TTL + codex-not-on-PATH 清晰错误。**P4** 容量旋钮 userConfig + `near-cap` 事前提示。审查意见见 [`docs/archive/REVIEW.md`](docs/archive/REVIEW.md)(已全部兑现)。

## 2026-07-04 — 第四张面 + marketplace 打包

- **feat: MCP-server 面**(ADR-034):Claude Code 按会话 spawn,`codex_start/send/poll/answer/interrupt/stop` 驱动私有 task-scoped 可 steer 的 codex subagent。直驱 CodexSession(非 bus/relationship 轴)。
- **chore: 打包为 marketplace 插件**(vendored 拷贝 + drift-guard + $0 selfcheck)。
