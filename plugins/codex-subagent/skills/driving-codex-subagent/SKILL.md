---
name: driving-codex-subagent
description: Use when handing a task to a private codex worker via the codex-subagent plugin's final 17-tool high/low face — delegating a long/noisy job, getting an independent second-model opinion, running codex under context isolation, or driving a pull/push loop. Symptoms — choosing top-level spawn/send/poll/recv vs low-level ll_open/ll_poll vs a codex-driver subagent; a running handle whose completion you need; ll_await returned a state change but no conclusion; a gate needing send or ll_answer; a push_body wake nudge needing poll; an un-stopped keep_alive handle; an unattended full-access codex.
---

# 驱动本地 codex 作为子代理（codex-subagent）

`codex-subagent` 插件提供最终 **17 工具面**：常规交互首选 6 个高层意图 `spawn` / `send` / `poll` / `recv` / `stop` / `resume`，需要完整参数面或精确控制时使用 11 个低层 `ll_*` 原语。它让你在会话里主动驱动一个私有、task-scoped、运行中可 steer 的 codex worker。

Codex 的 login、`CODEX_HOME`、`model_provider`、endpoint / API key 均由使用者在插件外配置；插件不做 auth precheck，配置问题由第一个真实 turn 返回权威错误。

**核心洞察：三张委派面不是「轻 / 重」的一维选择，而是「上下文隔离 × 是否需要你 live 操控」的二维选择。** 顶层主会话可以使用 push 实时直驱；`codex-driver` 子代理可以隔离噪声，但父会话在它返回前拿不到逐条 live 操控。还有一个硬路由墙：channel push 只到会话顶层，子代理自身收不到，因此子代理驱动必须走 pull。

## 何时想到派 codex（trigger）

- 想要一个**独立的第二模型**（codex）去实现 / 审查 / 调研，拿它的结论或产出。
- 一个**啰嗦 / 长**的活，不想让中间推理噪声占你的上下文 → 派 `codex-driver` 子代理，让它在 pull 模式吸收噪声、只回蒸馏结论。
- 一个可**异步发起、事后取结果**的一次性活 → 顶层主会话用 `spawn({prompt})`，completion 经 push 到达；需要补 backlog 时用 `poll`，随后要恢复 push 再调用 `recv`。
- 一个需要你 **live 操控**（临场改方向 / 亲自逐个把关每个 gate）的活 → 顶层主会话用高层 `spawn` / `send` / `poll` / `recv` 直驱。

## 选哪张面（先定这两维，再查表）

| | **要你 live 操控**（逐轮看进展 + mid-flight steer + 亲自逐个答 gate） | **不需 live 操控**（可预授权，或 gate 让权回你 / 用户按需答） |
|---|---|---|
| **输出可进主上下文**（你想边看进展边控） | **顶层主会话高层直驱**：`spawn → send / poll / recv → stop` | 顶层 `spawn({prompt})` 后等 push completion；`poll` 补 backlog |
| **要上下文隔离**（只要蒸馏结论、别污染） | ⚠️ **不可达**——隔离与父会话 live 操控互斥；要 live steer 就回顶层直驱 | **`codex-driver` 子代理**：内部严格跑 `ll_open → ll_send → ll_poll / ll_answer → ll_stop`，只回结论 |

- `spawn` 异步开 push-mode handle，可选首条 `prompt`，立即返回 handle；默认控制类别会 push `message` / `completion` / `gate` / `error` / `lifecycle`。要旁观富输出，开 handle 时把所需类别加入 `categories`。
- 给运行中的 worker 发文字 / 纠偏用 `send({handle,text})`；回答 gate 用 `send({handle,gate_id,decision,input?})`；取消当前 turn 用 `send({handle,interrupt:true})`。三种意图严格互斥，冲突会 fail loud。
- 空闲的既有 handle 可用 `spawn({handle,prompt})` 发起续轮；busy handle 会报错，应改用 `send` steer，或先等状态变化并收完 completion。
- 回收后的持久 thread 用高层 `resume` 重挂并进入 push，或用低层 `ll_resume` 重挂并保持 pull。
- 派 `codex-driver` 子代理时，worker 的身份 / 权限（`base_instructions` / `personality` / `permissions` / `sandbox` / `approval_policy`）由**你的派发**透传，driver 只是操作员、不注入自己的人格。详见 [agents/codex-driver.md](../../agents/codex-driver.md)。
- ⚠️ `base_instructions` 是 **REPLACE**——整个换掉 codex 内建系统提示（会抹掉它的编码能力）；只想**追加**指令用 `developer_instructions`（**APPEND** 在内建提示之上）。

## 用法（驱动模式）

### 同步发起，逐条对话（pull + poll）

`ll_open` → 可选 `ll_recv_mode({mode:"pull",categories:[…]})` → `ll_send` → { `ll_poll` / `ll_answer` / `ll_interrupt` } → `ll_stop`。

`ll_open` 只开 pull-mode handle，不起 turn；通过 `ll_send` 发起首轮或 steer，`ll_poll` 按当前持久 categories drain 一次且**不改变 mode**。若只是想阻塞等状态，可以先 `ll_await`，但它只返回下一次 accepted 状态变化；**它绝不返回结论，返回后必须再 `ll_poll` 取 `<completion>` / `<message>`。** `ll_await` 的 attach timeout 只结束这次等待，也不是 synthetic turn timeout completion。

当触发门禁（gate）时，输出里会出现 `<gate id="…">`。使用 `ll_answer({handle,gate_id,decision,input?})` 回答后继续 `ll_poll`；插件会 pin 正常 attached gate，绝不 auto-decline。

特点：

1. 适合低层精确控制、完整 open / resume 参数面，以及无法接收 channel push 的子代理。
2. 默认只收强制核心和控制面；要看逐条 `text` / `reasoning` / `command` 等富输出，必须在 turn 产出前通过 `ll_recv_mode({categories:[…]})` 选入。
3. `ll_await` 可减少空轮询，但状态变化不是交付结论的替代品；最终停止条件是收到了目标 turn 的 `<completion>`，且没有待处理 gate。

### 异步发起，逐条对话（live + push）

顶层主会话可用高层 `spawn({prompt,categories:[…],push_body:true})` → { `send` / `poll` / `recv` } → `stop`；若需要高层未暴露的 `model_provider` / `service_tier` / `permissions` / `thread_options` / `reap_mode` / `ingest_categories` 等完整参数，则用 `ll_open` → `ll_recv_mode({mode:"push",categories:[…],push_body:true})` → `ll_send` 建立同一姿态。

特点：

1. channel push 只对**顶层内联直驱**有效；符合 categories 的新帧会以 `notifications/claude/channel` 实时进入顶层上下文。
2. `categories` 同时控制 pull 与 push。加入 `text` / `reasoning` / `command` / `file-change` / `mcp-tool` / `plan` 才会旁观对应富输出；默认不会洪泛这些类别。
3. `push_body:true` 发送符合条件的正文；`push_body:false` 只发 wake nudge，完整正文仍需 `poll` 拉取。
4. `poll` 会先把该共享 handle **切到 pull**再 drain 一次，不是只读 peek；若还要继续实时 push，poll 后调用 `recv` 切回 push。
5. 你可以在消息还没到时用 `send({text})` mid-flight steer，也可以同时处理其他任务或发起多个 codex；多个 handle 的 `<codex handle="…">` 包络可识别来源，但富类别全开仍可能消息洪泛。

### 异步发起，按需对话（spawn + push）

`spawn({prompt})` → 按需 `send` / `poll` / `recv` → 默认 after-completion 回收，或 `stop` 显式关闭。

默认控制类别下，以下内容会 push 到顶层并唤醒会话：

1. 带 `⟦to-claude⟧` sentinel 的定向 `message`。
2. held `gate`、`error` 与 `lifecycle` 状态变化。
3. 每个 accepted `TURN_COMPLETED` 或 spawn synthetic timeout 产生的 `completion`。**成功 interrupt 只改变状态，不产生 completion。**

这张面适合「发出去，等结论」：不需要为了收结论调用旧式阻塞 await。若你主动使用低层 `ll_await` 观察状态，记住它只告诉你 accepted `turn-started` / `turn-completed` / `gate` / `turn-interrupted` / `connection-dead` 等变化，**结论仍要在其后用 `poll` / `ll_poll` 收取**。

> 该用法类似 Claude subagent 的异步委派：先拿 handle，再由 push 接收交付；`poll` 用于切 pull 补 backlog、接 wake-only 正文或诊断，而不是把状态等待误当成结果交付。

### 实验性：使用 `codex-driver` 代理

[agents/codex-driver.md](../../agents/codex-driver.md) 是 Claude subagent，它可以在自己独立的上下文中同步驱动 codex，主会话只需与 subagent 沟通或接收它的蒸馏报告。

**C1 硬约束：子代理驱动必须走 pull。** 固定使用 `ll_open`（或 `ll_resume`）+ `ll_send` + `ll_poll`，需要阻塞时可先 `ll_await` 等状态，再 `ll_poll` 取结论；**绝不使用会开 / 切 push 的 `spawn` / `recv`，也绝不把 `ll_recv_mode` 设为 push。** channel push 只落会话顶层，子代理自己收不到；而完整 push 的 seq 会被记入去重集，从子代理自己的后续 poll 隐藏，最终会让 driver 丢掉自己的 completion。

codex worker 的身份 / 权限由你的派发透传，driver 只是操作员、不注入自己的人格。作为实验性方案，**仅在用户主动要求时采用。**

## 深入使用

### 生命周期管理

`ll_open` / `spawn` / `ll_resume` / `resume` 都会返回 `handle`。普通 `ll_open` / `ll_resume` handle，以及 `keep_alive:true` 的 `spawn` / `resume` handle，在不再需要时必须 `ll_stop` 或 `stop`。

- **别 strand handle。** 未 stop 的 handle 占 `MAX_HANDLES`（默认 1024）槽位；若其上还有在途 / gated turn 则可能持续计费。丢了 handle id，用 `ll_list` 找回再 `ll_stop`，driver 子代理异常退出后尤其要兜底。
- 默认高层 `spawn` 使用 after-completion：completion 被完整 push / poll 收取后可优雅回收，未收取时至少保留 `IDLE_STALE_MS` grace。`keep_alive:true` 则保留到显式 stop。
- `ll_interrupt` 或 `send({interrupt:true})` 只取消当前 turn、保留 thread；成功 interrupt 不生成 completion。需要后续继续时再 `ll_send` / `send({text})`。

### 恢复已经退出的 codex thread

使用 `ll_resume({thread_id|label})` 恢复为 pull-mode handle，或用高层 `resume({thread_id|label})` 恢复并进入 push。

- **跨会话续命用 label。** 长任务在 `ll_open` / `spawn` 时传稳定 `label`，需要保留 open handle 时再配 `keep_alive:true`。app-server 重启 / 新会话后按 label 重挂，恢复的是**对话上下文、不是在途 turn**，需重新 send 续跑；且须在写入该 rollout 时的**同一 `CODEX_HOME`** 下，否则找不到 thread。
- 同名 label 跨会话歧义会**报错，不会静默串 thread**；用 `owner_sid` / `thread_id` 消歧。
- 子代理恢复必须选 `ll_resume`，继续保持 pull；高层 `resume` 会切 push，只适用于顶层内联直驱。

### 内联直驱时的交互姿态（message / text + categories + push_body）

旧的三档过滤已经不存在。新模型把「内容是什么」「哪些类别送出」「push 是否带正文」拆成三件事：

| 机制 | 新语义 |
|---|---|
| `message` | 正文 trim 后以 `⟦to-claude⟧` sentinel 起头，表示定向给 Claude；它是强制核心，恒送，无法被 categories 过滤掉。 |
| `text` | 非定向工作输出；默认不送，需在 `categories` 中显式选入。每个 turn 的 text 累积结论进入 `<completion>`。 |
| `categories` | 由 `ll_recv_mode` 持久设置，或由高层 `spawn` / `poll` / `recv` 设置；pull 与 push 共享。默认核心 / 控制面为 `message`、`completion`、`gate`、`error`、`lifecycle`，富类别为 `text`、`reasoning`、`command`、`file-change`、`mcp-tool`、`plan`。 |
| `push_body` | `true` 发送符合条件的完整正文；`false` 只发 wake nudge，完整内容留给 pull。它不改变 categories。 |

`categories` 是即时出口视图，不是可回放订阅：被过滤事件仍推进共享游标，之后放宽 categories 不会补发旧事件。需要富内容时，先设置 categories，再让 turn 产出。

### 呈现层与 completion

push、poll、status 与 `ll_await` 都使用带归属的结构化呈现，Codex 可控正文和属性会 entity-escape：

```xml
<codex handle="…">
  <message id="…" turn="…">…escaped directed body…</message>
</codex>
<codex handle="…">
  <text id="…" turn="…">…escaped work output…</text>
</codex>
<codex handle="…">
  <gate id="…" turn="…">…escaped gate…</gate>
</codex>
<codex handle="…">
  <completion id="…" turn="…" thread="…">…escaped conclusion…</completion>
</codex>
<codex handle="…">
  <status state="…" turn="…">…</status>
</codex>
```

每个 accepted `TURN_COMPLETED` 或 synthetic timeout 恰产生一个 completion 帧并写入 ring；成功 interrupt 只产生 accepted 状态变化，**不产 completion**。若本轮只有 directed `message`、没有可用 text 结论，空 `<completion>` 会带 `message_refs`，表示真正交付就在上方对应的 `<message>` blocks 中；别把它误判成空回复。

### 完整 17 工具面速查

| 面 | 工具 | 作用 |
|---|---|---|
| 高层 | `spawn` | 开 push-mode handle，可选首条 prompt；立即返回。 |
| 高层 | `send` | 严格执行 text、gate answer、interrupt 三种意图之一。 |
| 高层 | `poll` | 切 pull，可选替换共享 categories，然后 drain 一次。 |
| 高层 | `recv` | 切 push，可选替换共享 categories / `push_body`，返回当前 status。 |
| 高层 | `stop` | 关闭 handle / thread。 |
| 高层 | `resume` | 重挂持久 thread 并进入 push。 |
| 低层 | `ll_open` | 开 pull-mode handle，不起 turn，提供完整参数面。 |
| 低层 | `ll_send` | idle 时 start，running 时 steer。 |
| 低层 | `ll_recv_mode` | 持久切 pull / push，并设置共享 categories / `push_body`。 |
| 低层 | `ll_poll` | 按当前 receive policy drain 一次，不改 mode。 |
| 低层 | `ll_status` | 读取单 handle 的 status / mode / categories / turn age / gates。 |
| 低层 | `ll_await` | 等下一次 accepted 状态变化；绝不返回结论。 |
| 低层 | `ll_answer` | 按 stable `gate_id` 结构化回答 gate。 |
| 低层 | `ll_interrupt` | 取消当前 turn，保留 thread。 |
| 低层 | `ll_stop` | 关闭 handle / thread。 |
| 低层 | `ll_list` | 枚举 open handles，用于观测与恢复。 |
| 低层 | `ll_resume` | 按 `thread_id` / durable `label` 重挂，保持 pull。 |

精确参数以行为真源 [`tools.mjs`](../../../../claude-remote-3rd/codex-broker/src/mcp/tools.mjs) 为准，尤其是 `ll_open` 的完整 identity / sandbox / approval / reap / ingest 参数与高层工具有意收窄的参数面。

## 主会话直驱循环

常规顶层循环：`spawn({prompt,…})`（记下 `handle` + `thread_id`）→ 接收 push → 按需 `send` / `poll` / `recv`：

- 收 `<message>` 是 codex 定向发给 Claude 的内容；收 `<text>` 是你显式选入的非定向工作输出；见 `<gate>` 用 `send({gate_id,decision,input?})` 按审批姿态应答。
- **⚠️ 不要见 `<status state="turn-completed">` 或 `ll_await` 返回 `change="turn-completed"` 就当作拿到答案。** 状态与交付分离；必须拿到该 turn 的 `<completion>`。若 completion 带 `message_refs`，结论在对应 `<message>` blocks。
- 要改方向：running 时 `send({text})` 即 mid-flight steer；若回 `[deferred]`，codex 正处不可 steer 的 compact / review turn，这条 steer **没落地**，待其完成再重发。要立刻掐断错误方向先 `send({interrupt:true})`，再 send 纠偏；被 interrupt 的 turn 不会有 completion。
- `poll` 会切 pull并 drain；需要恢复实时接收时调用 `recv`。使用低层面时，`ll_poll` 不改变 mode。
- 见 `<status state="stale">` / `<status state="turn-stalled">` / `<status state="connection-dead">` 按其内联提示反应；connection dead 表示 worker 已死，需 `ll_open` 重开或按持久 thread `ll_resume` / `resume`。
- 任务完成后，按 handle 的 reap / keep-alive 姿态决定等待自动回收、显式 `stop`，或保留 detached-idle。

## 坑清单（每条都反直觉过 / baseline 会漏）

- **子代理绝不能开 push。** `codex-driver` 必须 `ll_open` / `ll_resume` + `ll_poll`；不要调用 `spawn` / `recv`，不要把 `ll_recv_mode` 设为 push。push 落顶层且完整 seq 会从子代理 poll 去重，driver 会看不见自己的结论。
- **`ll_await` 语义已反转。** 它只等下一个 accepted 状态变化，绝不返回蒸馏结论；`turn-completed` 后仍要 `ll_poll` / `poll` 取 completion。高层面没有裸 await。
- **别把 lifecycle 当 completion。** completion 是每个 accepted `TURN_COMPLETED` 或 synthetic timeout 的独立 ring 帧；成功 interrupt 没有 completion。停止条件看 `<completion>`，不是只看 `<status>`。
- **message 与 text 不是三档过滤。** sentinel-directed `message` 恒送；非定向 `text` 默认不送，需 categories opt-in；completion 承载 text 结论。旧的三档心智模型会让你误判「为什么没直播」或「为什么定向消息过滤不掉」。
- **push 是顶层可靠主通道，但 `push_body:false` 只是 wake。** wake-only、截断正文或未完整 push 的 ring 内容仍需 poll。高层 `poll` 会停 push；补完 backlog 后想继续实时接收，必须 `recv` 切回。
- **poll / recv mode 与 categories 是共享 handle 状态。** 同一 handle 被多个角色使用时，一个角色调用 `poll` 或 `ll_recv_mode({mode:"pull"})` 会给所有角色停 push；categories 的替换也影响所有共享者。先约定 mode owner，用 `ll_status` 诊断，别把共享状态当调用者私有选项。
- **ring 仍有容量上限。** 未被完整 push 的帧会留待 pull；长期不 drain 可能触发 `<status state="near-cap">`，再增长会 drop-oldest，并在下次 poll 报 `<status state="dropped">`。看到 near-cap 立即多 poll；看到 dropped 就承认输出已有缺口，别伪称完整。
- **要 codex 主动问你（问答），开 feature。** 在 `ll_open` 或 `spawn` 传 `config:{"features.default_mode_request_user_input":true}`，让 Default execute 模式也能发结构化 USER_INPUT gate；低层用 `ll_answer`，高层用 `send({gate_id,decision,input})`。keep-alive handle 要保证有人及时答，pinned gate 不会被看门狗自动 decline。
- **approval 安全。** `approval_policy:"never"` + `danger-full-access` = **无人值守、全权 codex**，只在任务明确要求时用，并在报告里说明。默认取任务允许的**最紧姿态**（只读审查 → `read-only`；受控写 → `workspace-write` + `on-request` 逐个把关）。
- **别 strand handle。** 普通低层 handle 与 keep-alive 高层 handle 要显式 stop；丢了 id 用 `ll_list`。默认非 keep-alive `spawn` 可在 completion 收取或 grace 到期后自动回收，但不要把这条当成 keep-alive 的豁免。
- **跨会话续命用 label。** 恢复的是 conversation context，不是在途 turn；同一 `CODEX_HOME` 是前提。子代理用 `ll_resume` 保持 pull，顶层才用会进入 push 的 `resume`。

## 进阶（按需读权威文档，别塞满这里）

- 17 工具高低层组合、三层生命周期、durable label→thread registry、message / text / completion、receive policy、看门狗与无孤儿拆除 → [docs/ARCHITECTURE.md](../../docs/ARCHITECTURE.md)。
- driver 子代理的完整 pull 循环、approval posture、返回契约与 C1 路由墙 → [agents/codex-driver.md](../../agents/codex-driver.md)。
- 用户用法与最终工具表 → [README.md](../../README.md)；迁移节点与语义反转 → [CHANGELOG.md](../../CHANGELOG.md)。
- 写 / 跑**驱动真实 codex 的 billed E2E** 测试（drain-after-completion、withTimeout 等 harness 坑）→ Skill `codex-billed-e2e`。
