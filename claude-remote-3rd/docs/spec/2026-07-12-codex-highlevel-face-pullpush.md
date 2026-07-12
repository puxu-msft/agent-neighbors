# Spec — codex 高层意图面 + pull/push 模式化 + 通道级过滤

> 增量规格(在 [2026-07-12-codex-two-layer-tools](2026-07-12-codex-two-layer-tools.md) 已交付的两层化基础上)。what & why;how 见配套 plan。源在 `codex-broker`,plugin 是 drift-guarded vendored 拷贝。
>
> 关联:[两层化 spec](2026-07-12-codex-two-layer-tools.md)、[ADR-034](../decisions/2026-07-04-codex-mcp-face.md)、[ADR-0001 channel-push](../../../docs/decisions/0001-channel-push-reliability.md)。

## 1. 动机

两层化(已交付)把工具面分成低层 `ll_*` 原语 + 高层 `spawn`/`await`,但高层**只覆盖一次性异步委派**(场景 3)。交互驱动(逐条对话)、异步逐条、resume 续聊全都只能用低层 `ll_*` 拼——高层缺失,常用意图的参数面太重。同时,原「阻塞收取(TaskOutput 式 await)」范式在 channel push 面前是多余的:push 已是可靠主通道,异步交付不必靠阻塞轮询。

本增量做四件事:
1. **补全高层意图面**:6 个裸名(spawn/send/poll/recv/stop/resume)覆盖交互 + 委派全场景,各是低层原语的常用组合。
2. **删除阻塞收取范式**:push 是唯一的高层异步交付通道;不再有「阻塞等 turn 完成收蒸馏结论」。
3. **pull/push 运行时模式化**:push 开关/过滤从「`ll_start` 构造时定」改为运行时可切换(`ll_recv_mode`)。
4. **通道级统一过滤 + message 重定义**:内容过滤(`categories`)pull/push 共用一套、有状态;`message` 收窄为「定向发给 claude 的消息」,codex 干活的非定向输出归 `text` 类;删除 `push_filter`(sentinel 判定上移到类别层)。

## 2. 目标 / 非目标

**目标:**
- 高层 6 裸名意图面 + 低层 11 原语,两层清晰映射。
- push 唯一高层异步交付;pull/push 运行时切换。
- `categories` 通道级统一过滤(pull+push 共用、persist 在 handle)。
- `message` = 定向给 claude;新增 `text` = 非定向 assistant 输出。
- `ll_start` → `ll_open`(它只开 handle、不起 turn)。

**非目标(YAGNI):**
- 高层不暴露阻塞等待入口(`ll_await` 保留为低层原语,不做高层裸名)。
- 不做 per-turn 过滤覆盖(过滤是 handle 级状态)。
- 不改 codex app-server wire 协议、不改 sandbox/approval/identity 透传语义。

## 3. 工具面

### 3.1 低层 `ll_*`(11 原语,全参数面 / 逃生舱)

| 原语 | 职责 | 变化 |
|---|---|---|
| `ll_open` | 开 handle(不起 turn),身份/sandbox/approval 透传 + `label`/`keep_alive`/`reap_mode`/`ingest_categories` | **原 `ll_start` 更名**(不再"start a turn") |
| `ll_send` | 注入文本:idle→`turn/start` / running→`turn/steer` | 不变 |
| `ll_answer` | 结构化答一个 held gate | 不变 |
| `ll_interrupt` | 取消活跃 turn | 不变 |
| `ll_poll` | **纯拉一次**:按 handle 当前过滤状态抽干 ring;无副作用 | **去掉 `categories` 参数**(过滤归 `ll_recv_mode` 状态);**去掉停推副作用** |
| `ll_recv_mode` | 切 pull/push 模式 + 设通道级过滤(见 §4) | **新增** |
| `ll_status` | 查**单个** handle 状态(活/turn 状态/idle 时长/open gates);纯只读 | **新增** |
| `ll_await` | **阻塞等到任何状态变化**(turn 启动/完成/撞 gate/连接死/idle↔running),返回新状态、不带蒸馏结论 | **语义反转**(旧:阻塞收蒸馏结论 → 新:阻塞等状态变化) |
| `ll_stop` | 关 handle | 不变 |
| `ll_list` | 枚举**所有** handle 概览 | 不变(与 `ll_status` 并存,粒度不同) |
| `ll_resume` | 重挂持久 thread | 不变(参数含 reap_mode/ingest_categories,§7.1 两层化已补) |

### 3.2 高层(6 裸名,常用意图封装)

```
spawn  == ll_open + ll_recv_mode(push=true, categories=控制面默认, push_body=true) [+ 可选首轮 prompt via ll_send]
send   == ll_send + ll_answer + ll_interrupt          (统一输入,按参数分派,空调用报错)
poll   == ll_recv_mode(pull + 按需设 categories) + ll_poll(按当前规则拉一次)
recv   == ll_recv_mode(push + 按需设 categories) + ll_status(状态快照)
stop   == ll_stop
resume == ll_resume + ll_recv_mode(push=true, categories=控制面默认)   (高层 resume 续聊默认进 push,与 spawn 一致)
```

- **`spawn`**:起会话的高层入口。开 handle + 立即进 push 模式 + 一组最佳默认过滤(见 §5),可选首轮 `prompt`。对比裸 `ll_open`(默认 pull、全手动)。
- **`send`**:统一输入通道(§6)。
- **`poll`**:进 pull 模式(停推)+ 拉一次。`recv`:进 push 模式(开推)+ 回状态快照。两者对称——都先 `ll_recv_mode` 切模式(方向相反),再接一个「回什么」的原语(poll 接 `ll_poll` 回事件 / recv 接 `ll_status` 回状态)。
- **`resume`(GPT MAJOR-4 修正)**:高层 `resume` 是「续聊」意图,应与 `spawn` 一致默认进 push 模式(`ll_resume + ll_recv_mode(push=true)`),而非裸 `ll_resume` 的 pull 默认。这样「高层 resume 续聊」的 push 行为与 spawn 一致,不因低层默认漂移。低层 `ll_resume` 保持 pull 默认(全手动)。
- `ll_await` **无高层裸名**——低层原语直接服务高级开发者 / 收不到 push 的场景(但 subagent 推荐用 `poll`)。低层不必都有高层映射。

### 3.3 工具总数

低层 11 + 高层 6 = **17 个工具**(部分名字高低层各一份:send/poll 等)。

## 4. pull/push 模式化 + 通道级过滤

### 4.1 `ll_recv_mode` — 模式切换器 + 过滤设定

`ll_recv_mode({ handle, mode?, categories?, push_body? })`:
- `mode`:`"pull"`(停推,poll 拉)/ `"push"`(开推,实时经 channel 交付)。省略 = 只改过滤不改模式。
- `categories`:**通道级内容过滤**(见 §4.2),persist 在 handle;pull 和 push **共用同一套**。省略 = 不改现有。
- `push_body`:推送是否带正文(true)还是仅 wake-nudge(false,正文走 poll)。推送专属,不影响 pull。

一次设定,`ll_poll`(pull)和 push(mode=push 时)都遵守同一 `categories`。

### 4.2 内容类别体系(message 重定义)

**强制核心(过滤永远通过,pull+push 恒收):**
- `message` — **带 `⟦to-claude⟧` sentinel、定向发给 claude 的 agentMessage**(重定义:不再是"全部 agentMessage")。这是 codex **主动喊话给 claude** 的独立流,**总是送达**(恒过滤)。
- `completion` — **turn 完成帧**:携带蒸馏结论文本(text 尾部 join)+ status + tokens + errors。**既 push 也写进 ring**(见 §4.5),故 subagent 也能经 `ll_poll` 拉到。恒过滤。
- `gate` — 审批门(走 gate map,不经 ring filter)
- `error` — 错误

**控制面(出口恒过,入口可挡):**
- `lifecycle` — turn-started/completed、token-usage、compacted

**可选富内容(默认关,opt-in):**
- `text` — **不带 sentinel、codex 干活的非定向 assistant 输出**(codex 的实际工作产物 / 过程播报)。**它的尾部(turn 收尾那几份)构成"蒸馏结论"**(见 §4.5)。
- `reasoning` / `command` / `file-change` / `mcp-tool` / `plan` — 富内容轨迹

**归一化变化(events.mjs):** `agentMessage` item 按有无 sentinel `⟦to-claude⟧` 分流:带→`message` 类别、不带→`text` 类别。sentinel 判定从"push 时过滤"上移到"归一化分类"。

### 4.5 蒸馏结论 = text 尾部;完成帧写 ring(BLOCKER-1/2 修正)

**两条语义不同的输出流,别混:**
- **`message`(主动定向)**:codex 主动对 claude 说的话,**恒送、独立通道**(恒过滤,push 恒推 / poll 恒出);**不掺进蒸馏结论**。
- **`text`(自言自语)**:codex 干活的非定向产出;**turn 结束前的最后一份 / 连续几份 text = 蒸馏结论**(最终产物)。

**累积器只收 `text`(不收 message):** 现状累积器吃 `EVENT.MESSAGE` 喂 `lastFinalizedSnapshot`。新模型累积器**改吃 `text` 类**、不收 message。理由——message 走**恒送独立通道**,不会丢;把它塞进结论是冗余(同一内容双份:恒送通道一份 + 结论里一份)。结论专指「text 干活输出的收尾产物」,主动喊话不是「结论」而是「喊话」,各走各的通道。

> **MAJOR-A 裁决(驳回评审的「结论会空」担忧,record-not-adopted):** 评审担心「codex 把最终交付打 `⟦to-claude⟧` tag → 落 message → text 尾部结论空 → 内容丢」。**驳回:结论帧空 ≠ 内容丢失。** message 恒送——若 codex 把交付打 tag,该内容**经 message 通道可靠送达**了,只是以 `<message>` 形式而非 `<completion>` 形式到达。「结论」是独立于 message 的概念(text 收尾产物),不因 codex 打 tag 而丢内容。故不采纳评审的 (A)(message∪text,会造成内容双份)与 (B)(重定义 sentinel 约定),累积器只收 text。

**分类契约 vs 分流手段(口径统一,GPT MAJOR-2):** 区分两层,别混:
- **外部消费硬契约(不可换)**:`message`/`text`/`completion` 的**分类语义**(主动定向 / 自言自语 / 结论)+ 消费者「读两处」+ completion 空时带 `message_refs` 引用(§10.4)——这些是**外部消费协议的硬契约**,任何消费者依赖它,不可悄悄改。
- **分流信号实现(可换,但须保等价)**:「codex 侧怎么产生 message vs text 的区分」当前用 sentinel `⟦to-claude⟧`,**这一层实现可换**(将来换 codex 原生 recipient 字段等),但**换实现必须保留等价的外部分类语义**——即换了信号,message/text 的契约和 message_refs 引用照旧成立。
- 一句话:**分类语义 + 双通道引用 = 硬契约;产生分类的信号 = 可换实现(须等价)**。不再有「sentinel 纯软约定/可透明替换」的说法(那与硬契约矛盾)。归一化 `events.mjs` 当前按 sentinel 分流。

**完成帧写进 ring(解 subagent 能力真空,BLOCKER-2):** 现状 spawn 完成帧只经 `_pushCompletion` **push**(subagent 收不到,路由墙),`ll_poll` 只读 ring、从不读 `lastFinalizedSnapshot`——故 subagent 拿不到折叠结论。修正:完成帧**除 push 外,也无条件写一份进 ring**(`completion` 类别,强制核心恒过)。subagent `ll_poll` 从 ring 拉到带结论文本的完成帧。

> **MAJOR-B 裁决(去重 seam,采纳评审):** ring 写入**无条件**(subagent 命脉,绝不 gate)。去重用**消费者作用域**的 `pushedFullSeqs` 先例(handle.mjs:102/386-388/498),**不用**生产者侧 `_pushedCompletions`——后者若 gate 掉 ring 写入,收不到 push 的 subagent 又被剥夺 ring 帧 = 能力真空复活。做法:completion 无条件写 ring;内联 driver 既收 push 又 poll 时,`poll` 按 `pushedFullSeqs` 式机制跳过已 push 的 completion seq(避免内联者重复呈现)。

> **实施须落点(修正 B-3 + GPT 复审接线):** ① 完成帧写 ring 时不走 `categoryFor`,须**手工打 `category:"completion"` 标签**。② **completion 生产者唯一化(GPT 复审)**:completion 帧的**唯一生成点 = 通用 `TURN_COMPLETED` 路径**——任何 turn(spawn 或 `ll_open+ll_send` raw)完成时,在该路径合成 completion 帧(结论=text 尾部)**写 ring**;是否**额外 push** 由该 handle 当前 push 开关决定(push mode 开则推,pull 则只写 ring)。**删除 `manager.spawn` 私有 `_pushCompletion` 的正常完成推**——spawn 私有 listener 只保留 timeout / death-backstop 兜底(app-server 死时补一帧),正常完成交给通用路径。这样**唯一生产者、不双推、不乱序**。③ **`collected` 语义迁移(GPT MAJOR-1)**:现状 `collected` 只在 `manager.await` 返回 snapshot 时置 true。删阻塞收取后,`collected` 改由 **completion 帧被 poll 拉出 / 被完整 push 送达**时置 true(completion 消费即视为已收取)。reap 判据读这个新 `collected`。未 collected 的 handle 至少存活 grace(`idleStaleMs`)。

### 4.3 删除 `push_filter`

旧 `push_filter`(all/tagged/gated-only)的 `tagged` 语义(只推 sentinel 消息)现在**由类别边界表达**:「只推定向」= categories 含 `message`(它强制核心、默认就含)。故:
- **删除 `push_filter` 参数**、handle 的 `pushFilter` 字段、`_filterAllows`/`hasSentinel`-based 推送门。
- push/pull 内容完全由 `categories` 统一控制。
- `push_body`(带正文 vs nudge)保留——它是正交的「正文/信号」选择,非内容过滤。
- 旧 `all`(推 chatter)= categories 加 `text`;旧 `gated-only`(只推门)在新模型下:message/completion/gate 强制恒过,**无法表达"连定向 message 都不推"**——判定:定向 message + 完成帧恒推是合理默认(定向给你的话、最终结论不该被压掉);若确需再引入「push 时排除强制核心」旋钮,列 backlog(§9)。

### 4.4 过滤状态语义 + 游标 + 切模式时序

- `categories` 是 handle 级**持久状态**,由 `ll_recv_mode` 设定/修改,`ll_poll` 与 push 都读它。
- 默认(未经 `ll_recv_mode` 设过):强制核心 + 控制面 lifecycle(即 message+completion+gate+error+lifecycle),富内容(text/reasoning/…)不收。
- `ll_open` 可用 `ingest_categories` 限制**入口**(什么写进 ring);`ll_recv_mode` 的 `categories` 控**出口**(pull/push 读什么)。入口默认全收(richest-context-flow),出口默认核心+lifecycle。

**游标语义(GPT 评审 B-1 修正,改回即时视图):** 单一 `deliveredSeq` 游标(handle.mjs:160/509)**无法**实现「跳过不推进、后续可回溯」——跳过的早 seq 与读出的晚 seq 之间,单游标必二选一(丢内容 or 重复交付)。真要「跳过可读回」需 per-category 游标数据结构,复杂度不值。**定为即时视图:出口 filter 跳过的事件照常推进游标、不可回溯**(与两层化现状一致)。含义:若 `ll_recv_mode` 设窄 categories(如只 message),期间 ring 里的 text/reasoning 被游标越过、后续放宽也读不回。想深挖富内容须**先**设好 categories 再 poll(别先窄后宽期待回溯)。这是有意的简单性取舍——ring 有 `MAX_BUFFERED` 上限本就不保证无限回溯,即时视图与之一致。

**切模式时序(MAJOR-2):** `ll_recv_mode` 切 pull↔push **只影响之后的交付,不重放已缓冲事件**。切 push 时:ring 中此前未 poll 拉走的缓冲事件**不补推**(仍在 ring,可 poll 拉);push 只推切换后新产生的。切 pull 时:停推,后续 `ll_poll` 从 `deliveredSeq` 拉。即:ring 单一真源,pull/push 是两个读视图,切换不搬运已缓冲数据。

**多消费者 / handle 共享(GPT 评审 B2 —— 已知限制,知情接受):** `categories`/`mode`/`deliveredSeq` 都挂 handle 级共享状态。GPT 两轮指出「默认不共享靠不知道 id」不成立:`ll_list`(manager.mjs:708)枚举**所有** handle、id 是可预测的 `codex_N`,同会话内主+subagent 共享同一 manager Map,任何角色都能发现并驱动任意 handle。故**存在真实互踩**:同会话内一个角色 `poll`(切 pull)会关掉另一角色依赖的 push、推进共享游标。

**决策(用户裁决):不为此加隔离机制(owner/lease/per-consumer),知情接受此限制,将来真遇到问题再讨论。** 理由与缓解:
- 跨会话物理隔离(各自独立 server 进程 + handle Map),互踩只可能在**同一会话内**。
- 同会话内**依赖 push 的只可能是会话顶层的那一个 driver**(push 只落顶层、subagent 收不到自己的 push,记忆铁律)——所以「被 poll 关掉 push」的受害者至多一个、且是顶层自己派生的 subagent 造成的,属自招、可自我协调。
- 缓解(非机制,纪律层):`poll`/`ll_poll` 工具描述**须警告**「切 pull 会停推、影响共享此 handle 的其他角色」;`ll_status` 回显当前 mode 便于诊断;共享 handle 的协作场景(codex-driver 面)由派发方约定谁管 mode。
- **列入已知限制**(见 §9),真出问题再引入 owner/lease 或 per-consumer 状态。这符合「功能优先、风险知情不阻塞」——互踩是可诊断、可协调、影响面小的运营问题,不是数据损坏。

### 4.6 呈现层格式(结构化块)

pull/push 交付的输出**呈现为带归属的结构化块**(不是扁平文本流),每块标注 handle / 类型 / turn:

```
<codex handle=…>
  Status Changed: running → completed
</codex>
<codex handle=…>
  <message id=… turn=…> … </message>       # 主动定向(codex 说给 claude)
</codex>
<codex handle=…>
  <text id=… turn=…> … </text>             # 自言自语(干活输出)
</codex>
<codex handle=…>
  <gate id=…> … </gate>                     # 审批门
</codex>
<codex handle=…>
  <completion turn=…> … </completion>       # 蒸馏结论(text 尾部)
</codex>
```

- 呈现层与分类语义正交:块类型(`<message>`/`<text>`/`<gate>`/`<completion>`/status)直接对应类别,让消费者一眼看清「哪个 handle、什么类型、哪个 turn」。
- 这是 push 帧与 `ll_poll` 输出的统一呈现契约;`ll_status`/`ll_list` 有各自的状态呈现(非事件块)。
- 具体标签集与嵌套细节在 plan 阶段定死(含转义、多 handle 交错、id/turn 字段来源)。

## 5. spawn 默认过滤

`spawn` 内部 `ll_recv_mode(push=true, ...)` 的默认:
- `categories` = 控制面(`message` + `completion` + `gate` + `error` + `lifecycle`)——定向喊话 + 最终结论帧 + 门 + 错误 + turn 边界。富内容(text/reasoning/command/…)默认不推。
- `push_body` = true。
- 可被 `spawn` 参数覆盖(开始就允许设置过滤)。

**噪音基线(MAJOR-4,删 push_filter 后的明确决策):** 旧 spawn 内部强制 `push_filter:"gated-only"`(mid-turn 不推 body、只在完成/撞门推)。删 push_filter 后新基线 = 上述控制面带 body 实时推:codex **主动喊话(定向 message)实时推**、门/错误/turn 边界推、**完成帧(结论)推**;干活细节(text/命令/推理)不推(想看再 poll)。这是有意的新噪音特性——比旧 gated-only 多了「定向 message 实时推」(符合「message 总发回 claude」),但仍不推非定向干活噪音。

直觉:「委派一个活,它主动喊话 / 门 / 错误 / turn 进展 / 最终结论都实时推给我,干活细节(text/命令/推理)不吵我、想看再 poll」。

## 6. `send` 统一输入(按参数分派,互斥)

`send({ handle, ... })` 按**互斥**的意图参数分派——**恰好一个**意图参数,否则报错(GPT 评审 MAJOR-3:删除自相矛盾的「优先级」说法,统一为互斥校验,不猜):

```
send({handle, text})                        → 注入/steer(ll_send)
send({handle, gate_id, decision, input?})   → 答门(ll_answer)
send({handle, interrupt:true})              → 打断(ll_interrupt)
```

- **恰好一个意图参数**:`text` / `gate_id` / `interrupt:true` 三者**必带且只带一个**。零个 → 报错「须带 text 或 gate_id 或 interrupt」;多个 → 报错「意图冲突,只带一个」。**无隐式优先级**(zod schema 用 oneOf 表达互斥)。
- **边界定义(GPT MAJOR-3 追加,消除未定义行为)**:`gate_id` 带但 `decision` 缺 → 报错(答门必须带 decision,不默认 approve);`interrupt:false` **不算**意图参数(等同不带,须另带 text/gate_id,否则空调用报错);`text:""` 空串**算**有效意图(起一个空 steer,交给 codex);`gate_id + input` 但无 `decision` → 报错。
- **文档强调**:`send` 带 `gate_id` 是「答那道 pending 门」(定向回复某 server-request),不带就是「起话/steer」;别把答门当普通文本 send(那样 gate 不 resolve、turn 卡到超时)。
- 低层 `ll_send`/`ll_answer`/`ll_interrupt` 保留独立(高级用户要精确控制、不走隐式分派)。

## 7. 移除阻塞收取范式

- 删除旧 `manager.await` 的「阻塞等 turn 完成 + 返回蒸馏结论」(raceTurnCompletion 收结论那套)。
- 高层无阻塞收取;`spawn` 结论经**双路**交付:①**push 完成帧**(内联直驱)②**ring 里的完成帧**(见 §4.5,`completion` 类别,subagent `ll_poll` 拉)。
- **subagent(收不到 push,路由墙)**:用 `poll` 拉到 ring 里的**完成帧**(带蒸馏结论文本)——能力真空已消除(BLOCKER-2)。不必靠阻塞工具。
- `ll_await` 语义反转为「阻塞等状态变化、返状态」——它**不收蒸馏结论**(结论走完成帧),是"等事件省忙轮询"原语。它有真实消费者:高级用户 / 想阻塞等到「turn 完成/撞门/连接死」再动作、而非 sleep 轮询的场景。蒸馏结论本身经完成帧(push 或 ring)交付,不再需要一个「阻塞收结论」工具。
- **未收取 completion vs reap 时机(GPT MAJOR-1 修正)**:completion 帧写在 handle 的 ring(内存),而 `after-completion` handle 到期会被 watchdog reap(handle.mjs:236 `isReapEligible` + manager reap→closeThread),ring 随之消失。删了 reap-persist 后,若 push 没送达(subagent)且消费者也没及时 poll,completion 会随 reap 丢。**修正**:`after-completion` 的 reap 判据**必须要求 completion 已被收取**(现状 `isReapEligible` 已有 `collected` 语义:被 poll/收取过才 reap-eligible;未收取的靠 grace `idleStaleMs` 兜底)。定为:**未收取的 completion,handle 至少存活到 `idleStaleMs` grace,给消费者 poll 的机会**;grace 后仍未收取才 reap(那是消费者自己没来收,可接受)。想要「委派了但很久才回来收」的场景:用 `keep_alive`(until-stop,永不自动 reap)或记住 label/thread_id 事后 `resume + 问`(codex 上下文还留着结论)。即:结论不丢的保证 = collected-gate + grace + keep_alive/resume 三层,而非持久快照。

## 8. 兼容性 / 迁移

**破坏性(无 alias):**
- `ll_start` → `ll_open`(改名)。
- 删除 `push_filter` 参数(ll_open/ll_resume/spawn 上)。
- `ll_poll` 去掉 `categories` 参数。
- `ll_await` 语义反转(旧阻塞收结论的调用不再成立)。
- 新增裸名 `send`/`poll`/`recv`(以及 `spawn` 语义扩展为 ll_open+recv_mode)。
- `await` 高层裸名**删除**(改名/语义已并入 `recv` + 移除阻塞)。

**受影响面(sweep,同两层化 §7.1 纪律——活引用改 / 历史留 / 用户 WIP 避开):**
- broker src(events/handle/manager/tools/_build-server)+ vendored;两侧 test-selfcheck 的工具名单 + 计数(11 低层 + 6 高层)+ 契约 scenario;plugin.json/marketplace.json/活文档/agents/skills。
- events.mjs 归一化:agentMessage 按 sentinel 分流 message/text。
- handle.mjs:emitPush/categories 改为运行时可变(setter);删 pushFilter/_filterAllows;`_ingestAllows`/`_consumeAllows` 读 handle 的过滤状态。
- manager.mjs:新增 recv_mode/status;await 反转;poll 去 categories 参数。

**工具迁移矩阵(GPT MINOR-3,降 sweep 漏项 + 澄清语义):**

| 旧(两层化) | 新 | 阻塞? | 改 mode? | 产 completion? |
|---|---|---|---|---|
| `ll_start` | `ll_open` | 否 | 否 | 否(只开 handle) |
| `ll_send` | `ll_send` | 否 | 否 | 是(turn 完成时) |
| `ll_poll`(带 categories) | `ll_poll`(无 categories,读 handle 态) | 否 | 否 | —(读) |
| `ll_await`(阻塞收结论) | `ll_await`(阻塞等状态变化) | **是** | 否 | 否(返状态) |
| `ll_answer`/`ll_interrupt` | 同名 | 否 | 否 | — |
| `ll_stop`/`ll_list`/`ll_resume` | 同名(resume 见 MAJOR-4) | 否 | 否 | — |
| — | `ll_recv_mode`(新) | 否 | **是** | — |
| — | `ll_status`(新) | 否 | 否 | —(读状态) |
| `spawn`/`await`(高层) | `spawn`(=open+recv_mode+send)、`send`/`poll`/`recv`/`stop`/`resume`(新裸名) | 否 | poll/recv/spawn/resume **是** | spawn/send 是 |

> `await` 高层裸名**删除**;高层收结论改为 push 完成帧 / poll ring completion(所有 turn 都产)。

## 9. 未决 / 风险

- **多消费者 handle 互踩(已知限制,知情接受 —— 见 §4.4)**:同会话内共享 handle 时,一个角色 `poll` 切 pull 会关掉另一角色依赖的 push。用户裁决不加隔离机制,靠纪律 + 工具描述警告 + `ll_status` 诊断;真出问题再引入 owner/lease 或 per-consumer 状态。影响面小(至多一个顶层 driver、自招可协调)、非数据损坏。
- **sentinel 遵守度(codex 侧实现风险,非契约软化)**:message/text 分类语义是硬契约(§4.5),但当前**产生分类的信号**靠 codex 加 `⟦to-claude⟧`。codex 不配合(不加)则定向喊话落 `text` 被默认过滤——**这是 codex 侧实现遵守度问题,不是契约软**(契约仍硬:消费者按 message/text + message_refs 消费)。缓解:`base_instructions`/spawn 默认 soul 强化约定;billed 真机验遵守度;将来可换更鲁棒信号(须保等价语义)。
- **过滤状态化的可发现性**:`ll_poll` 不再带 categories,过滤是隐藏的 handle 状态——消费者可能忘了自己设过什么。`ll_status` **必须回显**当前 mode + categories(落到 `ll_status` 契约)。
- **「只推门、连定向 message/完成帧都不推」表达不了**:新模型下 message/completion/gate 强制恒过。判定为合理默认(定向喊话 + 最终结论不该被压掉)。若确需再引入「push 时排除强制核心」旋钮,列 backlog。
- **completion 双写去重(见 §4.5 MAJOR-B)**:ring 无条件写;去重用消费者作用域 `pushedFullSeqs` 式机制(内联 driver poll 时跳过已 push 的 completion seq),**不用** `_pushedCompletions` gate ring 写入。已在 §4.5 定死,此处仅索引。

## 已解决(评审 BLOCKER/MAJOR,记录处理)

- **BLOCKER-1**(message 重定义清空累积器)→ §4.5:累积器改收 `text` 类,蒸馏结论 = text 尾部;message 独立恒送。
- **BLOCKER-2**(subagent 拿不到结论)→ §4.5:完成帧写进 ring(`completion` 类别),subagent poll 可得。
- **MAJOR-1**(游标丢富内容)→ ~~§4.4 出口跳过不推进游标~~ **被 GPT B-1 推翻**:单游标实现不了「跳过不推进」,改回即时视图(见下 GPT-B1)。
- **MAJOR-2**(切模式时序)→ §4.4:ring 单一真源,切换只影响之后交付、不搬运不重放。
- **MAJOR-3**(工具膨胀)→ 保留 stop/resume 裸名(用户裁决:一致性优先,交互全程不混 ll_)。
- **MAJOR-4**(spawn 噪音)→ §5:明确新基线 = 控制面 + completion 带 body 推,定向 message 实时推、干活细节不推。
- **MAJOR-A(第二轮复审)**(message/text/completion 与 sentinel 约定矛盾)→ §4.5 驳回:结论帧空≠内容丢(message 恒送);累积器只收 text;message/text 是稳定分类契约、sentinel 是可换手段。
- **MAJOR-B(第二轮复审)**(去重 seam 选错)→ §4.5 采纳:ring 无条件写,消费者作用域 `pushedFullSeqs` 去重,不用 `_pushedCompletions` gate ring。

### GPT 异血统评审(第四轮,3 BLOCKER + 4 MAJOR — Claude 三轮共同盲区)

- **GPT-B1**(单游标实现不了「跳过不推进」)→ §4.4:改回**即时视图**(跳过即推进、不可回溯);放弃 per-category 游标复杂度。**推翻上面 MAJOR-1 的旧方案**。
- **GPT-B2**(多消费者共享 handle 互踩)→ **两轮后定为已知限制、知情接受**(§4.4/§9):`ll_list`+可预测 id 使「默认不共享」不成立,用户裁决不加隔离机制、靠纪律+诊断,真出问题再议。降级 BLOCKER→已知限制。
- **GPT-B3**(高层 raw 交互默认「completed 但无内容」)→ §4.5:**所有 turn 都产 completion 帧写 ring**;复审后**生产者唯一化**(通用 TURN_COMPLETED 路径唯一生成,删 spawn 私有正常完成推、只留 timeout 兜底,不双推)。
- **GPT-MAJOR-1**(reap 丢未收取结果)→ §7 + §4.5:`collected` 语义从 await 迁移到「completion 被 poll/push 收取」;reap 判据读新 collected + grace + keep_alive/resume。
- **GPT-MAJOR-2**(sentinel 是外部协议)→ §4.5 口径统一:分类语义+message_refs 双通道=硬契约,产生分类的信号=可换实现(须等价);§10.4 completion 空带 message_refs。删「sentinel 纯软约定」矛盾表述。
- **GPT-MAJOR-3**(send 优先级 vs 冲突自相矛盾)→ §6:删优先级,统一互斥校验(恰好一个意图参数)+ 边界定义。
- **GPT-MAJOR-4**(resume 无 push 语义)→ §3.2:高层 resume 默认进 push(与 spawn 一致)。
- **GPT-MINOR**(呈现层可伪造 / 迁移矩阵)→ §10.5 呈现层不可伪造边界写进 spec;§8 加工具迁移矩阵。
- **呈现层格式**(用户新增)→ §4.6:`<codex handle><message>/<text>/<gate>/<completion>/status` 结构化块。

## 10. 实现契约(终复审 MINOR,plan 须逐条落 Phase)

终复审判定「可放行进 plan」,剩 5 条实现接线落点,plan 必须显式列入对应 Phase:

1. **`categoryFor` 去硬编码(最易漏、漏则分流静默失效)**:现状 `events.mjs:213` `EVENT.MESSAGE→CATEGORY.MESSAGE` 写死。sentinel 分流后同一 agentMessage 可能是 message 或 text,**分类必须由 sentinel 判定驱动**——`normalizeNotification`(分流成 message/text 事件)+ `categoryFor`(读事件已带的 category,不再对 MESSAGE 硬编码)两处同步改。这是机械改名最易遗漏、却会让整个 message/text 分流失效的一处。
2. **累积器判据 + 位置**:现状喂累积器在 `handle.mjs:359-364` 键 `event.kind===EVENT.MESSAGE`。改为**按 `category==="text"` 累积**,且必须仍**位于 ingest gate(~378-380)之前**(否则 text 被 ingest 过滤时结论快照空)。当前该块确在 gate 前,保持位置、只改判据。
3. **跨层 seq 去重 seam**:completion 帧由 `_pushCompletion`(manager 层,manager.mjs:786)push,而 `pushedFullSeqs` 是 handle 层按 ring `this.seq` 记(handle.mjs:387)。实施须让「completion 写 ring 分配 seq」与「push 该帧」在同一路径把该 seq 记进 `pushedFullSeqs`——plan 写死:哪个 seq、谁记、何时记(别只散文提)。
4. **消费者「读两处」硬契约 + completion 空时带 message 引用(GPT MAJOR-2 强化)**:codex 打 tag 时交付落 `message` 流、`completion` 帧可能空。GPT 指出 sentinel 已不是「可透明替换的内部手段」而是**外部消费协议的一部分**,须写成硬契约而非风险项:(a) completion 帧**为空且本 turn 有 message** 时,帧带 `see_messages:true` / `message_refs:[seq…]` 显式指向,而非让消费者猜「是不是真没产出」;(b) 呈现层(§4.6)`<completion>` 空且有 message 时渲染指引「本轮交付见上方 `<message>` 块」;(c) tools.mjs:282 的 `(codex produced no assistant message)` 话术须改为区分「真无产出」vs「产出在 message 流」。这样消费者无需靠约定猜双通道。
5. **呈现层不可伪造边界(GPT MINOR-2 升级为契约)**:`<codex><message>/<text>/<gate>/<completion>` 是给**另一个 LLM(Claude)消费的控制面格式**,而被驱动的 codex 能输出任意文本(可自然或恶意产生 `</completion>`、`<gate>` 片段)。转义/CDATA/JSON-envelope **不是 plan 细节,spec 层须规定不可伪造边界**:codex 正文一律经转义(如 `<`→`&lt;` 或整体 JSON-string 包裹),使 codex 无法注入伪造控制块。plan 定具体编码,但「边界不可伪造」是 spec 契约。
5. **删除 reap-persist 持久快照(用户裁决)**:`getSnapshot`(manager.mjs:209)**从无调用者**、写入端只在 reap 落盘,是「为省一次 resume 而预存、却从未接线、还只存 text 不全」的冗余机制。而 `ll_resume` 恢复的是 codex thread 完整对话 rollout(含此前所有 assistant 输出),**能从上下文还原结论、且更全(含 message 交付)**——「事后拿回结论」的正路是 `resume + 问`,不是读持久快照。故**删除**:`upsertSnapshot`(manager.mjs:193)/`getSnapshot`(:209)定义、reap 时的落盘(:402)、`_backgroundSnapshot`(:766)与 `_spawnTurnId`(:749)provenance 机制。删除面内聚、无外部依赖(getSnapshot 无调用者)。§10.5 原「快照=text 结论、message 不落盘」的纠结随之消失(根本不留快照)。

## 11. 测试策略

- 归一化:agentMessage 带/不带 sentinel → message/text 分流;categoryFor 一致。
- **累积器只收 text(B-1)**:累积器喂 `text` 类、不喂 message;蒸馏结论 = text 尾部;message 不进 lastFinalizedSnapshot(走恒送)。codex 把交付打 tag→落 message→completion 帧 text 可能空但内容经 message 送达(不算丢)。
- **完成帧写 ring(B-2)**:completion 无条件写 ring(`completion` 强制类别)+ push;subagent poll 拉到带结论文本的完成帧;内联 driver 既 push 又 poll 时按 pushedFullSeqs 跳过、不重复。
- ll_recv_mode:切 pull/push + 设 categories 生效于后续 poll 与 push;push_body 独立。
- ll_poll:纯拉、无停推副作用、读 handle 过滤状态;**即时视图——出口跳过事件照常推进游标、不可回溯(GPT-B1)**;想深挖富内容须先设 categories 再 poll。
- **切模式时序(MAJOR-2)**:切 push 不补推已缓冲、切 pull 从游标拉、不丢不重。
- 呈现层:push/poll 输出为 `<codex handle><message>/<text>/<gate>/<completion>/status` 结构化块。
- ll_status:单 handle 状态字段 + **回显当前 mode/categories**;ll_list 仍枚举全部。
- ll_await:阻塞到状态变化返回、不带蒸馏结论;各类状态变化(启动/完成/gate/死)都唤醒。
- send 分派:三形态 + 空调用报错 + 冲突报错。
- spawn:= ll_open+recv_mode(push,默认过滤) 等价;默认推 message+completion+gate+error+lifecycle 带 body。
- 删 push_filter 回归:旧 tagged 行为 = categories 含 message;无残留 pushFilter/_filterAllows。
- 移除阻塞:无 TaskOutput 式 await;所有 turn(spawn 与 raw open+send)完成都产 completion 帧写 ring;subagent 用 poll 拉到本轮 completion(带结论文本),不必开 text。
- billed E2E:真 codex sentinel 遵守度(message/text 分流)、push 模式实时交付、富类别 payload、完成帧结论非空(text 尾部)。
