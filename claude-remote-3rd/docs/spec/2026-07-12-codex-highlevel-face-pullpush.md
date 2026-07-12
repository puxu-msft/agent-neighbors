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
- `message` — **带 `⟦to-claude⟧` sentinel、定向发给 claude 的 agentMessage**(重定义:不再是"全部 agentMessage")
- `gate` — 审批门(走 gate map,不经 ring filter)
- `error` — 错误

**控制面(出口恒过,入口可挡):**
- `lifecycle` — turn-started/completed、token-usage、compacted

**可选富内容(默认关,opt-in):**
- `text` — **不带 sentinel、codex 干活的非定向 assistant 输出**(新增;承接原 `message` 里"自言自语/进展播报"那部分)
- `reasoning` / `command` / `file-change` / `mcp-tool` / `plan` — 富内容轨迹

**归一化变化(events.mjs):** `agentMessage` item 按有无 sentinel `⟦to-claude⟧` 分流:带→`message` 类别、不带→`text` 类别。sentinel 判定从"push 时过滤"上移到"归一化分类"。

### 4.3 删除 `push_filter`

旧 `push_filter`(all/tagged/gated-only)的 `tagged` 语义(只推 sentinel 消息)现在**由类别边界表达**:「只推定向」= categories 含 `message`(它强制核心、默认就含)。故:
- **删除 `push_filter` 参数**、handle 的 `pushFilter` 字段、`_filterAllows`/`hasSentinel`-based 推送门。
- push/pull 内容完全由 `categories` 统一控制。
- `push_body`(带正文 vs nudge)保留——它是正交的「正文/信号」选择,非内容过滤。
- 旧 `all`(推 chatter)= categories 加 `text`;旧 `gated-only`(只推门)= categories 只留强制核心(gate 恒过、message 也恒过——若要连 message 都不推需另议,见 §9 未决)。

### 4.4 过滤状态语义

- `categories` 是 handle 级**持久状态**,由 `ll_recv_mode` 设定/修改,`ll_poll` 与 push 都读它。
- 默认(未经 `ll_recv_mode` 设过):强制核心 + 控制面 lifecycle(即 message+gate+error+lifecycle),富内容(text/reasoning/…)不收。
- `ll_open` 可用 `ingest_categories` 限制**入口**(什么写进 ring);`ll_recv_mode` 的 `categories` 控**出口**(pull/push 读什么)。入口默认全收(richest-context-flow),出口默认核心+lifecycle。

## 5. spawn 默认过滤

`spawn` 内部 `ll_recv_mode(push=true, ...)` 的默认:
- `categories` = 控制面(`message` + `gate` + `error` + `lifecycle`)——定向消息 + 门 + 错误 + turn 边界。富内容(text/reasoning/command/…)默认不推。
- `push_body` = true。
- 可被 `spawn` 参数覆盖(开始就允许设置过滤)。

直觉:「委派一个活,它把定向汇报 / 门 / 错误 / turn 进展主动推给我,干活细节(text/命令/推理)不吵我、想看再 poll」。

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
- 高层无 `await`/`recv` 阻塞;`spawn` 结论只经 **push 完成帧**交付(内联直驱)。
- **subagent(收不到 push,路由墙)**:用 `poll` 主动拉(拉到 ring 里的 message/完成态);或高级用户用 `ll_await` 阻塞等状态变化后再 poll。
- `ll_await` 保留但语义反转为「阻塞等状态变化、返状态」——它不收蒸馏结论,是"等事件"原语。蒸馏快照(单条 join 的结论文本)仍在 handle 上(reap-persist),经 poll / 完成帧可得。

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

- **gated-only 语义**:旧 `push_filter:gated-only`=只推门。新模型下 `message`/`gate` 都强制核心恒过——若有人真想"只推门、连定向 message 都不推",当前模型表达不了(message 恒过)。判断:定向 message 恒推是合理默认(定向给你的话不该被压掉);若确需,再引入「push 时可临时排除 message」的旋钮,列 backlog。
- **sentinel 依赖软约定**:`message` vs `text` 靠 codex 是否加 `⟦to-claude⟧`。codex 不配合(不加 sentinel)则定向消息会落入 `text` 被默认过滤掉——需在 `base_instructions` / spawn 默认 soul 里强化该约定;billed 真机验证 codex 遵守度。
- **过滤状态化的可发现性**:`ll_poll` 不再带 categories,过滤是隐藏的 handle 状态——消费者可能忘了自己设过什么。`ll_status` 应回显当前 categories/mode。
- **运行时切模式的时序**:pull↔push 切换瞬间 ring 中已缓冲事件的交付(切 push 前 poll 未拉走的,切 push 后是否补推 or 只推新的)——须定义清楚(建议:切换只影响之后的交付,已缓冲的按新模式读)。

## 10. 测试策略

- 归一化:agentMessage 带/不带 sentinel → message/text 分流;categoryFor 一致。
- ll_recv_mode:切 pull/push + 设 categories 生效于后续 poll 与 push;push_body 独立。
- ll_poll:纯拉、无停推副作用、读 handle 过滤状态。
- ll_status:单 handle 状态字段;ll_list 仍枚举全部。
- ll_await:阻塞到状态变化返回、不带蒸馏结论;各类状态变化(启动/完成/gate/死)都唤醒。
- send 分派:三形态 + 空调用报错 + 冲突报错。
- spawn:= ll_open+recv_mode(push,默认过滤) 等价;默认只推 message+gate+error+lifecycle。
- 删 push_filter 回归:旧 tagged 行为 = categories 含 message;无残留 pushFilter/_filterAllows。
- 移除阻塞:无 TaskOutput 式 await;subagent 用 poll 拉到结论/完成帧。
- billed E2E:真 codex sentinel 遵守度(message/text 分流)、push 模式实时交付、富类别 payload。
