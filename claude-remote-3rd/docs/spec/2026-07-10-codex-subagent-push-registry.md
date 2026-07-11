# Spec — codex-subagent:server-initiated push + durable label→thread registry

> **⚠️ 部分推翻 / amended-by(2026-07-11)。** 本 spec 的 **§2.1「push=nudge、无 codex 正文」** 与 **§3 line 42「push 搬运 codex 正文——否」** 已被 [codex-active-messaging spec](2026-07-10-codex-active-messaging.md) + [ADR-0001 channel-push-reliability](../../../docs/decisions/0001-channel-push-reliability.md) **推翻**:push 现**默认携带 codex 正文**、触发点下沉到 per-agentMessage(mid-turn),channel push 是**可靠主通道**(非「加速层 / at-most-once 会丢」)。当时「规避 at-most-once 丢失 / 双投 / 污染」的顾虑前提(channel 会丢)已被 ADR-0001 否定;双投由投递水位(`deliveredSeq`)去重,污染由 `PUSH_BODY=false` / `PUSH_BODY_MAX` 尊重。**durable label→thread registry(§2.2)与适用面收窄(仅内联直驱)仍有效、未被推翻。** 按仓库归档纪律:**保留正文不就地重写**,仅加本 banner + 就地删除线注解;现状活文档见 [ARCHITECTURE §4](../../../plugins/codex-subagent/docs/ARCHITECTURE.md)。

- 状态:**Implemented(2026-07-10)** — 全部特性落地 + 各阶段独立对抗任务复审。~~两个待验收项:① `codex-driver` tool-scope 收窄的真机验(前缀已确认记录)② push nudge 真机归属(P-D0,需带 dev-channels flag 的活会话)~~ **true-up(2026-07-11):② P-D0 push 真机归属已 LIVE-CONFIRMED**(真插件 + channel-patched claude,内联落顶层 + 子代理归属,见 ROADMAP / ARCHITECTURE §4);① driver tool-scope 前缀亦已 live-confirmed。gate-replay-on-resume 探测 inconclusive(standing follow-up)。里程碑见 [CHANGELOG](../../../plugins/codex-subagent/CHANGELOG.md)。
- 关联:[ADR-034 codex-mcp-face](../decisions/2026-07-04-codex-mcp-face.md)、[§5 spec](2026-07-07-codex-driver-face.md)、[插件 ROADMAP](../../../plugins/codex-subagent/docs/ROADMAP.md)。
- 源在 `claude-remote-3rd/codex-broker/src`;`plugins/codex-subagent/` 是 drift-guarded vendored 拷贝。

## 1. Context / 为什么

codex-subagent(第四张面)已成熟:§5 三张委派面(交互直驱 / codex-driver 子代理 / codex_delegate)完整、selfcheck 三层绿、外部审查短板全交付。本轮补两个 ROADMAP 已列的拓展面 + 一批收口治理,让这张面「最优且最新」:

1. **`codex_poll` 是纯 PULL**:驱动模型必须自己不断 poll 才知道 codex 有没有 gate 待答 / turn 完成。ROADMAP 把「server-initiated push into the conversation」列为 deferred seam(ADR-034「poll 是 port 原生 PULL cadence」)。用户决策做方案 A:codex-subagent 自己的 MCP server 直发 `notifications/claude/channel`(零 Redis,不经 intercom)。
2. **`codex_resume` 只能按 `thread_id`**:caller 必须自己记 thread_id 才能跨 app-server 重启 / 跨会话续线程。ROADMAP 把「durable label→thread registry」列为 ergonomic follow-up。
3. **收口**:driver tool-scope 未收窄(§5 record-not-adopted)、resume 边缘语义未 billed 探、REVIEW.md 未归档、Windows 姿态过硬、缺 ARCHITECTURE/CHANGELOG 常驻活文档。

## 2. 目标 / 验收标准

### 2.1 server-initiated push(nudge 语义)

> **推翻(2026-07-11,见顶部 banner):** 本 §2.1 的「push=nudge、无正文」已被 active-messaging spec 取代——push 现默认带正文、下沉到 per-agentMessage。以下正文保留存档。

- ~~**push = 唤醒-nudge,poll = payload。** push 只推紧凑信号(`{handle, thread_id, reason:gate|turn-completed, gate_id/action_type/prompt}`,**无 codex 正文**),提示驱动方去 `codex_poll`;payload 仍由 poll 结构化交付一次。这天然规避 channel at-most-once 丢失(内容留 ring buffer 直到被 poll)、不与 poll 双投、不污染上下文。~~ (推翻:push 默认带正文;channel 可靠,ADR-0001;双投由 `deliveredSeq` 去重)
- **best-effort、绝不阻断 pull 路径。** notify 经 try/catch(仿 intercom `pushOne`:写 stdout 即 resolve、CC 无补丁静默丢弃、仅断连 reject);失败只 warn;无 `--dangerously-load-development-channels server:codex` flag 时整体静默 no-op、退化纯 poll。
- **适用面收窄(关键)**:MCP server 每会话一进程、一条 stdout 绑会话顶层;Task 子代理与主会话共享同进程、无独立传输 → nudge 必落**会话顶层**。故 push **仅对「主会话内联直驱」有效**;`codex-driver` 子代理(在子代理里 poll,nudge 落顶层收不到)、`codex_delegate`(阻塞不 poll)**都不受益**。→ push 是 **per-handle 显式 opt-in**(`codex_start` 的 `push` 参数,默认 `PUSH_NUDGES` 配置),`codex_delegate` **强制关**,driver 派发默认关。最终适用面由真机判定实验(P-D0)钉死:落顶层→仅内联直驱;落子代理→driver 面也放开;落无处→channel 通道当前 CC 版本已失效、push 降级为纯文档记录。
- **debounce**:按 `gate_id`/`reason` 粒度去重(不按 handle,否则吞掉一 turn 内连续第二个 gate)。
- **AC-push-1**:主会话内联直驱、`emitPush=true` 的 handle,在 gate 待答 / turn 完成时经 `notifications/claude/channel` 发一条 nudge;$0 用真 McpServer(注册 capability)+ 捕获帧 fake transport 断言 JSON-RPC 帧 `method==='notifications/claude/channel'` 且不抛 `assertNotificationCapability`。
- **AC-push-2**:`emitPush=false`(delegate / 默认 driver)时零帧;notify 抛错不影响 buffer/poll;无 flag 时整体 no-op。

### 2.2 durable label→thread registry

- **per-session registry 文件**:每会话只写自己的 `CLAUDE_PLUGIN_DATA/codex-thread-registry-<sid>.json`(仿 `app-server-<sid>.pid` per-sid 范式),行 = `label → {thread_id, session_id, rollout_path, updated_at}`。每进程只写自己那个文件 → 零跨进程写竞争、无需锁、免 stranding;内存 Map 权威 + 整表 temp+rename write-through(单线程 JS 无交错、reader 不撕裂)。
- **保留期与 host 存活解耦**:死会话的 registry 恰是跨会话 durable resume 的宝贵数据,**绝不**按 host 死活 sweep;staleness 仅由 resume-miss / 显式 prune / age-cap 决定。
- **label 按 sid 命名空间**:`codex_resume(label)` 默认解析本 sid 文件;跨会话续用扫所有 `codex-thread-registry-*.json`,多文件命中同 label → 报歧义错(caller 用 `thread_id` 或 `owner_sid` 消歧),绝不静默串线程。
- **AC-reg-1**:`codex_start(label=X)` / `codex_resume(label=X)` 成功后 registry 有 X→thread_id;`codex_resume(label=X)`(不带 thread_id)能解析并重挂。
- **AC-reg-2**:两 sid 各写各文件互不覆盖;同 label 跨 sid 报歧义;miss / resume 报错大声抛;字段口径遵 P-B 真机实测(rollout_path 若真机为 null 则不假装 pre-prune)。

### 2.3 收口

- **AC-收口-1**:`codex-driver.md` tool-scope 收窄为显式 9 个 `mcp__plugin_codex-subagent_codex__codex_*` + 回退条款;真机验 driver 子代理确得 9 工具(否则回退 omit)。
- **AC-收口-2**:codex_resume 边缘(unknown-thread_id、gate-replay-on-resume)+ sessionId/rolloutPath 真机口径 billed 实测,结论入 ADR-034 amendment。
- **AC-收口-3**:REVIEW.md 提交保历史后归档 `docs/archive/`+banner;Windows 姿态改「当前不支持、按需可加」;新建 `docs/ARCHITECTURE.md` + `CHANGELOG.md`;README/ROADMAP/上游 codex-broker README + ADR-034 对账。

## 3. 未采纳 / 推迟(record-not-adopted)

- ~~**push 搬运 codex 正文**(而非 nudge)— 会与 poll 双投、污染上下文、踩 channel at-most-once 丢失;否。~~ **(2026-07-11 推翻,见顶部 banner:push 现默认带正文;顾虑前提「channel at-most-once 会丢」已被 [ADR-0001] 否定,双投由 `deliveredSeq` 去重、污染由 `PUSH_BODY`/`PUSH_BODY_MAX` 尊重。见 [active-messaging spec §2.1](2026-07-10-codex-active-messaging.md)。)**
- **push 经 intercom Redis pump 路由**(用户初始提案)— 推送目标是 server 自己的宿主会话,自发 `claude/channel` 更干净、保零 Redis;仅当目标是别的会话才需要,当前不需要。
- **跨进程文件锁(O_EXCL / withKeyLock)做 registry 互斥** — per-sid 单写者文件绕开跨进程竞争、免 stranding,更优;withKeyLock 仅进程内(intercom `deliver.mjs:20` 自证跨进程无效)。
- **registry 用 SQLite(state/store.mjs)** — 保 codex-subagent 零重依赖;轻量 JSON 足够。
- **容器化沙箱**(§5 记的未来项)— 本轮不做。

## 4. 分阶段理由

见 [plan](../plans/2026-07-10-codex-subagent-push-registry-plan.md)。P-A/P-A.5/P-B 独立先行;P-C(registry)依赖 P-B 的字段口径;P-D 严格 gate 在 P-A.5(防漂移)+ P-D0(真机判定 GO)之后。
