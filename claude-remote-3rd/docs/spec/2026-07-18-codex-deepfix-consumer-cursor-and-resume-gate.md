# Spec / Design Draft — Codex completion 消费者作用域与 resume pre-attach gate 深修

> 状态：提案，未裁决，禁止据此直接实施。
>
> 日期：2026-07-18。
>
> 关联规格：[高层意图面 + pull/push 模式化](2026-07-12-codex-highlevel-face-pullpush.md)、[codex-subagent BACKLOG](../../../plugins/codex-subagent/docs/BACKLOG.md)、[共享 MCP server 与 push-routing 路由墙](../../../docs/memory/subagent-shares-session-mcp-server.md)。

## 1. 范围与结论摘要

本提案分析两个已 defer 的深修，但不修改实现。

- **深修 A／C1 推荐：不引入 per-consumer cursor，保留“子代理必须从一开始走 pure pull”的终态契约。** 当前 pure-pull 子代理没有 completion 可达性缺陷；缺陷只在子代理违反拓扑契约、先启用 push 后再试图 poll 兜底时出现。MCP 不提供可信调用者身份，单加 cursor 只能局部绕过 `pushedFullSeqs`，无法同时解决 push 路由、共享 mode/categories、ring overflow、completion collection 与 reap ownership，因此不能形成真实的“每消费者可靠交付”契约。把局部补丁包装成根治会制造比现状更危险的虚假保证。
- **深修 B 推荐：为 `connection.resumeThread()` 增加 session-before-RPC 的内部同步接缝，由 manager 在发出 `thread/resume` RPC 前构造 provisional handle 并完成订阅。** 该方案从源头关闭 pre-attach 窗口，并自然覆盖 gate 与所有 session 已接受的 replay 事件；不在 `CodexSession` 中引入隐式离线缓冲及重放语义。
- **`GATE_TIMEOUT_MS` 保留。** 修复后它从“已知窗口的缓解”降级为 session 无 handle、接缝误用或未来回归时的纵深 backstop，不应删除。

需用户裁决的架构叉见 §8。尤其是：是否接受深修 A 的“不改公共 API”推荐；若拒绝，是否愿意批准一个并不能独立提供可靠交付保证的 `ll_poll` 公共参数变更，或把范围扩大成完整的 consumer registration／receive ownership 重构。

## 2. 已核验事实与不变量

### 2.1 深修 A 的现状

`McpCodexHandle` 当前只有 handle-global 的 `deliveredSeq`，`poll()` 选取 `seq > deliveredSeq` 且不在 `pushedFullSeqs` 中的事件，完成后把 `deliveredSeq` 推进到当前 `seq`。`pushedFullSeqs` 也挂在 handle 上。

`pushedFullSeqs` 仅在完整 push 确认成功后写入：普通 event、未截断 body、rich completion 各自在 push seam 返回成功后记 seq。`emitPush=false` 的 `ll_open` pure-pull 路径不会进入这些出口，因此其 completion 无条件写 ring 后仍可由 `ll_poll` 正常取得。

代码注释明确把该集合定义为“防同一 inline consumer 后续 poll 重投”；实现无法识别调用者，只能把这个“同一消费者”假设投影为 handle-global 状态。

共享 session 的主会话与 Task 子代理共用同一 MCP server process、manager Map 与 instanceId。`notifications/claude/channel` 只连接到会话顶层 stdout，因此子代理触发的 push 仍落到顶层，子代理自身永远收不到。codex-subagent 没有 Redis 或 hook bridge，本提案不扩展 push 路由拓扑。

现有 MCP server instructions、broker README、plugin README 与 `codex-driver` agent instruction 已明确要求：子代理使用 `ll_open` 的 pull 默认和 `ll_poll`，不得使用 `spawn`／`recv` 或主动切 push。

### 2.2 深修 B 的现状

`manager.resume()` 当前等待 `connection.resumeThread(realThreadId)` 成功后，才构造 `McpCodexHandle`；handle 构造器才会调用 `session.onEvent()` 订阅。

`connection.resumeThread()` 为接住同步或早到的 replay，必须在发送 `thread/resume` RPC 前创建 `CodexSession`、写入 `sessions` Map。此时 session 可以接收 notification 和 server-request，但没有 handle listener。

若 replay 在 RPC 返回前产生 `REQUIRES_ACTION`，`CodexSession.onServerRequest()` 会建立 gate 与 safe-default timer，并向空 listener set `_emit()`。后续 handle attach 不会重放该事件，所以 handle 不会 `pinGate()`、不会建立 stable gate id、不会把 gate 放进 ring，`ll_answer` 也无法寻址它。

`CodexSession` 当前是同步 multicast event source：`onEvent(fn)` 只把 listener 放入 Set；`_emit()` 只遍历当下 listener。它没有 backlog、订阅水位、单消费者所有权或 replay-on-subscribe 机制。

### 2.3 必须守住的不变量

1. 每个 accepted `TURN_COMPLETED` 或 synthetic timeout 对同一 turn 最多生成一个 completion ring frame；成功 interrupt 不生成 completion。
2. 顶层 inline driver 已收到完整 push 后，默认 poll 不得把同一 seq 再呈现一次。
3. pure-pull 子代理必须能从 ring 取得 completion，且同一 pull cursor 下只取得一次。
4. `pushedFullSeqs` 仍只代表“完整 push 已确认”；truncated body 或 signal-only push 不得误抑制 poll 正文。
5. gate 的 answerability 以 handle gate map 与 session gate map 的一致映射为准；修复不得只把 gate 显示出来却无法结构化回答。
6. resume 失败或超时不得留下 session、provisional handle、listener、timer、pending label reservation 或可回答的 phantom gate。
7. 现有 29 Tier selfcheck 必须全部保持通过；新增覆盖应并入相关既有 Tier，而不是用新测试替代老 oracle。

## 3. 深修 A／C1：问题定义

### 3.1 真问题与伪问题

**真问题不是“pure-pull 子代理收不到 completion”。** pure-pull 不产生 `pushedFullSeqs`，所以该路径已经正确。

**真问题是一个跨拓扑 footgun。** 子代理若误用 `spawn` 或把 handle 切到 push，completion 的 rich push 会成功交付给会话顶层并记入 handle-global `pushedFullSeqs`；子代理随后 poll 时，该 seq 被当作“同一 inline consumer 已见”而跳过。交付本身没有丢到系统外，而是交付给了错误的上下文。

这个 footgun 不能仅凭 cursor 完整根治，因为 push 已被路由到另一个上下文，而且 rich push 会把 completion 标为 collected。对默认 `after-completion` handle，watchdog 可据此判定可 reap；即使另建 cursor，ring 在该消费者读取前也没有长期存活保证。再考虑 bounded ring overflow，单个 cursor 参数最多提供“handle 尚存且 seq 未被淘汰时的补读机会”，不能承诺可靠可达。

### 3.2 目标与非目标

目标是判断是否应为误用路径改变公共 API／状态模型，同时证明三类消费者情景仍正确。

本提案不建设 subagent push routing，不引入 Redis／hook bridge，不尝试从 MCP transport 推断主会话或子代理身份，也不推翻现有 handle-global mode/categories 的已知共享限制。

## 4. 深修 A 候选方案对比

| 候选 | 核心设计 | 顶层 inline：push 后 poll | pure-pull 子代理 | 子代理误用 spawn/push 后 poll | 公共契约与长期代价 | 判断 |
|---|---|---|---|---|---|---|
| A0．维持拓扑契约 | 子代理从一开始使用 `ll_open` pull；顶层才使用 push；不改 cursor | 正确，`pushedFullSeqs` 继续去重 | 正确，completion 正常拉取且 exactly-once | 明确失败并给出可诊断说明，不承诺兜底 | 无公共 API 变化；契约与物理路由一致 | **推荐** |
| A1．`ll_poll` 增加可选 `cursor`／`consumer_id` | 每个 id 保存独立 delivered seq；默认 id 沿用现有 cursor 并跳 `pushedFullSeqs`；显式 id 不跳 | 默认 id 正确；若 inline 随意换 id，会主动重读并产生重复 | 正确，但并不需要该能力 | handle 尚存且 ring 未 overflow 时可补读；仍无法撤销错误顶层 push，也无法阻止 push-collected 后 reap | 公共工具参数新增；需 cursor 生命周期、容量、overflow、collection/reap 语义与 id 冲突规则 | **不推荐作为 C1 根治** |
| A2．仅在 `emitPush=true` 时让 poll 跳 `pushedFullSeqs` | poll 当下若为 pull 就不跳已 push seq | 破坏。高层 `poll` 会先切 pull，再 drain，因此同一顶层 inline consumer会重收刚才已 push 的完整帧 | 正确 | 可补读，但以破坏主路径 exactly-once 为代价 | 无新增参数但改变既有投递语义 | **否决** |
| A3．显式 `include_pushed`／`replay_pushed` escape hatch | 默认仍去重；调用者显式要求本次把 pushed seq 当未见 | 默认正确；误设会显式重复 | 正确但多余 | 与 A1 一样只提供 bounded ring 内的补读，不提供 ownership/reap 保证 | 公共工具参数新增，语义比 cursor 诚实但仍非可靠交付 | 只适合作为诊断工具，不是根治 |
| A4．`spawn({mode:"pull"})` 或等价高层开关 | 在 turn 开始前声明 pull，避免产生错误 push | 正确，但扩大 `spawn` 从 push 意图到双模式 | 正确 | 只有调用者提前正确选择才有效，本质是把现有 `ll_open+ll_send` 再封装一次 | 改高层 `spawn` 契约并增加两种心智模型 | 不优于现有低层明确路径 |
| A5．完整 consumer registration／receive ownership | 先注册 consumer；mode、categories、cursor、push ack、collection/reap 都按 consumer 或 owner 建模 | 可定义正确 | 可定义正确 | 可定义真正可靠的补偿与所有权 | 大型公共协议与状态机重构，需要可信 consumer token、租约、GC、reap policy | 未来若要正式支持共享 handle 多消费者，这是唯一完整方向 |

### 4.1 为什么 A1 的“最干净 identity”仍不够干净

如果用户裁决必须做 cursor，最干净的局部接口确实是**调用方显式传 opaque `consumer_id`，而不是伪装成可由 server 自动识别的身份**。MCP 没有调用者身份，任何自动 main/subagent 判断都不可验证。id 应由调用者稳定生成，server 只把它当 handle-local namespace key。

但是参数名推荐 `consumer_id`，不推荐 `cursor`。`cursor` 容易被理解为客户端传入 seq 或 continuation token；实际上客户端传的是身份 key，seq 仍由 server 保存。若真采用，最低限度契约必须同时规定：

- omitted `consumer_id` 映射 legacy inline consumer，沿用 `deliveredSeq` 与 `pushedFullSeqs` 去重，保持向后兼容；
- named consumer 拥有独立 delivered seq，默认不继承 legacy push ack；
- id 长度、字符、每 handle 最大 consumer 数、idle TTL 与 LRU／显式释放规则；
- named cursor 初始水位是 ring 当前 head 前、当前 tail，还是注册时 tail；若为补救误用，必须能读仍在 ring 的历史，因此至少需要“首次 poll 从当前 ring 最老 seq 前开始”，这会把全部 backlog 暴露出来；
- overflow notice 必须 per consumer 计算，不能继续使用会被任一 poll 清零的 handle-global `droppedCount`；
- `near-cap` 必须按该 consumer 的水位计算；
- completion 的 `collected` 与 reap 到底绑定 legacy consumer、任一 consumer、已注册 consumer 全部，还是 receive owner。若不改这一层，named cursor 没有可达性保证；若改，则已进入 A5 范围；
- mode/categories 仍 handle-global，named cursor 并不隔离一个消费者对另一个消费者的停推和过滤影响。

因此，A1 不是“小加一个 Map”即可得到正确契约。只实现 delivered seq Map 会留下全局 `droppedCount`、reap 与 receive mode 三个不一致的消费者作用域。

### 4.2 对抗性三情景复核

#### 情景一：顶层 inline driver 使用 `spawn`，收到 rich push，之后高层 `poll`

A0 保持正确。push ack 把 seq 放入 `pushedFullSeqs`；高层 `poll` 虽先把 mode 切成 pull，但 poll 仍无条件依据历史 push ack 去重，所以不会双呈现。

A2 错误。因为去重条件若读取 poll 当下的 `emitPush`，高层 `poll` 已将其设为 false，导致历史已 push seq 被重投。

A1 仅在顶层坚持 omitted legacy id 时正确；若模型换 named id，则得到显式第二读视图。这不违反数据结构定义，但会弱化“默认 exactly-once”的可理解性，工具文档必须说明 named consumer 是独立订阅而非 continuation。

#### 情景二：子代理使用 `ll_open` pure pull

A0 已正确。completion 写 ring，`pushedFullSeqs` 为空，第一次 `ll_poll` 返回 completion，第二次不返回。

A1 不增加该路径能力，只增加状态与误用空间。若子代理每轮生成不同 id，还会反复重读 bounded backlog。

#### 情景三：子代理误用 `spawn`／push，之后 poll

A0 明确拒绝把该误用定义成受支持路径。completion 已可靠交给顶层；子代理应报告操作违约，由顶层接收，或重新以 pure-pull handle 执行。工具 instruction 必须继续在 `spawn`／`recv`／`ll_recv_mode(push)` 与 `ll_poll` 两侧说明这个路由墙。

A1 只能在以下全部条件成立时补读：调用者显式使用新的 named id；handle 尚未因 push-collected 而 reap；completion seq 尚未被 ring overflow 淘汰；ingest 没有排除所需富事件；调用者没有因 mode/categories 共享再次互踩。它不是“误用也可靠”的保证。

### 4.3 深修 A 推荐

推荐 A0，并把它定性为**拓扑约束，而非待修 bug**：push channel 的唯一物理消费者是会话顶层；subagent 是 pull consumer。`pushedFullSeqs` 对 legacy handle 的作用域与这个单 push consumer 拓扑一致。

不建议为了让错误调用“偶尔能兜回”而改变公共 API。若未来目标升级为“同一 handle 被主会话与多个子代理独立消费”，应直接立 A5 的新 spec／ADR，统一设计 consumer registration、receive owner、cursor、filter、overflow、collection 与 reap，而不是只补 completion cursor。

作为非代码验收，现有说明必须保持一致并由 drift test 守护：MCP server instructions、两层 tool descriptions、broker README、plugin README、`codex-driver` instruction 都应同时写明 subagent pure-pull 与 push 路由墙。若测试发现其中任一面漂移，应修文档／生成源，但这不构成公共工具契约变化。

## 5. 深修 B：resume pre-attach 孤儿 gate

### 5.1 目标

在不丢 replay 的前提下，保证 session 一旦在 connection Map 中可路由，负责该 MCP handle 的 listener 已经订阅；任何 replayed gate 都会被 pin、获得 stable gate id、进入 handle gate map，并在 resume 成功后可由 poll/status 看见及由 `ll_answer` 回答。

修复应同时保留非 gate replay 事件，不应只为 gate 建特例。原因是窗口根因是“可路由 session 与观察者 attach 的时序不一致”，不是 gate 分类本身；只补 gate 会继续丢 item、message、token、lifecycle 等 session 已接受事件。

### 5.2 候选方案

| 候选 | 设计 | gate 正确性 | 非 gate replay | 失败回滚 | 核心抽象影响 | 风险判断 |
|---|---|---|---|---|---|---|
| B1．session-before-RPC 同步接缝 | `resumeThread` pre-register session 后、RPC 前同步调用 manager 提供的 attach hook；manager 构造 provisional handle 并订阅 | gate 在产生时立即进入 handle，timer 被 pin，可回答 | session 接受并 emit 的所有事件按原顺序进入 handle | provisional handle unsubscribe + session close + Map compare-delete + reservation release | 只扩 connection↔manager 的 resume 生命周期接缝 | **推荐** |
| B2．`CodexSession` 无 listener 时缓冲并在订阅时重放 | `_emit` 在 listeners 为空时存 backlog，首次／每次订阅时 drain | 可实现，但 gate timer 在 attach 前仍运行；还需 pin-on-buffer 或 gate 特判 | 若缓冲所有事件则覆盖；若只缓冲 gate 则根因未修 | session close 需清 backlog；订阅／重放异常和多 listener ownership 复杂 | 改写所有 session 的 event multicast 语义 | 不推荐 |
| B3．handle attach 后扫描 `session.gates` 重建 | session 保存足够 gate descriptor，manager attach 后枚举并投影 | 可修 gate，但要扩 gate record；扫描与 close/timeout 有竞态 | 不覆盖 | 中等 | 只治症状，继续丢其它 replay | 否决 |
| B4．manager 先创建 handle，再让 connection 注册／resume | manager 直接控制 session 创建和 connection Map | 可正确 | 可正确 | manager 需侵入 connection 内部与 client RPC | 破坏 connection 封装 | 不如 B1 |

### 5.3 推荐的 B1 契约草案

建议为 `CodexConnection.resumeThread()` 增加一个**内部同步生命周期 hook**，名称可在实施计划中定为 `onSessionPrepared`／`beforeResumeRequest`。语义必须定死，避免把它做成普通异步 callback：

1. connection 校验 closed、thread id 与 duplicate live session。
2. connection 创建 `CodexSession`，设置 `threadId`，原子写入 `sessions` Map。
3. connection **同步**调用 hook，将 pre-registered session 交给 manager。hook 必须在返回前完成 `McpCodexHandle` 构造与 `session.onEvent` 订阅，并返回可幂等执行的 provisional cleanup。
4. 只有 hook 成功返回后，connection 才发送 `thread/resume` RPC。
5. RPC 成功后，`resumeThread()` 返回同一个 session；manager 再把已订阅的 provisional handle 原子 publish 到 `handles` Map，并写 label registry。成功路径不得重新构造或重新订阅第二个 handle。
6. hook 抛错、RPC rejection 或 timeout 时，connection／manager 协作执行 cleanup：先使 provisional handle 不再对外可见并 unsubscribe，再 `session.close()` 以 safe-default settle held server-request，最后仅当 Map 中仍是该 session 时 compare-delete。所有 reservation 必须在 `finally` 释放。
7. replay 期间 provisional handle 不进入公开 `handles` Map，所以并发 MCP 调用看不到半恢复对象；但 listener 已存在，事件可被缓冲在该 handle 自己的 ring。resume 成功 publish 后，首次 poll 能读取这些事件。

连接层不应 import 或认识 `McpCodexHandle`。hook 只表达“session 已可路由、RPC 尚未发出”的时序接缝；handle 的创建、配置与 cleanup 仍归 manager。

manager 在 await 前还应预留 handle id／label 与 thread id，关闭两个并发 resume 同时通过现有 preflight 的竞态。reservation 是 manager-internal pending state，不是公开 handle；成功时转为 live，失败时删除。connection 侧也必须在 pre-register 时拒绝 `sessions.has(threadId)`，作为 thread double-attach 的最终原子防线。

### 5.4 为什么不选 session buffer

`CodexSession` 当前是无历史的同步 multicast source。给 `_emit()` 加“listeners 为空则缓冲”会立即引出没有自然答案的问题：缓冲给第一个订阅者还是所有后续订阅者；订阅时同步 drain 是否允许 listener 重入；listener 抛错后该事件算不算已消费；何时清 backlog；最大容量与 overflow 如何报告；正常 `openThread()` 的早期事件是否也开始重放；测试用第二 listener 是否意外收到历史。

更关键的是，gate 不只是 event。它还携带正在倒计时的 server-request promise。仅缓冲 descriptor 并不能 pin timer；若顺带在 session 层“无 listener 自动 pin”，session 就开始依赖上层是否存在以及上层是否会回答，破坏其 safe-default 边界。

B1 不发明任何重放语义。它让真正消费者在事件产生前到位，保持 session 的原有 multicast 契约，风险更小且覆盖面更完整。

### 5.5 非 gate replay 的范围

推荐覆盖**所有 `CodexSession` 已接受并 `_emit()` 的 replay 事件**，而不是只覆盖 gate。provisional handle 使用现有 `_onEvent`、ingest filter、completion claim 与 ring cap，不另建 replay 专属路径。

这不意味着放宽 `CodexSession` 对 stale／unowned lifecycle 的接受规则，也不承诺 app-server 会 replay 哪些 wire event。修复只保证：只要 connection 将 replay 路由给 session，且 session 按既有规则接受并 emit，handle 就不会因 attach 时序再次丢失。

### 5.6 `GATE_TIMEOUT_MS` 的终态

保留默认 30 分钟及环境覆盖。正常 B1 路径中的 gate 会由 handle 立即 `pinGate()`，因此 timer 被取消，timeout 数值不影响正常待答 gate。

它仍有纵深价值：connection 被非 MCP caller 直接使用、未来 hook 漏接、handle 构造抛错、或新的 session 使用者没有 pin policy 时，server-request 最终仍能 safe-default，而不是永久悬挂 transport promise。文档应把注释从“deferred deep fix 的窗口缓解”更新为“orphan/unmanaged gate backstop”，但不改变默认值。

## 6. 公共契约影响

### 6.1 推荐组合

- 深修 A 采用 A0：**无 MCP 公共工具 schema 变化**。既有“subagent pure-pull、top-level push”契约得到确认并继续机械守护。
- 深修 B 采用 B1：**无 MCP 公共工具 schema 变化**。改变的是 `CodexConnection.resumeThread()` 与 manager 之间的内部生命周期接口、resume 失败清理语义和事件可达性。
- 工具总数仍是 11 个低层 + 6 个高层，共 17 个；29 Tier 门禁保持。

### 6.2 若用户选择 A1／A3

`ll_poll` 增加 `consumer_id`、`include_pushed` 或任何同类字段，均是公共工具契约变更，必须由用户显式批准并同步 broker、vendored plugin、MCP schema、tool descriptions、README、agent instructions、17-tool contract scenarios 与 drift guard。

A1 若被批准，不应只写“每 consumer 一个 deliveredSeq”便实施。必须先把 §4.1 所列 overflow、GC、collection/reap、mode/categories ownership 全部裁决；否则应明确降格为 best-effort diagnostic replay，而不能声称修复 completion reachability。

## 7. TDD 测试大纲与 oracle

以下是实施阶段测试规格，不是逐文件实施计划。

### 7.1 深修 A：推荐 A0 的回归 oracle

1. **Pure pull completion。** `emitPush=false`，产生一个 accepted completion；第一次 poll 恰有一个对应 turn／seq 的 completion，第二次没有；`pushedFullSeqs` 从未包含该 seq。
2. **Inline rich push de-dup。** `emitPush=true` 且 completion seam 返回 true；channel 恰有一个 completion，随后即使先切 mode 为 pull 再 poll，也不返回同 seq。
3. **Push failure fallback。** completion seam 返回 false 或抛错；ring 保留 completion，poll 返回一次，证明 best-effort push 失败不吞结果。
4. **Signal-only／truncated fallback。** `push_body=false` 的 completion nudge与 truncated body 都不写 full-push de-dup ack；poll 仍返回完整 ring 内容。
5. **Pure-pull subagent contract drift。** MCP server instruction、`ll_open`／`ll_poll`／`spawn`／`recv` descriptions、broker／plugin README 与 `codex-driver` instruction 均含等价的 routing-wall 约束。oracle 断言语义关键短语，不 byte-pin 整段 prose。
6. **Phase 3 exactly-once。** normal completion 与 synthetic timeout 竞争时，仍只有一个 terminal claim、一个 ring completion、最多一个 rich push；本设计不得触碰该 oracle。
7. **Reap 语义不漂移。** rich push ack 仍收取 legacy inline completion；pure pull 只有 poll 到 latest completion 才 collected。A0 不引入第二 collection authority。

若用户裁决 A1，还必须先增加以下失败测试，再实现：两个 named consumer 独立水位；legacy consumer 跳 pushed seq 而 named consumer可见；每 consumer overflow notice；consumer cap/TTL；id 冲突；named cursor 与 latest completion collection/reap 的裁决；handle mode/categories 共享的明确 oracle；ring 被 reap 或 overflow 后返回显式 gap，绝不能伪装成“没有新事件”。

### 7.2 深修 B：接缝顺序与 gate 可答 oracle

1. **订阅先于 RPC。** fake client 在 `THREAD_RESUME` request 入口断言 session 已在 connection Map 且 provisional handle listener 已挂；若顺序相反测试立即失败。
2. **同步 gate replay。** fake client 在 resume request 进行中通过 connection 的 server-request handler 注入 gate，保存返回 promise但不阻塞 resume response。resume 成功后断言：session gate 存在；对应 timer 已被 pin 为 null；handle 有且仅有一个 stable gate；poll/status 可见；`ll_answer` 能 settle 原 server-request promise为指定结构化结果。
3. **Gate exactly-once projection。** attach 成功不得重新 replay或重建 gate；ring fresh gate与 open-gate re-surface 遵循现有去重，同一 raw gate 不产生两个 stable id。
4. **非 gate replay。** resume RPC 前依序注入 message/text/token/error 或现有可接受 replay fixture；成功 publish 后 poll 按既有 ingest/categories 规则看到相同顺序与稳定 seq。被 session 既有 lifecycle acceptance 拒绝的 stale event仍不可见。
5. **Completion 不双产。** 若 replay 中存在一个被 session 接受的 terminal 序列，provisional handle 与成功 publish 是同一实例；terminal claim、ring completion、rich push 数量符合 Phase 3，不因 publish 再订阅而翻倍。
6. **RPC rejection rollback。** pre-RPC replay 一个 gate后让 resume reject；断言 provisional listener 已卸载、session Map 无 thread、manager Map 无 handle、reservation 已释放、gate promise按 safe default settle、无 label registry 成功写入；own-label resume-miss prune仍按现契约执行。
7. **RPC timeout rollback。** request 永不 resolve；timeout 后与 rejection 使用同一清理 oracle，且无 timer/listener泄漏。
8. **Attach hook failure。** provisional handle 构造或 hook 主动抛错；断言 `thread/resume` 根本未发送，pre-registered session 被回滚，无 phantom。
9. **并发同 label。** 两个并发 resume 只允许一个获得 reservation；另一方在发 RPC 前失败，不能覆盖成功 handle。
10. **并发同 thread、不同 label。** connection pre-registration 的原子 duplicate guard只允许一个 session；另一方失败且不能 close赢家 session。
11. **成功路径身份。** `resumeThread()` 返回的 session、provisional handle持有的 session、connection Map session三者引用相同；manager publish 后不重建 handle、不增加第二 listener。
12. **30 分钟 backstop 保留。** 未挂 handle 的直接 session gate仍按配置 timeout并 safe-default；正常 manager resume gate被 pin后即使推进 fake clock超过 timeout也不自动处理。
13. **全门禁。** 相关测试应并入 connection pool、MCP handle／manager、gate-yield 与 resume contract 的既有 Tier；最终 `bun test-selfcheck.mjs` 的 29 Tier 全绿，并保持 plugin vendored drift guard。

### 7.3 可选 billed 验证

$0 fake transport 可以证明顺序、pin、answerability 与 rollback。真实 app-server 是否在 `thread/resume` RPC 返回前 replay held gate仍属于 wire 行为事实；若能稳定构造 held gate，建议由主会话安排一次隔离、单次 billed probe，成功判据是捕获“RPC pending 期间到达 gate”，随后 resume返回、poll看见同 gate、`ll_answer` 成功继续 turn。该 probe验证真实时序，不是 B1 正确性的前置条件。

## 8. 待用户／主会话裁决

### D1．C1 是否改变代码与公共 API

- **选项 D1-A：接受本提案推荐，不改 cursor。** 把 pure-pull 约束认定为终态拓扑设计；用回归测试守住三消费情景中的两条受支持路径，并让误用显式失败／可诊断。
- **选项 D1-B：增加 best-effort `consumer_id` 或 replay escape hatch。** 必须承认它只在 handle/ring 尚存时补读，不是可靠交付；这是公共契约变化。
- **选项 D1-C：扩大为完整 consumer registration／receive ownership。** 统一解决 cursor、mode/categories、push ack、overflow、collection/reap；这是独立的大型规格与 ADR，不应夹带在 C1 小修中。

**主观推荐：D1-A。** 物理 push 路由已经决定支持矩阵；用状态复杂度掩盖拓扑不可能性不是“做到最好”。若用户真正需要一个 handle 的多消费者独立交付，应选 D1-C，而不是 D1-B。

### D2．resume 修复架构

- **选项 D2-A：采用 B1 session-before-RPC 同步接缝。** 推荐。
- **选项 D2-B：采用 B2 session backlog。** 只有项目明确希望把 `CodexSession` 升格为通用 replayable event source 时才值得选择；当前需求不支持这项额外语义。

**主观推荐：D2-A，并覆盖所有 session-accepted replay event。**

### D3．`GATE_TIMEOUT_MS`

- **选项 D3-A：保留 30 分钟作为 orphan/unmanaged gate backstop。** 推荐。
- **选项 D3-B：修复后恢复 120 秒或删除 manager override。** 不推荐；这会降低回归与非 MCP 使用路径的容错，却没有功能收益。

## 9. 未采纳方案记录

- 未采纳“poll 时看当前 `emitPush` 决定是否去重”：高层 poll 会先切 pull，必然使同一 inline consumer双呈现。
- 未采纳“只给 gate 加 session backlog／attach 后扫描”：根因覆盖不完整，非 gate replay继续丢，而且 gate timer/promise 与 descriptor 必须额外协调。
- 未采纳“给所有 session event 自动 buffer”：改变 `CodexSession` multicast 抽象，带来订阅 ownership、重放、容量和异常语义，超出关闭一个时序窗口所需。
- 未采纳“单加 per-consumer deliveredSeq 就宣称根治”：它没有处理 push 路由、共享 mode/categories、overflow、collected/reap，无法兑现可靠可达性。
