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
resume == ll_resume
```

- **`spawn`**:起会话的高层入口。开 handle + 立即进 push 模式 + 一组最佳默认过滤(见 §5),可选首轮 `prompt`。对比裸 `ll_open`(默认 pull、全手动)。
- **`send`**:统一输入通道(§6)。
- **`poll`**:进 pull 模式(停推)+ 拉一次。`recv`:进 push 模式(开推)+ 回状态快照。两者对称——都先 `ll_recv_mode` 切模式(方向相反),再接一个「回什么」的原语(poll 接 `ll_poll` 回事件 / recv 接 `ll_status` 回状态)。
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

**分类契约 vs 分流手段(sentinel 可换):** `message` / `text` 的**分类语义**(主动定向 / 自言自语)是**稳定契约**;而「codex 侧怎么产生这个区分」是**可替换的实现手段**——当前用 sentinel `⟦to-claude⟧`(codex 加前缀→归 message),但不定死,将来可换 codex 原生 recipient 字段 / 其它标记。spec 按分类语义写,sentinel 标注为「当前实现手段」。归一化 `events.mjs` 按当前手段(sentinel)分流,但 message/text 的类别契约不绑定它。

**完成帧写进 ring(解 subagent 能力真空,BLOCKER-2):** 现状 spawn 完成帧只经 `_pushCompletion` **push**(subagent 收不到,路由墙),`ll_poll` 只读 ring、从不读 `lastFinalizedSnapshot`——故 subagent 拿不到折叠结论。修正:完成帧**除 push 外,也无条件写一份进 ring**(`completion` 类别,强制核心恒过)。subagent `ll_poll` 从 ring 拉到带结论文本的完成帧。

> **MAJOR-B 裁决(去重 seam,采纳评审):** ring 写入**无条件**(subagent 命脉,绝不 gate)。去重用**消费者作用域**的 `pushedFullSeqs` 先例(handle.mjs:102/386-388/498),**不用**生产者侧 `_pushedCompletions`——后者若 gate 掉 ring 写入,收不到 push 的 subagent 又被剥夺 ring 帧 = 能力真空复活。做法:completion 无条件写 ring;内联 driver 既收 push 又 poll 时,`poll` 按 `pushedFullSeqs` 式机制跳过已 push 的 completion seq(避免内联者重复呈现)。

> **MINOR(实施须落点):** ① 完成帧是 spawn 私有 listener 合成的(manager.mjs:763-771),不走 `categoryFor`——写 ring 时**手工打 `category:"completion"` 标签**。② 完成帧**仅 spawn 发起的 turn**才生成;走 `ll_open + ll_send` 的 **raw 交互驱动**没有完成帧写 ring → 其折叠结论无 poll 通道(subagent 靠 `poll(["text"])` 逐条拉,自己判尾)。别让读者误以为所有 subagent 路径都能 poll 到完成帧。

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

**游标语义(MAJOR-1 修正):** 过滤从 per-call 参数变为 handle 持久状态后,**出口 filter 跳过的事件不推进 `deliveredSeq`**(改变现状「跳过也推进」的取舍)。理由:持久过滤下,若设窄 categories(如只 message)后游标一路跳过 text/reasoning,ring 里的富内容将**永久不可回溯**——richest-context-flow 反面。改为:只有**实际读出**的事件推进游标;被出口 filter 跳过的留在 ring,后续 `ll_recv_mode` 放宽 categories 后仍可 `ll_poll` 读回。(等价于隐式 per-category 游标:游标 = 已交付的最高 seq,未交付类别不受影响。)

**切模式时序(MAJOR-2 修正):** `ll_recv_mode` 切 pull↔push **只影响之后的交付,不重放已缓冲事件**。切 push 时:ring 中此前未经 poll 拉走的缓冲事件**不补推**(它们仍在 ring,可 poll 拉);push 只推切换后新产生的事件。切 pull 时:停止推送,后续 `ll_poll` 从 `deliveredSeq` 拉(含切换前未推/未拉的)。即:ring 是单一真源,pull/push 是两个读视图,切换不搬运已缓冲数据、不丢不重。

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

## 6. `send` 统一输入(按参数隐式分派)

`send({ handle, ... })` 按参数分派,优先级 `interrupt` > `gate_id`答门 > `text`注入:

```
send({handle, text})                        → 注入/steer(ll_send)
send({handle, gate_id, decision, input?})   → 答门(ll_answer)
send({handle, interrupt:true})              → 打断(ll_interrupt)
```

- **空调用报错**:三个意图参数(text/gate_id/interrupt)都不带 → 报错「须带 text 或 gate_id 或 interrupt 之一」。
- **冲突校验**:同时带 text + gate_id(或多个意图)→ 报错(不猜)。
- **文档强调**:`send` 带 `gate_id` 是「答那道 pending 门」(定向回复某 server-request),不带就是「起话/steer」;别把答门当普通文本 send(那样 gate 不 resolve、turn 卡到超时)。
- 低层 `ll_send`/`ll_answer`/`ll_interrupt` 保留独立(高级用户要精确控制、不走隐式分派)。

## 7. 移除阻塞收取范式

- 删除旧 `manager.await` 的「阻塞等 turn 完成 + 返回蒸馏结论」(raceTurnCompletion 收结论那套)。
- 高层无阻塞收取;`spawn` 结论经**双路**交付:①**push 完成帧**(内联直驱)②**ring 里的完成帧**(见 §4.5,`completion` 类别,subagent `ll_poll` 拉)。
- **subagent(收不到 push,路由墙)**:用 `poll` 拉到 ring 里的**完成帧**(带蒸馏结论文本)——能力真空已消除(BLOCKER-2)。不必靠阻塞工具。
- `ll_await` 语义反转为「阻塞等状态变化、返状态」——它**不收蒸馏结论**(结论走完成帧),是"等事件省忙轮询"原语。它有真实消费者:高级用户 / 想阻塞等到「turn 完成/撞门/连接死」再动作、而非 sleep 轮询的场景。蒸馏结论本身经完成帧(push 或 ring)交付,不再需要一个「阻塞收结论」工具。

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

## 9. 未决 / 风险

- **sentinel 依赖软约定**:`message` vs `text` 靠 codex 是否加 `⟦to-claude⟧`。codex 不配合(不加 sentinel)则**定向喊话会落入 `text` 被默认过滤掉**(与蒸馏结论叠加:text 尾部是结论,倒不至于丢结论,但"定向喊话"这条恒送流会失效)。需在 `base_instructions` / spawn 默认 soul 里强化该约定;billed 真机验证 codex 遵守度。
- **过滤状态化的可发现性**:`ll_poll` 不再带 categories,过滤是隐藏的 handle 状态——消费者可能忘了自己设过什么。`ll_status` **必须回显**当前 mode + categories(落到 `ll_status` 契约)。
- **「只推门、连定向 message/完成帧都不推」表达不了**:新模型下 message/completion/gate 强制恒过。判定为合理默认(定向喊话 + 最终结论不该被压掉)。若确需再引入「push 时排除强制核心」旋钮,列 backlog。
- **completion 双写去重(见 §4.5 MAJOR-B)**:ring 无条件写;去重用消费者作用域 `pushedFullSeqs` 式机制(内联 driver poll 时跳过已 push 的 completion seq),**不用** `_pushedCompletions` gate ring 写入。已在 §4.5 定死,此处仅索引。

## 已解决(评审 BLOCKER/MAJOR,记录处理)

- **BLOCKER-1**(message 重定义清空累积器)→ §4.5:累积器改收 `text` 类,蒸馏结论 = text 尾部;message 独立恒送。
- **BLOCKER-2**(subagent 拿不到结论)→ §4.5:完成帧写进 ring(`completion` 类别),subagent poll 可得。
- **MAJOR-1**(游标丢富内容)→ §4.4:出口跳过的事件不推进游标。
- **MAJOR-2**(切模式时序)→ §4.4:ring 单一真源,切换只影响之后交付、不搬运不重放。
- **MAJOR-3**(工具膨胀)→ 保留 stop/resume 裸名(用户裁决:一致性优先,交互全程不混 ll_)。
- **MAJOR-4**(spawn 噪音)→ §5:明确新基线 = 控制面 + completion 带 body 推,定向 message 实时推、干活细节不推。
- **MAJOR-A(第二轮复审)**(message/text/completion 与 sentinel 约定矛盾)→ §4.5 驳回:结论帧空≠内容丢(message 恒送);累积器只收 text;message/text 是稳定分类契约、sentinel 是可换手段。
- **MAJOR-B(第二轮复审)**(去重 seam 选错)→ §4.5 采纳:ring 无条件写,消费者作用域 `pushedFullSeqs` 去重,不用 `_pushedCompletions` gate ring。
- **呈现层格式**(用户新增)→ §4.6:`<codex handle><message>/<text>/<gate>/<completion>/status` 结构化块。

## 10. 实现契约(终复审 MINOR,plan 须逐条落 Phase)

终复审判定「可放行进 plan」,剩 5 条实现接线落点,plan 必须显式列入对应 Phase:

1. **`categoryFor` 去硬编码(最易漏、漏则分流静默失效)**:现状 `events.mjs:213` `EVENT.MESSAGE→CATEGORY.MESSAGE` 写死。sentinel 分流后同一 agentMessage 可能是 message 或 text,**分类必须由 sentinel 判定驱动**——`normalizeNotification`(分流成 message/text 事件)+ `categoryFor`(读事件已带的 category,不再对 MESSAGE 硬编码)两处同步改。这是机械改名最易遗漏、却会让整个 message/text 分流失效的一处。
2. **累积器判据 + 位置**:现状喂累积器在 `handle.mjs:359-364` 键 `event.kind===EVENT.MESSAGE`。改为**按 `category==="text"` 累积**,且必须仍**位于 ingest gate(~378-380)之前**(否则 text 被 ingest 过滤时结论快照空)。当前该块确在 gate 前,保持位置、只改判据。
3. **跨层 seq 去重 seam**:completion 帧由 `_pushCompletion`(manager 层,manager.mjs:786)push,而 `pushedFullSeqs` 是 handle 层按 ring `this.seq` 记(handle.mjs:387)。实施须让「completion 写 ring 分配 seq」与「push 该帧」在同一路径把该 seq 记进 `pushedFullSeqs`——plan 写死:哪个 seq、谁记、何时记(别只散文提)。
4. **消费者「读两处」契约**:codex 打 tag 时交付落 `message` 流、`completion` 帧可能空。呈现层(§4.6)同时给 `<message>` 与 `<completion>` 块已缓解,但 plan 须在工具描述/呈现契约明确「交付可能落 message 或 completion,读一处不够」——避免只读 completion 的朴素消费者误判「codex 无产出」(现状 tools.mjs:282 有 `(codex produced no assistant message)` 话术,需相应调整)。
5. **删除 reap-persist 持久快照(用户裁决)**:`getSnapshot`(manager.mjs:209)**从无调用者**、写入端只在 reap 落盘,是「为省一次 resume 而预存、却从未接线、还只存 text 不全」的冗余机制。而 `ll_resume` 恢复的是 codex thread 完整对话 rollout(含此前所有 assistant 输出),**能从上下文还原结论、且更全(含 message 交付)**——「事后拿回结论」的正路是 `resume + 问`,不是读持久快照。故**删除**:`upsertSnapshot`(manager.mjs:193)/`getSnapshot`(:209)定义、reap 时的落盘(:402)、`_backgroundSnapshot`(:766)与 `_spawnTurnId`(:749)provenance 机制。删除面内聚、无外部依赖(getSnapshot 无调用者)。§10.5 原「快照=text 结论、message 不落盘」的纠结随之消失(根本不留快照)。

## 11. 测试策略

- 归一化:agentMessage 带/不带 sentinel → message/text 分流;categoryFor 一致。
- **累积器只收 text(B-1)**:累积器喂 `text` 类、不喂 message;蒸馏结论 = text 尾部;message 不进 lastFinalizedSnapshot(走恒送)。codex 把交付打 tag→落 message→completion 帧 text 可能空但内容经 message 送达(不算丢)。
- **完成帧写 ring(B-2)**:completion 无条件写 ring(`completion` 强制类别)+ push;subagent poll 拉到带结论文本的完成帧;内联 driver 既 push 又 poll 时按 pushedFullSeqs 跳过、不重复。
- ll_recv_mode:切 pull/push + 设 categories 生效于后续 poll 与 push;push_body 独立。
- ll_poll:纯拉、无停推副作用、读 handle 过滤状态;**出口跳过事件不推进游标(MAJOR-1)**,放宽 categories 后可读回。
- **切模式时序(MAJOR-2)**:切 push 不补推已缓冲、切 pull 从游标拉、不丢不重。
- 呈现层:push/poll 输出为 `<codex handle><message>/<text>/<gate>/<completion>/status` 结构化块。
- ll_status:单 handle 状态字段 + **回显当前 mode/categories**;ll_list 仍枚举全部。
- ll_await:阻塞到状态变化返回、不带蒸馏结论;各类状态变化(启动/完成/gate/死)都唤醒。
- send 分派:三形态 + 空调用报错 + 冲突报错。
- spawn:= ll_open+recv_mode(push,默认过滤) 等价;默认推 message+completion+gate+error+lifecycle 带 body。
- 删 push_filter 回归:旧 tagged 行为 = categories 含 message;无残留 pushFilter/_filterAllows。
- 移除阻塞:无 TaskOutput 式 await;subagent(spawn 发起)用 poll 拉到 ring 完成帧;raw 交互驱动 subagent 无完成帧、靠 poll(["text"]) 逐条。
- billed E2E:真 codex sentinel 遵守度(message/text 分流)、push 模式实时交付、富类别 payload、完成帧结论非空(text 尾部)。
