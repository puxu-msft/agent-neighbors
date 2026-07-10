# Spec — codex-subagent:codex→Claude 主动发声(inline 带正文 push + message tool)

- 状态:**Draft v2(2026-07-10)** — brainstorming 定稿 + **两轮对抗复审(可行性 + 文档对账)双双达成共识「可定稿」**(3 BLOCKER + 全部 MAJOR 已采纳并经真 bundle/真 codex 源码独立实证);待用户复审。
- 关联:[ADR-034 codex-mcp-face](../decisions/2026-07-04-codex-mcp-face.md)(**含 2026-07-10 amendment,本 spec 推翻其「push not the codex body」条款,见 §3**)、[§5 driver-face spec](2026-07-07-codex-driver-face.md)、[push+registry spec](2026-07-10-codex-subagent-push-registry.md)(**本 spec 修订其 §2.1/§3,见 §3**)、[插件 ROADMAP](../../../plugins/codex-subagent/ROADMAP.md)。
- 源在 `claude-remote-3rd/codex-broker/src`;`plugins/codex-subagent/` 是 drift-guarded vendored 拷贝。改行为落上游、`sync-core.mjs` 再生成。
- 调研依据:本轮 7 份 subagent 调研 + 2 份对抗复审(逆向 CC 2.1.206 subagent 消息路由 / channel 通知 schema+渲染、codex-channel 现状、codex-core 原生 IO、intercom 总线、SUBAGENT.md 萃取、delegate-vs-subagent 对比、message-tool 技术验证、ma-native ADR 对账)。

## 1. Context / 为什么

第四张面(codex-subagent)当前 codex→Claude 只有**两条被动 PULL 路径**:`codex_poll` 拉取 ring buffer,或 `codex_delegate` 阻塞拉完再返回。上一轮 [push+registry spec](2026-07-10-codex-subagent-push-registry.md) 加了 server-initiated push,但**刻意只发 nudge(「去 poll」信号)、不搬 codex 正文**。结果:main 会话内联直驱一个 codex 时,要么盲目 poll,要么收到 nudge 再多走一道 poll 才看到内容——**codex 无法「主动对 Claude 说一句话」**。

用户意图:让 main 会话与一个常驻 codex 做**低延迟双向交互**——codex 说话能**直接把正文**送达 main 上下文(不必二次 poll),且 codex 模型能在自己觉得需要时**主动**向 Claude 发声(而非只在 turn 边界被动被观察)。

**本轮范围收窄**(用户 2026-07-10 决策):只做**通道 ①(channel 式 inline)+ message tool 新原语**,二者都在 codex-subagent 的 **per-session MCP 面**内(零 Redis、private-per-session,不越 ADR-034 拓扑边界)。**通道 ②(codex 作独立 intercom peer)、通道 ③(codex-driver 子代理增强)本轮推迟**,理由与保留的设计上下文见 §3。

**关键既定边界**(调研已确证,非本 spec 可动):push 只对**主会话内联直驱**有效——一进程一 stdout 绑会话顶层,Task 子代理无独立传输,故 push 落顶层、子代理收不到(ADR-034 2026-07-10 amendment / ROADMAP / ARCHITECTURE §4 已 live-confirmed:P-D0 真机 + B1 子代理路由)。本 spec 一切「主动发声」均以**内联直驱**为适用面。

## 2. 目标 / 验收标准

### 2.0 统一不变量(本轮设计的地基)

**所有 codex→Claude 的内容——无论 codex 的 turn assistant 正文,还是 codex 经 message tool 主动发的话——都先落进 handle 的 ring buffer,`codex_poll` 是唯一权威交付通道。`notifications/claude/channel` push 永远只是「加速副本」,丢了不丢内容(poll 仍可取回)。**

这条不变量是对上一轮 push+registry spec「push=nudge/poll=payload」的**推广**而非破坏:那一轮 push 不带内容,自然满足;本轮 push 顺带带内容,但**内容的权威来源仍是 buffer+poll**。它同时消解对抗复审的 BLOCKER-1(见 §2.3:message tool 内容也进 buffer,不再是无兜底特例)。

### 2.1 push 带正文(默认带,可配置)

- **push 默认携带 codex 正文**(`EVENT.MESSAGE` 的完整 assistant 文本),使内联 main 无需二次 poll 即见内容。**可经插件配置 `PUSH_BODY`(默认 `true`)切回 nudge-only**(`false` 退化为 push+registry 的 nudge 语义)。
- **buffer+poll 权威不变**(§2.0):`EVENT.MESSAGE` 照常入 ring buffer,`codex_poll` 完整取到。push 带的正文是 best-effort 加速副本。
- **push 不是去重、是对账(seq 语义,修正 BLOCKER-2)**:CC 收到 `notifications/claude/channel` 后**没有任何基于 meta 的去重**(真 bundle 实证,CC 2.1.205/2.1.206 shape 稳定:meta 仅用于遥测计数 + 渲染成 `<channel key="val">` XML 属性;通知 params schema 形状 = `{content:string, meta:record(string,string).optional}`,在 `setNotificationHandler` 注册点处校验——以 shape + 注册点定位,不 pin build-specific 的 minified 标识符/版本号,防漂移)。因此:
  - push 正文与后续 poll 正文**都会进上下文——双投客观存在,无法在 CC 层机械消除**。本 spec 不宣称「消除双投」;而是让两者携**同一 handle 级 `seq`**(单调消息序号),使**驱动方(Claude 模型)在读自己上下文时能认知层面对账**「这条 seq 已由 push 见过、poll 的重复只是权威确认」。这套约定须在驱动 prompt/工具描述里**显式教给模型**,否则不自发对账。
  - **meta 一切值必须 string 化**(硬约束):`seq` 及任何 meta 字段发送前 `String(...)`。发数字 → CC zod `record(string,string)` parse 失败 → **整条通知连正文被静默丢弃**(通知无响应、发送侧 `.catch` 不触发)、只能靠 poll 兜回——这是会真机翻车的具体 bug,故设为发送侧不可违约束。
- **push body 大小上限**(新增,防 context 炸弹):push 的 `content` 截断到 `PUSH_BODY_MAX`(插件选项,默认如 2KB)+ 尾注「…(truncated, codex_poll for full)」;poll 仍交付全量。nudge 本是紧凑设计,带 body 后须防一条几千 token 的 turn 直灌 main 上下文。
- **AC-body-1(独立 oracle)**:内联直驱、`emitPush=true`、`PUSH_BODY=true` 的 handle,codex 产出 assistant 正文时发一帧 `notifications/claude/channel`,其 `content` 含(截断后)正文、`meta.seq` 为**字符串**。断言用**独立 oracle**:把发出的帧喂 CC 2.1.206 真实通知 zod schema(`Znr`,从 ref bundle 提取)校验通过(证 schema 合规,尤其 meta 全 string),**不**用与发送侧共享假设的 fake transport 自证。
- **AC-body-2**:`PUSH_BODY=false` 时帧退化为 nudge(无正文),与 push+registry spec 语义逐字一致(回归保护)。
- **AC-body-3(对账非去重,换独立属性)**:同一条 codex 正文经 push 与 poll 各出现一次,两处 `seq` 相等**且均为字符串**;ring buffer 不因 push 而提前清除(§2.0 权威性)。注:本 AC 只验「seq 一致 + buffer 不被 push 削弱」,**不**验「去重达成」(去重不存在,见上);seq 一致由独立读 buffer 记录 vs push 帧比对,不由单测两端同一计数器自证([[self-consistent-needs-independent-oracle]])。

### 2.2 两种运行模式(every-turn / gate+message)

驱动方经 `codex_start` 的 `push_mode` 参数(或插件默认)选一:

- **every-turn 模式**:codex **每个 turn 完成**就把该 turn 的 assistant 正文推给 Claude(`TURN_COMPLETED` + `EVENT.MESSAGE` 触发),Claude 自行决定要不要接话。被动、全量、简单——适合「让 Claude 旁观 codex 全程、随时可插话」。
- **gate+message 模式**:push 只在 **gate(需审批)** 时触发;codex 正文的主动送达改由 **message tool**(§2.3)承担——codex 模型想说话时**主动调**。按需、由 codex 决定发声时机——适合「codex 自主干活、只在要审批或有事要报时打扰 Claude」。
- **AC-mode-1**:`push_mode=every-turn` 时每 `TURN_COMPLETED` 触发一次正文 push;`push_mode=gate+message` 时 `TURN_COMPLETED` **不**触发正文 push(只 gate 触发),正文靠 message tool 到达。
- **AC-mode-2**:两模式下 gate 触发的 push 行为一致(gate 始终推 nudge,**gate push 恒不带 body**——gate 无 assistant 正文,见 §2.4 真值表)。

### 2.3 message tool 新原语(codex 主动调用发声)

给 codex worker 注入一个自定义 MCP server,暴露一个 `message`(暂名)工具,codex 模型在自己 turn 内主动调用它向 Claude 发声。**技术已验证成立(零协议改动)**:

- **注入机制**:`codex_start` 经既有 `config` 透传(`buildThreadOptions` verbatim 透传 config,`manager.mjs:793`),用**点分键** `mcp_servers.<name>` **合并**注入(意图:不整表覆盖用户全局 servers),形如 `{ command, args, env, default_tools_approval_mode: "approve" }`。
- **免 gate(关键坑)**:必设 `default_tools_approval_mode: "approve"`,否则无 annotations 的自定义工具默认要审批(codex `mcp_tool_call.rs` open-world-hint 默认 true)。与 `approval_policy` 解耦,最干净的免 gate 路径。
- **handler(双写:buffer + push,修正 BLOCKER-1)**:插件起一个 stdio MCP server 子进程(或进程内 server)暴露 `message` 工具;codex 调用 = 标准 `tools/call` 打到该 server;handler 取 `arguments` → **(1) 合成一条 buffered event 写进对应 handle 的 ring buffer(poll 权威兜底,§2.0);(2) 经 push seam(`notify`)加速中继给 main(受 `PUSH_BODY`/flag 约束,失败即静默丢——poll 仍兜底)**;→ 返回合法 MCP `CallToolResult`(`{content:[...]}`)回喂 codex。**message tool 内容不再是无兜底特例。**
- **PUSH_BODY / per-handle push 与 message tool 的关系(修正 MAJOR)**:message tool 的 payload **始终写 buffer**(不受任何旋钮约束——那是它的本职);其 **push 加速**受 `PUSH_BODY` 与 per-handle `push` 约束(与 turn body push 同规则)。即 `PUSH_BODY=false` 或 `push=false` 时,message 内容仍到达(经 poll),只是不走 push 加速。
- **handler 永不因 relay-drop 而 fail**(never-swallow 的显式例外):relay/参数异常时 handler 仍返回 ok 的 `CallToolResult`(镜像 push best-effort),绝不把 codex 的 turn 打错 derail codex;异常仅 warn(注释说明为何吞)。
- **刷屏防护**(新增,防 context 灌爆):message tool 加 **per-turn 调用 cap + 单条 size 上限**(复用/对齐 §2.1 `PUSH_BODY_MAX`);超 cap 的调用仍写 buffer 但不再 push 加速(**溢出的 push 是丢弃还是合并成一条,留 plan 决策**),返回给 codex 一个「已收、勿刷」提示。
- **工具命名**:codex 可能加 server 前缀(`prefix_mcp_tool_names`),模型看到的可能是 `<name>__message`,prompt/命名需据此。
- **AC-msg-1(真机冒烟 gate,扩容)**:codex_start 注入 relay server 后,codex 模型调 `message` → 插件 handler 收到参数。真机须验:(i) server 被拉起、`tools/list` 到达插件进程、一次 `tools/call` 携参抵达 handler;**(ii) 注入的 relay server 与用户既有全局 `mcp_servers` 共存**(证「点分键合并」而非整表覆盖——否则静默抹掉用户全局 servers 是破坏性副作用);**(iii) `codex_stop`/断连后 relay server 被回收**(relay 是 ADR-034 进程模型的第三类进程,须纳入 process-group/orphan-sweep,不留孤儿)。
- **AC-msg-2**:handler 收到的内容(a)进 ring buffer 可被 poll 取到;(b)`PUSH_BODY=true`+flag 时经 `notifications/claude/channel` 加速到达 main(与 §2.1 同 seam、同 string-meta/seq/截断规则)。
- **AC-msg-3**:`default_tools_approval_mode:"approve"` 下 codex 调用不触发 approval gate(对照:不设时触发)。

### 2.4 四旋钮组合真值表(修正 MAJOR:消除未定义组合)

现有两旋钮 + 本轮两旋钮的正交语义:

| 旋钮 | 层级 | 语义 |
|---|---|---|
| `PUSH_NUDGES`(既有) | 插件全局默认 | 是否启用 push(总开关) |
| per-handle `push`(既有) | handle | 覆盖全局,该 handle 是否 push(`codex_delegate` 恒 false) |
| `PUSH_BODY`(新) | 插件 | push 时**是否带 body**(仅约束含 body 的 push) |
| `push_mode`(新) | handle | **何时**触发 push:`every-turn` / `gate+message` |

关键组合钉死:

| 触发源 | 带 body? | 受 PUSH_BODY? | buffer 兜底? |
|---|---|---|---|
| turn-completed(every-turn 模式) | 是(截断) | 是(false→nudge) | 是(`EVENT.MESSAGE`) |
| turn-completed(gate+message 模式) | **不推**(该模式 turn 不 push) | N/A(无 push) | 是(仍入 buffer,靠 poll) |
| gate(两模式) | **恒否**(gate 无 assistant body) | 否(与 body 无关) | 是(gate 事件入 buffer) |
| message tool(codex 主动) | 是(截断) | push 加速受 PUSH_BODY;**buffer 写入不受任何旋钮** | 是(§2.3 双写) |

注:`gate+message 模式 + PUSH_BODY=true` 下 PUSH_BODY 对 turn 无作用(该模式 turn 不 push),仅对 message-tool 的 push 加速有效——非 dead combination,已在表中定义。`push=false` 关掉该 handle 一切 push 加速(含 message tool 的 push),但**内容仍经 poll 到达**(§2.0)。

### 2.5 生命周期与预授权

- **常驻 handle**:内联交互用 `keep_alive:true` handle,豁免 watchdog idle-reap(`codex_send` 已是「向常驻 handle 异步注入」原语)。
- **gate 兜底不豁免 keep_alive**(现有 `handle.mjs` 行为):常驻 handle 无人照看时撞 gate,watchdog 15min 后 reject+interrupt。→ 交互场景**预授权**(`approval_policy:never`+紧 sandbox)避免 gate,或保证 main 及时 answer。
- **seq 单 handle 生命周期内单调**:`seq` 在 handle 构造归零,`codex_resume` 造新 handle 则重置;对账只在单 handle 内有效(跨 resume 不保证),spec 显式声明此边界(可接受:对账是同一交互会话内的认知辅助)。
- **AC-life-1**:keep_alive 常驻 handle 在 message-tool 模式下可长期等待 codex 主动发声而不被 idle-reap。

## 3. 修订既有决策(overturn-with-rationale)+ 推迟项

本 spec **推翻两处已决决策**(定稿前的显式冲突声明,非仅实施后回写):

1. **push+registry spec §3 第 42 行「push 搬运 codex 正文 —— 否」** + **§2.1「push=nudge、无 codex 正文」**。
2. **ADR-034 2026-07-10 amendment 的「emits wake-nudges, **not the codex body** — poll still carries the payload」条款**(补充复审发现的漏声明:本 spec 让 push 带 body,直接推翻此条)。

当时三点反对与调和:

| 当时反对 | 调和 |
|---|---|
| **与 poll 双投** | 不消除双投(CC 不去重,§2.1);改为 push 与 poll 携同 `seq`,poll 权威、push 预览,驱动方**认知对账**不重复行动。双投从「缺陷」变为「有序冗余」。 |
| **污染上下文** | 内联直驱下 codex 正文进 main 上下文**正是意图**;`PUSH_BODY=false` 尊重反例;`PUSH_BODY_MAX` 截断防炸。 |
| **踩 channel at-most-once 丢失** | buffer+poll **仍是唯一权威**(§2.0),push/message 丢失不丢内容。push 是加速层不变——只是现在顺带带正文,且 message tool 也双写 buffer(不留无兜底缺口)。 |

其余 record-not-adopted:

- **push 正文「总是带」(不可配置)** — 否;保留 `PUSH_BODY` 尊重 nudge-only 场景。
- **message tool 走进程内 server vs stdio 子进程** — 留 plan 决策(两者 codex 都当标准 MCP client,handler 面一致;stdio 更隔离、进程内更省启动)。
- **通道 ②(codex 作独立 intercom peer)** — 本轮推迟。**大半已由 codex-broker 现存 intercom-peer 面实现**(`src/bus/intercom.mjs` 合成 sid `codex-<ulid>`/别名/beat<45s/inbox;broker/README 层多 parent);未来做时**复用该 daemon**、不往零-Redis MCP 面塞(ADR-034 拓扑边界)。http 面身份路由对齐 MA 线 S4/S5(自铸 token,不依赖 CC 注入 sid)。
- **通道 ③(codex-driver 子代理增强:长轮询 + SendMessage 双向 + 后台并发)** — 本轮推迟。子代理收 codex 只能长轮询(CC 墙:外部进程写不进 subagent 的 `pendingMessages`,逆向 CC 2.1.206 确证);driver↔main 经内置 `SendMessage` 双向;2.1.206 Task 默认后台使多 codex 并发可行。基座 `codex-driver.md` 已存在,增强留后续。
- **独立常驻 daemon(stdio+http)** — 随 ② 一起推迟。

## 4. 约束与既定边界(设计前提,非可动项)

1. **适用面仅内联直驱**:push / message-tool 中继都落会话顶层,子代理 / delegate 不受益(ADR-034 amendment / ROADMAP,B1+P-D0 live)。
2. **channel 通道脆弱**:push 依赖 CC `--dangerously-load-development-channels` flag,CC 自更会抹掉使 push 退化 no-op([[channels-always-available-patched]])。→ **§2.0 统一不变量(buffer+poll 权威)是硬要求**,push/message 的 push 加速永远可失效、必须有 poll 兜底。
3. **gate 兜底不豁免 keep_alive**:见 §2.5,交互场景须预授权或及时 answer。
4. **message tool server 生命周期 unproven**:codex 侧 MCP server 子进程的拉起时机/复用/与 worker 生命周期绑定未逐行证实——**AC-msg-1(i)(ii)(iii) 真机冒烟是 P3 gate**,先验 server 被拉起+调用抵达 handler+与全局 servers 共存+可回收,再谈其余。
5. **meta 全 string**:一切 `notifications/claude/channel` 的 meta 值发送前 String 化(§2.1,CC zod 硬约束,发数字丢整帧)。
6. **双驱动骨架都保留**(delegate + driver 互补,不在本轮改):`codex_delegate`(预授权一次性、同 turn 同步返回、零额外 Claude 成本、非交互)+ `codex-driver` subagent(交互 steer/答 gate、后台并发)——对比裁决证明二者各有唯一能力,均不动。

## 5. 分阶段与收尾

- **P1 — push 带正文 + seq(string)对账 + PUSH_BODY 开关 + 大小截断**(§2.1):最贴现有 push 雏形。独立 oracle(CC 真 zod schema)验帧。independent,先行。
- **P2 — push_mode 两模式**(§2.2):依赖 P1 的 push 通道;every-turn 是 P1 直接产物,gate+message 依赖 P3。
- **P3 — message tool 新原语**(§2.3):独立技术块(config 合并注入 + relay server + handler 双写 + orphan 回收 + 刷屏防护)。**AC-msg-1(i)(ii)(iii) 真机冒烟 gate** 先过,再接 P2 的 gate+message 模式。
- **收尾回写(completion-updates-docs,补充复审清单)**:
  - push+registry spec §2.1/§3 + **true-up 其状态行 item ②(P-D0 已 live-confirmed,状态行仍标待验收=stale)**;**样式为 annotate(加 superseded/amended-by banner 指向本 spec)、保留正文不就地重写**(该 spec 已 Implemented 活文档,遵仓库归档纪律)。
  - **ADR-034 amendment**「not the codex body」条款 amend。
  - **插件 `README.md`**(工具表 + 新 `message` 工具 + `codex_start` 的 `push_mode` + `PUSH_BODY`/`PUSH_BODY_MAX` 选项)。
  - **上游 `codex-broker/README.md`**(MCP 工具面 9→10 工具 + push 带正文)。
  - **`skills/driving-codex-subagent/SKILL.md`**(评估并同步:message 主动发声原语 + push_mode 两模式改变驱动姿态 + 教模型 seq 对账约定)。
  - **`docs/ARCHITECTURE.md` / `CHANGELOG.md` / ROADMAP**。
  - ②③ 入 deferred roadmap 保留设计上下文。

详见配套 plan(待写)。
