# Spec — codex-subagent:codex→Claude 主动发声(inline 带正文 push + message tool)

- 状态:**Draft v3(2026-07-11)** — brainstorming 定稿 + 两轮对抗复审。**v3 重大整改:翻转可靠性模型**——channel push 是**可靠主通道**(用户总是给 claude 打 channel 补丁、能力常驻),不再基于「channel 会丢」设计兜底/护栏(见 §2.0、§4;撤回 v2 的 BLOCKER-1 与 seq 双投对账,那套建在错误前提上)。待用户复审。
- 关联:**[仓库级 ADR-0001 channel-push-reliability](../../../docs/decisions/0001-channel-push-reliability.md)(本 spec 可靠性模型的权威源——channel push 是可靠主通道,绝不基于其不可靠设计)**、[ADR-034 codex-mcp-face](../decisions/2026-07-04-codex-mcp-face.md)(**含 2026-07-10 amendment,本 spec 推翻其「push not the codex body」条款,见 §3**)、[§5 driver-face spec](2026-07-07-codex-driver-face.md)、[push+registry spec](2026-07-10-codex-subagent-push-registry.md)(**本 spec 修订其 §2.1/§3,见 §3**)、[插件 ROADMAP](../../../plugins/codex-subagent/ROADMAP.md)。
- 源在 `claude-remote-3rd/codex-broker/src`;`plugins/codex-subagent/` 是 drift-guarded vendored 拷贝。改行为落上游、`sync-core.mjs` 再生成。
- 调研依据:本轮 7 份 subagent 调研 + 2 份对抗复审(逆向 CC subagent 消息路由 / channel 通知 schema+渲染、codex-channel 现状、codex-core 原生 IO、intercom 总线、SUBAGENT.md 萃取、delegate-vs-subagent 对比、message-tool 技术验证、ma-native ADR 对账)。

## 1. Context / 为什么

第四张面(codex-subagent)当前 codex→Claude 只有**两条被动 PULL 路径**:`codex_poll` 拉取 ring buffer,或 `codex_delegate` 阻塞拉完再返回。上一轮 [push+registry spec](2026-07-10-codex-subagent-push-registry.md) 加了 server-initiated push,但**刻意只发 nudge(「去 poll」信号)、不搬 codex 正文**。结果:main 会话内联直驱一个 codex 时,要么盲目 poll,要么收到 nudge 再多走一道 poll 才看到内容——**codex 无法「主动对 Claude 说一句话」**。

用户意图:让 main 会话与一个常驻 codex 做**低延迟双向交互**——codex 说话能**直接把正文**送达 main 上下文(不必二次 poll),且 codex 模型能在自己觉得需要时**主动**向 Claude 发声(而非只在 turn 边界被动被观察)。

**本轮范围收窄**(用户 2026-07-10 决策):只做**通道 ①(channel 式 inline)+ message tool 新原语**,二者都在 codex-subagent 的 **per-session MCP 面**内(零 Redis、private-per-session,不越 ADR-034 拓扑边界)。**通道 ②(codex 作独立 intercom peer)、通道 ③(codex-driver 子代理增强)本轮推迟**,理由与保留的设计上下文见 §3。

**关键既定边界**(路由事实,非可靠性问题):push 只对**主会话内联直驱**有效——一进程一 stdout 绑会话顶层,Task 子代理无独立传输,故 push 落顶层、子代理收不到(ADR-034 amendment / ROADMAP,B1+P-D0 live-confirmed)。本 spec 一切「主动发声」均以**内联直驱**为适用面。这是**路由墙**(子代理到不了),不是「push 会丢」。

## 2. 目标 / 验收标准

### 2.0 可靠性模型(本轮设计的地基)

**channel push 是可靠的主通道。** 用户总是给 claude 二进制打 channel 补丁,`notifications/claude/channel` 能力常驻(与 dev flag 无关);MCP notification 走 stdio pipe(可靠、背压不丢),能力已协商则内联直驱下 CC **确定性**渲染进会话上下文。因此:

- **push 直接把 codex 正文送达 main 上下文**,这就是内联交互的**主交付路径**,不是「不可靠加速副本」。
- **ring buffer + `codex_poll` 的定位是:非内联消费者的存储 + 架构墙兜底**,而**不是**「因为 push 会丢的权威兜底」。它服务:(a) 非内联驱动(`codex_poll` 直驱、`codex_delegate` 阻塞拉、`codex-driver` 子代理长轮询——它们本就不用 push);(b) 断连重连 / 历史补取;(c) 子代理路由墙(收不到 push,只能 poll)。
- **铁律(设计约束)**:**绝不**基于「channel push 可能丢」加兜底、降级、双投去重、「poll 才是唯一权威」之类护栏(见 [[never-design-around-channel-unreliability]])。channel 可靠性由用户 patch 承担并开启,不是本设计要防的风险。「没 patch 会丢」是用户自招、自修的瞬态,不反向污染设计基线。
- **v2→v3 撤回**:v2 的「统一不变量:poll 唯一权威、push 只是加速层」+ BLOCKER-1(「message tool 无 poll 兜底会永久丢」)+ seq 双投对账,**全部建在「channel 会丢」这个被否定的前提上,本版撤回**。真正保留的是与可靠性无关的正确性约束(§2.1 meta 必 string、独立 oracle、刷屏上限、§2.3 孤儿回收)。

### 2.1 push 带正文(默认带,可配置)

- **push 默认携带 codex 正文**(`EVENT.MESSAGE` 的完整 assistant 文本),内联 main 直接见内容。**可经插件配置 `PUSH_BODY`(默认 `true`)切回 nudge-only**(`false` 退化为 push+registry 的 nudge 语义,给「只要信号、不要正文」的场景)。
- **codex 正文照常入 ring buffer**(既有行为,`EVENT.MESSAGE` 已 buffered):这不是「怕 push 丢的兜底」,而是让**非内联消费者**(poll 直驱 / delegate / driver 子代理 / 断连重连)仍能取到——push 与 buffer 服务**不同消费者**,内联用 push、非内联用 poll,不构成对同一消费者的「双投」。一个内联 push-消费者本就不该对同一内容再 poll。
- **meta 值必须 string 化(wire 正确性约束,与可靠性无关)**:`notifications/claude/channel` 的 meta 字段发送前 `String(...)`。CC 通知 params schema 形状 = `{content:string, meta:record(string,string).optional}`(真 bundle 实证,以 shape + `setNotificationHandler` 注册点定位,不 pin build-specific minified 标识符/版本号,防漂移);发数字 → CC zod parse 失败 → **整条通知格式非法**。这是**发对 wire 格式**的约束,不是可靠性护栏。
- **push body 大小上限(防 context 灌爆,与可靠性无关)**:push 的 `content` 截断到 `PUSH_BODY_MAX`(插件选项,默认如 2KB)+ 尾注「…(truncated, codex_poll for full)」;非内联消费者仍可 poll 全量。防一条几千 token 的 turn 直灌 main 上下文——这是**上下文预算**考量,不是怕丢。
- **AC-body-1(独立 oracle)**:内联直驱、`emitPush=true`、`PUSH_BODY=true` 的 handle,codex 产出 assistant 正文时发一帧 `notifications/claude/channel`,其 `content` 含(截断后)正文。断言用**独立 oracle**:把发出的帧喂 CC 真实通知 zod schema(从 ref bundle 提取,以注册点定位)校验通过(证 wire 格式合规,尤其 meta 全 string),**不**用与发送侧共享假设的 fake transport 自证([[self-consistent-needs-independent-oracle]])。
- **AC-body-2**:`PUSH_BODY=false` 时帧退化为 nudge(无正文),与 push+registry spec 语义逐字一致(回归保护)。
- **AC-body-3**:codex 正文经 push 送达后,同内容仍可由 `codex_poll` 从 buffer 取到(证「非内联消费者不被 push 抢走内容」);ring buffer 不因 push 而提前清除。

> 注(seq):v2 曾引入 handle 级 `seq` 做「push+poll 双投对账」。v3 撤回该动机(push 是主通道、内联消费者不再对同内容重复 poll,无常态双投)。如未来某消费者确要同时混用 push+poll,可选加 `seq` 作排序/去重元数据,但**非本设计护栏**、非 P1 必需。

### 2.2 两种运行模式(every-turn / gate+message)

驱动方经 `codex_start` 的 `push_mode` 参数(或插件默认)选一:

- **every-turn 模式**:codex **每个 turn 完成**就把该 turn 的 assistant 正文推给 Claude(`TURN_COMPLETED` + `EVENT.MESSAGE` 触发),Claude 自行决定要不要接话。被动、全量、简单——适合「让 Claude 旁观 codex 全程、随时可插话」。
- **gate+message 模式**:push 只在 **gate(需审批)** 时触发;codex 正文的主动送达改由 **message tool**(§2.3)承担——codex 模型想说话时**主动调**。按需、由 codex 决定发声时机——适合「codex 自主干活、只在要审批或有事要报时打扰 Claude」。
- **AC-mode-1**:`push_mode=every-turn` 时每 `TURN_COMPLETED` 触发一次正文 push;`push_mode=gate+message` 时 `TURN_COMPLETED` **不**触发正文 push(只 gate 触发),正文靠 message tool 到达。
- **AC-mode-2**:两模式下 gate 触发的 push 行为一致(gate 始终推 nudge,**gate push 恒不带 body**——gate 无 assistant 正文,见 §2.4 真值表)。

### 2.3 message tool 新原语(codex 主动调用发声)

给 codex worker 注入一个自定义 MCP server,暴露一个 `message`(暂名)工具,codex 模型在自己 turn 内主动调用它向 Claude 发声。**技术已验证成立(零协议改动)**。

**relay 形态(用户 2026-07-11 决策):http 首选、stdio 后备,独立子目录承载。** relay 是一个**新角色、清晰独立单元**——插件**给 codex 当 MCP server**(codex 是 client),方向与 `mcp/`(给 CC 当 server)相反,故独立子目录(如 `codex-broker/src/relay/`,与 `bus/`/`codex/`/`mcp/`/`relationship/`/`state/` 并列),不散进 `mcp/`。transport 选型:
- **http relay(P3 主实现)**:插件**主进程内**起 localhost MCP server(`{url}`)。决定性优势——handler 必须触达插件 manager 的 `notify` seam + handle ring buffer,**进程内零 IPC 直接摸到**;**一个 server 通吃所有 worker**(各连同一 url、消息带 handle 标识路由回正确 handle);**不产生孤儿子进程**(随插件进程生死);可对齐复用 ma-native S4/ADR-038 的 streamable-http MCP face(`WebStandardStreamableHTTPServerTransport`,battle-tested)。
- **stdio relay(后续可选后备)**:codex spawn 的独立子进程(`{command,args}`),无端口无网络——但因隔在插件进程外,须自建「relay 子进程 → 插件主进程」的 IPC 回程把 message 送回 notify+buffer,且每 worker 一子进程、须纳入 orphan-sweep。留给「无端口/受限环境」后备,非 P3 必需。

- **source/target 身份路由(http「一 server 通吃多 worker」的命门,用户 2026-07-11 提示;方案已调研坐实,每环有现成缝)**:http relay 一个 server 服务 N 个 worker 连接,handler 收到一次 `message` 调用**必须解析出来源**(哪个 worker/handle 调的)**与目标**(推给哪个 handle 的 `notify` seam + ring buffer),否则多 worker 并发会串到错误 handle。
  - **决定性约束(共享进程 env)**:codex 一个 connection 持一个 sessions Map、只 spawn 一个 app-server client(`connection.mjs:84`、`manager.mjs:326`)→ **所有 worker 线程读同一份进程 env** → `env` / `bearer_token_env_var` **无法区分 worker**。per-worker 身份**必须**走 **per-thread config**(url path 或静态 `http_headers`),不能照搬 ma-native ADR-039 的 env-token。
  - **坐实方案(source)**:`codex_start` 经现成 `o.config` 缝(`manager.mjs:793` verbatim 透传)注入 per-thread `{"mcp_servers.<relay>.url": "http://127.0.0.1:<port>/relay/<routeKey>"}`。**`routeKey` 用 handle 的持久句柄键——durable label(调用方给则用)否则自动 handleId**,这正是 push+registry spec §2.2 durable `label→thread` 注册表的键,**不铸随机 token**。codex `mcp_types.rs:449` `StreamableHttp.url` 支持 per-worker path;`thread/start` 的 `config` 逐线程 load,故 per-thread 唯一 url 天然可行。relay handler 从**请求 URL path** 解出 `routeKey` → `manager.handles.get(routeKey)` 定位 live handle。
  - **为何路由键不直接用 `thread_id`(鸡生蛋约束)**:relay URL 在 `thread/start` **之前**注入进它的 config,而 codex `thread_id`(== session_id,keyed 到持久 rollout/transcript)只有 `thread/start` **返回后**才知道(`session.mjs:start()`)。故注入时可用的稳定 id 只有预选的 label / 预铸的 handleId。**追踪性由注册表补齐**:push+registry §2.2 注册表在 start 返回后记 `routeKey → {thread_id, session_id, rollout_path}`,使**路由键始终可追踪到持久 thread_id/transcript**;relay 的日志/审计一律带真实 `thread_id`。跨 resume 时本地 handleId 可能变,但 thread_id 在注册表恒定,追踪不断。
  - **坐实方案(target,进程内 1:1)**:`manager.handles.get(routeKey)` → 写该 handle 的 ring buffer(`handle.mjs:_push`)+ `manager._pushNudge({handle,...})`(`manager.mjs:437`);target CC 会话隐式唯一(一进程一会话)。解出 source handle 即知 target,无需跨会话路由。
  - **url-path 首选**(每请求物理带自己路径,即便 codex 复用连接也不串);header(`http_headers.Authorization`)为次选;**`bearer_token` 字面量对 streamable_http 不支持**(`mcp_types.rs:383`),别用。
  - **生命周期**:routeKey 是 handle 的持久句柄键——handle stop 后 `manager.handles.get(routeKey)` 自然取不到(handler 视为过期调用、best-effort 忽略),**无注册表要清、无 token 要 revoke**;durable 注册表条目按 push+registry §2.2 既有保留期(与 host 存活解耦,供跨会话 resume)管理。
  - **与 [[channel-over-http-and-ownership-modes]] 的死结无关(已辨析确认)**:那条是「**CC→server** 不发会话身份、共享 daemon 跨多会话认不出」;此处是 **codex→relay**,来源身份由**插件在 `codex_start` 时自注入** per-thread config(不依赖 CC/codex 报告),链闭合在插件内;且 relay 是「**一会话内**一 server 通吃该会话多 worker」,正是那条记忆认可的 stdio-per-session 架构、非被否的跨会话 daemon。
  - **standing 待验(P3 冒烟)**:codex 对「同名 relay、不同 url」的多线程是否各建独立连接——url-path 方案对此免疫,仍建议真机冒烟坐实。
  - **AC-msg-4(P3 gate)**:两个并发 worker 各调 `message`,handler 经各自 url-path token 正确把内容路由到各自 handle 的 notify+buffer,不串。
- **注入机制**:`codex_start` 经既有 `config` 透传(`buildThreadOptions` verbatim 透传 config,`manager.mjs:793`),用**点分键** `mcp_servers.<name>` **合并**注入(意图:不整表覆盖用户全局 servers)。http 形态注入 `{ <streamable-http url(含 per-worker handle 令牌,见上)>, default_tools_approval_mode: "approve" }`;stdio 后备形态注入 `{ command, args, env, default_tools_approval_mode: "approve" }`。
- **免 gate(关键坑)**:必设 `default_tools_approval_mode: "approve"`,否则无 annotations 的自定义工具默认要审批(codex `mcp_tool_call.rs` open-world-hint 默认 true)。与 `approval_policy` 解耦,最干净的免 gate 路径。
- **handler(主推送 + 落 buffer 供非内联消费者)**:relay server(http 首选、进程内)暴露 `message` 工具;codex 调用 = 标准 `tools/call` 打到该 server;handler 从请求解析出 source handle(见 source/target 路由)→ **(1) 经该 handle 的 push seam(`notify`)把内容送达 main(内联主交付路径,可靠 channel);(2) 合成一条 buffered event 落进该 handle 的 ring buffer,供非内联消费者(poll 直驱 / driver 子代理 / 断连重连)取到**;→ 返回合法 MCP `CallToolResult`(`{content:[...]}`)回喂 codex。落 buffer 是为**统一存储**(与 turn body 一致,让 poll 消费者也能拿到 codex 主动说的话),**不是**「怕 push 丢的兜底」。
- **PUSH_BODY / per-handle push 与 message tool**:message push 受 `PUSH_BODY` 与 per-handle `push` 约束(与 turn body push 同规则);其 buffer 写入不受旋钮约束(那是给非内联消费者的统一存储)。
- **handler 永不因 relay 异常而 fail**(never-swallow 的显式例外,与可靠性无关):参数解析等异常时 handler 仍返回 ok 的 `CallToolResult`,绝不把 codex 的 turn 打错 derail codex;异常仅 warn(注释说明为何吞)。
- **刷屏防护(防 context 灌爆,与可靠性无关)**:message tool 加 **per-turn 调用 cap + 单条 size 上限**(复用/对齐 §2.1 `PUSH_BODY_MAX`);超 cap 的调用仍落 buffer 但不再 push(**溢出行为留 plan 决策**),返回给 codex 一个「已收、勿刷」提示。
- **工具命名**:codex 可能加 server 前缀(`prefix_mcp_tool_names`),模型看到的可能是 `<name>__message`,prompt/命名需据此。
- **AC-msg-1(真机冒烟 gate)**:codex_start 注入 relay server 后,codex 模型调 `message` → 插件 handler 收到参数。真机须验:(i) server 被拉起、`tools/list` 到达插件进程、一次 `tools/call` 携参抵达 handler;**(ii) 注入的 relay server 与用户既有全局 `mcp_servers` 共存**(证「点分键合并」而非整表覆盖——否则静默抹掉用户全局 servers 是破坏性副作用);**(iii) `codex_stop`/断连后 relay server 被回收**(relay 是 ADR-034 进程模型的第三类进程,须纳入 process-group/orphan-sweep,不留孤儿)。
- **AC-msg-2**:handler 收到的内容(a)经 `notifications/claude/channel` 送达 main(内联主路径,与 §2.1 同 seam、同 string-meta/截断规则);(b)同时落 ring buffer,可被 `codex_poll` 取到(供非内联消费者)。
- **AC-msg-3**:`default_tools_approval_mode:"approve"` 下 codex 调用不触发 approval gate(对照:不设时触发)。

### 2.4 四旋钮组合真值表

现有两旋钮 + 本轮两旋钮的正交语义:

| 旋钮 | 层级 | 语义 |
|---|---|---|
| `PUSH_NUDGES`(既有) | 插件全局默认 | 是否启用 push(总开关) |
| per-handle `push`(既有) | handle | 覆盖全局,该 handle 是否 push(`codex_delegate` 恒 false) |
| `PUSH_BODY`(新) | 插件 | push 时**是否带 body**(仅约束含 body 的 push) |
| `push_mode`(新) | handle | **何时**触发 push:`every-turn` / `gate+message` |

关键组合钉死(「落 buffer」列 = 供非内联消费者/断连兜底的统一存储,非「怕 push 丢」):

| 触发源 | 带 body? | 受 PUSH_BODY? | 落 buffer? |
|---|---|---|---|
| turn-completed(every-turn 模式) | 是(截断) | 是(false→nudge) | 是(`EVENT.MESSAGE`,既有) |
| turn-completed(gate+message 模式) | **不推**(该模式 turn 不 push) | N/A | 是(仍入 buffer,供 poll 消费者) |
| gate(两模式) | **恒否**(gate 无 assistant body) | 否(与 body 无关) | 是(gate 事件入 buffer) |
| message tool(codex 主动) | 是(截断) | push 受 PUSH_BODY;buffer 写入不受旋钮 | 是(§2.3) |

注:`gate+message + PUSH_BODY=true` 下 PUSH_BODY 对 turn 无作用(该模式 turn 不 push),仅对 message-tool push 有效——非 dead combination。`push=false`(如 `codex_delegate`)关该 handle 一切 push,内容仍经 buffer/poll 供非内联消费者(delegate 本就阻塞拉 buffer)。

### 2.5 生命周期与预授权

- **常驻 handle**:内联交互用 `keep_alive:true` handle,豁免 watchdog idle-reap(`codex_send` 已是「向常驻 handle 异步注入」原语)。
- **gate 兜底不豁免 keep_alive**(现有 `handle.mjs` 行为):常驻 handle 无人照看时撞 gate,watchdog 15min 后 reject+interrupt。→ 交互场景**预授权**(`approval_policy:never`+紧 sandbox)避免 gate,或保证 main 及时 answer。
- **AC-life-1**:keep_alive 常驻 handle 在 message-tool 模式下可长期等待 codex 主动发声而不被 idle-reap。

## 3. 修订既有决策(overturn-with-rationale)+ 推迟项

本 spec **推翻两处已决决策**(定稿前显式声明):

1. **push+registry spec §3 第 42 行「push 搬运 codex 正文 —— 否」** + **§2.1「push=nudge、无 codex 正文」**。
2. **ADR-034 2026-07-10 amendment 的「emits wake-nudges, **not the codex body** — poll still carries the payload」条款**。

**推翻理由(v3,基于正确的可靠性模型)**:当时把 push 只做 nudge、不搬正文,主要顾虑是「双投 / 污染上下文 / channel at-most-once 丢失」。而:

| 当时顾虑 | v3 回应 |
|---|---|
| **channel at-most-once 丢失** | **前提已否定**:channel 是可靠主通道(用户总是 patch,stdio pipe 可靠,能力已协商则确定性渲染,[[channels-always-available-patched]])。不基于「会丢」设计(§2.0 铁律)。 |
| **与 poll 双投** | push 是内联**主交付**;内联消费者用 push、不再对同内容重复 poll → **无常态双投**。buffer/poll 服务的是非内联消费者(§2.1)。 |
| **污染上下文** | 内联直驱下 codex 正文进 main 上下文**正是意图**;`PUSH_BODY=false` 尊重反例;`PUSH_BODY_MAX` 截断防炸(上下文预算,非可靠性)。 |

其余 record-not-adopted:

- **push 正文「总是带」(不可配置)** — 否;保留 `PUSH_BODY` 尊重 nudge-only 场景。
- **v2 的 seq 双投对账机制** — 撤回(动机是错误的可靠性前提;见 §2.1 注)。
- **message tool 走进程内 server vs stdio 子进程** — 留 plan 决策(两者 codex 都当标准 MCP client,handler 面一致)。
- **通道 ②(codex 作独立 intercom peer)** — 本轮推迟。**大半已由 codex-broker 现存 intercom-peer 面实现**(`src/bus/intercom.mjs` 合成 sid `codex-<ulid>`/别名/beat<45s/inbox;broker/README 层多 parent);未来**复用该 daemon**、不往零-Redis MCP 面塞(ADR-034 拓扑边界)。http 面身份路由对齐 MA 线 S4/S5(自铸 token)。
- **通道 ③(codex-driver 子代理增强:长轮询 + SendMessage 双向 + 后台并发)** — 本轮推迟。子代理收 codex 只能长轮询(路由墙:外部进程写不进 subagent 的 `pendingMessages`,逆向 CC 确证——这是**路由墙**不是 channel 不可靠);driver↔main 经内置 `SendMessage` 双向;Task 默认后台使多 codex 并发可行。基座 `codex-driver.md` 已存在。
- **独立常驻 daemon(stdio+http)** — 随 ② 一起推迟。

## 4. 约束与既定边界(设计前提)

1. **适用面仅内联直驱(路由事实)**:push / message 中继落会话顶层,子代理 / delegate 收不到 push(ADR-034 amendment / ROADMAP,B1+P-D0 live)。这是**路由墙**(子代理无独立传输),不是「push 会丢」;非内联消费者本就走 buffer/poll。
2. **channel 是可靠主通道(非脆弱)**:用户总是 patch → 能力常驻、无需 flag、stdio pipe 可靠、内联确定性渲染([[channels-always-available-patched]])。**绝不基于「channel 会丢」设计护栏**([[never-design-around-channel-unreliability]])。唯一真正的「push 到不了」是**路由墙**(§4.1 的 idle/子代理)与**自招瞬态**(用户没重打补丁 / 钩子层死),二者都不是本设计要防的风险。
3. **gate 兜底不豁免 keep_alive**:见 §2.5,交互场景须预授权或及时 answer。
4. **message tool server 生命周期 unproven**:codex 侧 MCP server 子进程的拉起时机/复用/生命周期未逐行证实——**AC-msg-1(i)(ii)(iii) 真机冒烟是 P3 gate**。
5. **meta 全 string(wire 正确性)**:一切 `notifications/claude/channel` 的 meta 值发送前 String 化(§2.1,CC zod 硬约束,发数字帧格式非法)。这是发对格式,非可靠性护栏。
6. **双驱动骨架都保留**(delegate + driver 互补,不在本轮改):`codex_delegate`(预授权一次性、同 turn 同步返回、非交互)+ `codex-driver` subagent(交互 steer/答 gate、后台并发)——对比裁决证明二者各有唯一能力。

## 5. 分阶段与收尾

- **P1 — push 带正文 + PUSH_BODY 开关 + 大小截断 + string-meta**(§2.1):最贴现有 push 雏形。独立 oracle(CC 真 zod schema)验 wire 格式。independent,先行。
- **P2 — push_mode 两模式**(§2.2):依赖 P1 的 push 通道;every-turn 是 P1 直接产物,gate+message 依赖 P3。
- **P3 — message tool 新原语**(§2.3):独立技术块(config 合并注入 + relay server + handler 推送&落 buffer + orphan 回收 + 刷屏防护)。**AC-msg-1(i)(ii)(iii) 真机冒烟 gate** 先过,再接 P2 的 gate+message 模式。
- **收尾回写(completion-updates-docs)**:
  - push+registry spec §2.1/§3 + **true-up 其状态行 item ②(P-D0 已 live-confirmed,状态行仍标待验收=stale)**;**样式为 annotate(加 superseded/amended-by banner 指向本 spec)、保留正文不就地重写**(该 spec 已 Implemented 活文档,遵仓库归档纪律)。
  - **ADR-034 amendment**「not the codex body」条款 amend。
  - **插件 `README.md`**(工具表 + 新 `message` 工具 + `codex_start` 的 `push_mode` + `PUSH_BODY`/`PUSH_BODY_MAX` 选项)。
  - **上游 `codex-broker/README.md`**(MCP 工具面 9→10 工具 + push 带正文)。
  - **`skills/driving-codex-subagent/SKILL.md`**(评估并同步:message 主动发声原语 + push_mode 两模式改变驱动姿态)。
  - **`docs/ARCHITECTURE.md` / `CHANGELOG.md` / ROADMAP**(含更新其中任何「channel 脆弱 / poll 才权威」的旧表述为可靠性正确模型)。
  - ②③ 入 deferred roadmap 保留设计上下文。

详见配套 plan(待写)。
