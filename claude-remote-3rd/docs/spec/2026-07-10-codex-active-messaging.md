# Spec — codex-subagent:codex→Claude 主动发声(inline 带正文 push + message tool)

- 状态:**Draft(2026-07-10)** — brainstorming 定稿、待对抗复审 + 用户复审。
- 关联:[ADR-034 codex-mcp-face](../decisions/2026-07-04-codex-mcp-face.md)、[§5 driver-face spec](2026-07-07-codex-driver-face.md)、[push+registry spec](2026-07-10-codex-subagent-push-registry.md)(**本 spec 修订其 §2.1/§3 的一条已决决策,见 §3**)、[插件 ROADMAP](../../../plugins/codex-subagent/ROADMAP.md)。
- 源在 `claude-remote-3rd/codex-broker/src`;`plugins/codex-subagent/` 是 drift-guarded vendored 拷贝。改行为落上游、`sync-core.mjs` 再生成。
- 调研依据:本轮 7 份 subagent 调研(逆向 CC 2.1.206 subagent 消息路由、codex-channel 现状、codex-core 原生 IO、intercom 总线、SUBAGENT.md 萃取、delegate-vs-subagent 对比、message-tool 技术验证、ma-native ADR 对账)。

## 1. Context / 为什么

第四张面(codex-subagent)当前 codex→Claude 只有**两条被动 PULL 路径**:`codex_poll` 拉取 ring buffer,或 `codex_delegate` 阻塞拉完再返回。上一轮 [push+registry spec](2026-07-10-codex-subagent-push-registry.md) 加了 server-initiated push,但**刻意只发 nudge(「去 poll」信号)、不搬 codex 正文**(其 §2.1/§3)。结果:main 会话内联直驱一个 codex 时,要么盲目 poll,要么收到 nudge 再多走一道 poll 才看到内容——**codex 无法「主动对 Claude 说一句话」**。

用户意图:让 main 会话与一个常驻 codex 做**低延迟双向交互**——codex 说话能**直接把正文**送达 main 上下文(不必二次 poll),且 codex 模型能在自己觉得需要时**主动**向 Claude 发声(而非只在 turn 边界被动被观察)。

**本轮范围收窄**(用户 2026-07-10 决策):只做**通道 ①(channel 式 inline)+ message tool 新原语**,二者都在 codex-subagent 的 **per-session MCP 面**内(零 Redis、private-per-session,不越 ADR-034 拓扑边界)。**通道 ②(codex 作独立 intercom peer)、通道 ③(codex-driver 子代理增强)本轮推迟**,理由与保留的设计上下文见 §4。

**关键既定边界**(调研已确证,非本 spec 可动):push 只对**主会话内联直驱**有效——一进程一 stdout 绑会话顶层,Task 子代理无独立传输,故 push 落顶层、子代理收不到(push+registry spec §2.1,B1 真机 live-confirmed)。本 spec 的一切「主动发声」均以**内联直驱**为适用面。

## 2. 目标 / 验收标准

### 2.1 push 带正文(默认带,可配置)

- **push 默认携带 codex 正文**(`EVENT.MESSAGE` 的完整 assistant 文本),使内联 main 无需二次 poll 即见内容。**可经插件配置切回 nudge-only**(`PUSH_BODY` 选项,默认 `true`;设 `false` 退化为 push+registry spec 的 nudge 语义)。
- **poll 仍是唯一权威交付**:ring buffer 照常缓冲 `EVENT.MESSAGE`,`codex_poll` 仍能完整取到。push 带的正文是 **best-effort 加速副本**,不是权威通道。
- **去重(消除「双投」)**:每条 push 正文带一个单调 `seq`(handle 级消息序号);`codex_poll` 交付时标注同一 `seq`,驱动方(或 CC 渲染层)可据 `seq` 识别「这条已由 push 见过」。契约上:push 与 poll 可能各投一次同 `seq` 消息,**约定 poll 为权威、push 为预览**,seq 使双方可对账不重复行动。
- **AC-body-1**:内联直驱、`emitPush=true`、`PUSH_BODY=true` 的 handle,codex 产出一条 assistant 正文时,`notifications/claude/channel` 帧的 `content` 含该正文 + `meta.seq`;$0 用真 McpServer + 捕获帧 fake transport 断言帧含正文与 seq。
- **AC-body-2**:`PUSH_BODY=false` 时帧退化为 nudge(无正文),与 push+registry spec 语义逐字一致(回归保护)。
- **AC-body-3**:同一条 codex 正文经 push 与后续 poll 各出现一次时,两处 `seq` 相等(对账依据);ring buffer 不因 push 而提前清除(poll 权威性不被 push 削弱)。

### 2.2 两种运行模式(every-turn / gate+message)

驱动方经 `codex_start` 的 `push_mode` 参数(或插件默认)选一:

- **every-turn 模式**:codex **每个 turn 完成**就把该 turn 的 assistant 正文推给 Claude(`EVENT.MESSAGE` + `turn-completed` 触发),Claude 自行决定要不要接话。被动、全量、简单——适合「让 Claude 旁观 codex 全程、随时可插话」。
- **gate+message 模式**:push 只在 **gate(需审批)** 时触发;codex 正文的主动送达改由 **message tool**(§2.3)承担——codex 模型想说话时**主动调**。按需、由 codex 决定发声时机——适合「codex 自主干活、只在要审批或有事要报时打扰 Claude」。
- **AC-mode-1**:`push_mode=every-turn` 时,每 `TURN_COMPLETED` 触发一次正文 push;`push_mode=gate+message` 时,`TURN_COMPLETED` **不**触发正文 push(只 gate 触发),正文靠 message tool 到达。
- **AC-mode-2**:两模式下 gate 触发的 push 行为一致(gate 始终推)。

### 2.3 message tool 新原语(codex 主动调用发声)

给 codex worker 注入一个自定义 MCP server,暴露一个 `message`(暂名)工具,codex 模型在自己 turn 内主动调用它向 Claude 发声;handler 在插件侧把内容经 push seam 中继到 main 上下文。**技术已验证成立(零协议改动)**:

- **注入机制**:`codex_start` 经既有 `config` 透传(`buildThreadOptions` 已支持,`manager.mjs:794`),用**点分键** `mcp_servers.<name>` **合并**注入(不整表覆盖用户全局 servers),形如 `{ command, args, env, default_tools_approval_mode: "approve" }`。
- **免 gate(关键坑)**:必设 `default_tools_approval_mode: "approve"`,否则无 annotations 的自定义工具默认要审批(codex `mcp_tool_call.rs` 的 open-world-hint 默认 true)。该配置与 `approval_policy` 解耦,是最干净的免 gate 路径。
- **handler**:插件起一个 stdio MCP server 子进程(或进程内 server)暴露 `message` 工具;codex 调用 = 标准 `tools/call` 打到该 server;handler 取 `arguments`(codex 给的任意 JSON)→ 经 push seam(`notify`)中继给 Claude → 返回合法 MCP `CallToolResult`(`{content:[...]}`)回喂 codex 模型。
- **工具命名**:codex 可能给工具加 server 前缀(`prefix_mcp_tool_names`),模型看到的可能是 `<name>__message`,prompt/命名需据此。
- **AC-msg-1**:codex_start 注入 relay MCP server 后,codex 模型调 `message` 工具 → 插件 handler 收到调用参数(真机冒烟:server 被拉起、`tools/list` 到达插件进程、一次 `tools/call` 携带参数抵达 handler)。
- **AC-msg-2**:handler 收到的内容经 `notifications/claude/channel` 中继到 main 上下文(与 §2.1 同 seam,复用去重/权威语义)。
- **AC-msg-3**:`default_tools_approval_mode:"approve"` 下 codex 调用不触发 approval gate(对照:不设时会触发)。

### 2.4 生命周期与预授权

- **常驻 handle**:内联交互场景用 `keep_alive:true` handle,豁免 watchdog idle-reap(现有 `codex_send` 已是「向常驻 handle 异步注入」原语)。
- **gate 兜底不豁免 keep_alive**(现有 `handle.mjs` 行为):常驻 handle 若无人照看时撞 gate,watchdog 15min 后 reject+interrupt。→ 交互场景**预授权**(`approval_policy:never` + 紧 sandbox)避免 gate,或保证 main 及时 answer。
- **AC-life-1**:keep_alive 常驻 handle 在 message-tool 模式下可长期等待 codex 主动发声而不被 idle-reap。

## 3. 修订既有决策(record-not-adopted 的反向:overturn-with-rationale)

本 spec **推翻** [push+registry spec](2026-07-10-codex-subagent-push-registry.md) §3 第 42 行「push 搬运 codex 正文 —— 否」这一决策。当时三点反对与本轮调和:

| 当时反对 | 调和 |
|---|---|
| **与 poll 双投** | 引入 handle 级 `seq`(§2.1):push 与 poll 各投同 `seq`,约定 poll 权威、push 预览,双方可对账不重复行动。双投从「缺陷」变为「有序冗余」。 |
| **污染上下文** | 内联直驱场景下,codex 正文进入 main 上下文**正是意图**(用户明确要低延迟交互)。且可经 `PUSH_BODY=false` 切回 nudge-only,尊重不想要正文的场景。 |
| **踩 channel at-most-once 丢失** | poll + ring buffer **仍是唯一权威交付**(§2.1),push 丢失不丢内容(下次 poll 仍在)。push 是加速层、非可靠通道——这条约束不变,只是 push 现在顺带带正文。 |

**同时修订** push+registry spec §2.1「push = nudge、无 codex 正文」为「push 默认带正文、可配置切 nudge」。二者需在实施收尾时**回写** push+registry spec + ADR-034 amendment(completion-updates-docs)。

其余 record-not-adopted:

- **push 正文「总是带」(不可配置)** — 否;保留 `PUSH_BODY` 开关尊重 nudge-only 场景(如带宽敏感 / 只要信号)。
- **message tool 走进程内 server 而非 stdio 子进程** — 待实施期定;两者 codex 都当标准 MCP client,handler 面一致。stdio 子进程更隔离、进程内更省启动——留 plan 决策。
- **通道 ②(codex 作独立 intercom peer)** — 本轮推迟。**大半已由 codex-broker 现存 intercom-peer 面实现**(`src/bus/intercom.mjs` 合成 sid `codex-<ulid>`/别名/beat<45s/inbox/多 parent);未来做时应**复用该 daemon**、不往零-Redis MCP 面塞(ADR-034 拓扑边界)。http 面身份路由可对齐 MA 线 S4/S5(自铸 token,不依赖 CC 注入 sid)。
- **通道 ③(codex-driver 子代理增强:长轮询 + SendMessage 双向 + 后台并发)** — 本轮推迟。子代理收 codex 只能长轮询(CC 墙:外部进程写不进 subagent 的 `pendingMessages`,逆向 CC 2.1.206 确证);driver↔main 经内置 `SendMessage` 双向(main→driver 走 `pendingMessages` mid-turn 吸收、driver→main 走会话队列 turn 粒度);2.1.206 Task 默认后台使多 codex 并发可行。基座 `codex-driver.md` 已存在,增强留后续。
- **独立常驻 daemon(stdio+http)** — 随 ② 一起推迟。

## 4. 约束与既定边界(设计前提,非可动项)

1. **适用面仅内联直驱**:push / message-tool 中继都落会话顶层,子代理 / delegate 不受益(push+registry §2.1,B1 live)。本 spec 一切「主动发声」以内联为准。
2. **channel 通道脆弱**:push 依赖 CC `--dangerously-load-development-channels` flag,CC 自更会抹掉使 push 退化 no-op([[channels-always-available-patched]])。→ poll 权威兜底是**硬要求**,push 永远是加速层。
3. **gate 兜底不豁免 keep_alive**:见 §2.4,交互场景须预授权或及时 answer。
4. **message tool server 生命周期 unproven**:codex 侧 MCP server 子进程的拉起时机 / 复用 / 与 worker 生命周期绑定的细节未逐行证实——**AC-msg-1 的真机冒烟是 gate**,必须先验 server 确被拉起、调用抵达 handler,再谈其余。
5. **双驱动骨架都保留**(delegate + driver 互补,不在本轮改):`codex_delegate`(预授权一次性、同 turn 同步返回、零额外 Claude 成本、非交互)+ `codex-driver` subagent(交互 steer/答 gate、后台并发)——对比裁决证明二者各有唯一能力,均不动。

## 5. 分阶段理由

- **P1 — push 带正文 + seq 去重 + PUSH_BODY 开关**(§2.1):最贴现有 push 雏形,改动最小(notify seam 已在,加正文 + seq + 开关)。independent,先行。
- **P2 — 两种模式 push_mode**(§2.2):依赖 P1 的 push 通道;every-turn 是 P1 直接产物,gate+message 依赖 P3。
- **P3 — message tool 新原语**(§2.3):独立技术块(config 注入 + relay server + handler),**AC-msg-1 真机冒烟 gate** 先过再接 P2 的 gate+message 模式。
- **收尾**:回写 push+registry spec §2.1/§3 + ADR-034 amendment + ARCHITECTURE/CHANGELOG/ROADMAP(completion-updates-docs);②③ 入 deferred roadmap 保留设计上下文。

详见配套 plan(待写)。
