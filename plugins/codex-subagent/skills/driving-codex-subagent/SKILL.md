---
name: driving-codex-subagent
description: Use when handing a task to a private codex worker via the codex-subagent plugin's codex_* tools — delegating a long/noisy job, getting an independent second-model opinion, or running codex under context isolation — and you must pick among the three delegation faces or drive the poll loop. Symptoms — choosing codex_delegate vs a codex-driver subagent vs inline poll; codex's reasoning flooding your context; a turn that "completed" but returned no message; an un-stopped handle that keeps billing; an unattended full-access codex.
---

# 驱动私有 codex 子代理（codex-subagent）

`codex-subagent` 插件让你在会话里**主动发起**一个私有、task-scoped、运行中可 steer 的 codex worker，用九个 `codex_*` MCP 工具驱动。`codex login` 是前置（server spawn 前 precheck）。

**核心洞察：三张委派面不是「轻/重」的一维选择，而是「上下文隔离 × 是否需要你 live 操控」的二维选择。** 关键约束：**上下文隔离与 live 操控（逐轮看进展 + mid-flight steer + 亲自逐个把关每个 gate）互斥**——一旦把活丢进隔离的子代理，父会话在它返回前就被阻塞、拿不到实时操控。于是「要隔离、但仍有 gate 要答 / 要对事件反应 / 要蒸馏，而你**不需要 live 盯**」时，`codex_delegate`（完全非交互、gate 自动 decline）和主会话直驱（脏输出进你上下文）都不满足，用 `codex-driver` 子代理；而「要 live steer / 亲自逐个把关」就只能主会话直驱，别指望隔离。

## 何时想到派 codex（trigger）

- 想要一个**独立的第二模型**（codex）去实现 / 审查 / 调研，拿它的结论或产出。
- 一个**啰嗦 / 长**的活，不想让中间推理噪声占你的上下文 → 走隔离面。
- 一个能**预授权、非交互跑到底**的一次性活 → `codex_delegate`。
- 一个需要你 **live 操控**（临场改方向 / 亲自逐个把关每个 gate）的活 → 主会话直驱（隔离面做不到 live 操控）。

## 选哪张面（先定这两维，再查表）

| | **要你 live 操控**（逐轮看进展 + mid-flight steer + 亲自逐个答 gate） | **不需 live 操控**（可预授权，或 gate 交预派发 posture 自主答） |
|---|---|---|
| **脏输出可进主上下文**（你想边看进展边控） | **主会话直驱** `codex_start→send→poll→answer`（下方循环） | 也可直驱；若只要结论、不看进展，考虑隔离面 |
| **要上下文隔离**（只要蒸馏结论、别污染） | ⚠️ **不可达**——隔离与 live 操控互斥；要 live steer 就回主会话直驱 | 有 gate 要答 / 要蒸馏 / 要对 stale·dead 反应 → **`codex-driver` 子代理**（子代理内跑循环、按预派发 posture 答 gate，只回结论）；可完全预授权、非交互 → **`codex_delegate`**（最轻：server 侧阻塞，只回 codex 终帖，无需子代理） |

- `codex_delegate` 是**盲盒**：阻塞期间你**看不到** token 压力 / 进展 / gate（gate 被自动 decline）。长任务想要**可观测 / 可分段 / 能答 gate（按预派发 posture 自主答）**但仍要隔离 → 用 `codex-driver` 子代理（它能 poll），别用 delegate。
- 派 `codex-driver` 子代理时，worker 的身份 / 权限（`base_instructions` / `personality` / `permissions` / `sandbox` / `approval_policy`）由**你的派发**透传，driver 只是操作员、不注入自己的人格。详见 [agents/codex-driver.md](../../agents/codex-driver.md)。
  - ⚠️ `base_instructions` 是 **REPLACE**——整个换掉 codex 内建系统提示（会抹掉它的编码能力）；只想**追加**指令用 `developer_instructions`（**APPEND** 在内建提示之上）。

## 内联直驱的交互姿态（push_filter，选主会话直驱后再定）

选定主会话直驱（脏输出进你上下文）后，还有第二个正交选择：**codex 主动把哪些正文实时 push 给你**——决定你是「旁观 codex 全程」还是「放手让它干、只在它喊你时听」。per-handle `push_filter`（`codex_start` 传，默认 `tagged`）：

| 你想怎么和 codex 交互 | push_filter |
|---|---|
| **旁观全程 / codex 每句 mid-turn 正文实时回你、你随时插话**（即 every-turn 直连、watch-live） | `all` |
| 放手让 codex 自主干，只在它主动打招呼（正文以 `⟦to-claude⟧` 起头）时听 | `tagged`（默认；sentinel 约定写在 `base_instructions`，软约定靠 codex 遵守） |
| 最安静：不 push 正文、自己 poll 拿 | `gated-only` |

> ⚠️ **push_filter 只对主会话内联直驱有效**（路由墙，见坑清单）；子代理 / delegate 收不到 push、全靠 poll。`all` 最吵（N 条正文 → N 帧），让 codex 主动流式发声，但 lifecycle 事件（gate/turn-completed/near-cap）仍走 buffer、**仍需 poll**（见坑清单「别据此停 poll」）。

## 主会话直驱循环

`codex_start`（记下返回的 `handle` + `thread_id`）→ `codex_send(handle, 任务)` → 反复 `codex_poll(handle)`：

- 收 `[message]`（这是 codex 的输出）；见 `[gate …]` 用 `codex_answer` 按你的审批姿态应答；`[tokens] total/window` 压力大时让 codex 落 checkpoint 再续，codex 会 auto-compact，**别乱 interrupt 健康的 turn**。
- **⚠️ turn 完成后再 poll 一次。** codex 常把终帖 `[message]` 与 `[turn completed]` 放**同一批或紧邻**；一见 `[turn completed]` 就停会**漏掉最后的答案** → 空回复假象。标记 done 后**再 poll 一轮收尾**再退出（若同一 poll 批已同时收到 `[message]` 和 `[turn completed]`，内容已收全，无需额外一轮）。
- 要改方向：running 时 `codex_send` 即 mid-flight steer（若回 `[deferred]`，codex 正处不可 steer 的 compact/review turn，这条 steer **没落地**，待其完成再重发）；要立刻掐断错误方向先 `codex_interrupt`（取消 turn、不拆线程）再 `codex_send` 纠偏。
- 见 `[stale …]` / `[turn-stalled …]` / `[connection dead …]` 按其内联提示反应；`[connection dead]` = worker 已死，需 `codex_start` 重开或 `codex_resume(label=…)` 续（其 detail 可能为空、别忽略）。

## 坑清单（每条都反直觉过 / baseline 会漏）

- **别 strand handle。** 每个 `codex_start` 都要 `codex_stop` 收尾——**未 stop 的 handle 占 `MAX_HANDLES`（默认 8）槽位；若其上还有在途 / gated turn 则持续计费**。丢了 handle id：`codex_list` 找回再 stop（driver 子代理死掉后尤其要用它兜底）。
- **push 是内联可靠主通道，但别据此停 poll（否则静默丢输出）。** 内联直驱时 server 经 `notifications/claude/channel` 把 codex 正文实时推进你的上下文（可靠——用户总是给 claude 打 channel 补丁，ADR-0001）。**但默认 `push_filter=tagged` 下，codex 绝大多数未打 `⟦to-claude⟧` 标签的正文根本不 push、全堆进每 handle 的 ring buffer（`MAX_BUFFERED` 默认 1000），只有 `codex_poll` 推进投递游标。** 你若信「有 push 就少 poll」，backlog 会持续涨：越过 90% 才冒 `[near-cap]`（叫你加频 poll），再涨触发 drop-oldest **静默丢弃 codex 真实产出**、下次 poll 才见 `[dropped N]`——而这两个预警**只在 poll 时才出**，真停了 poll 连预警都收不到。见 `[near-cap]` 立即多 poll 几次。（只有 `push_filter:"all"` 才推每条正文，即便如此 lifecycle 事件仍走 buffer；三档姿态见上「交互姿态」小节。）**关键约束：push 仅对主会话内联直驱有效**——`codex-driver` 子代理 / `codex_delegate` 收不到落顶层的 push（路由墙），它们**靠 poll 拿正文**；派 driver 子代理时用 `push:false` 关掉对己无用、还会侧漏进主上下文的 push。`PUSH_BODY=false` 时 push 退化为只推信号、正文走 poll。
- **要 codex 主动问你（问答），开 feature。** codex 原生 `request_user_input`（结构化提问）默认只在 Plan 模式可用。`codex_start({config:{"features.default_mode_request_user_input":true}})` 开 `DefaultModeRequestUserInput` feature，让 codex 在 execute 场景（能改文件/跑命令）下也能主动问你——**零牺牲干活能力**。问题以 USER_INPUT gate 到达，用 `codex_answer` 结构化回；keep-alive handle 要保证有人及时答（gate 兜底不豁免 keep_alive）。
- **approval 安全。** `approval_policy:"never"` + `danger-full-access` = **无人值守、全权 codex**，只在任务明确要求时用，并在报告里说明。默认取任务允许的**最紧姿态**（只读审查 → `read-only`；受控写 → `workspace-write` + `on-request` 逐个把关）。
- **跨会话续命用 label。** 长任务给 `codex_start` 传稳定 `label` + `keep_alive:true`（豁免 watchdog idle-reap）；app-server 重启 / 新会话后 `codex_resume(label=…)` 重挂（恢复的是**对话上下文、不是在途 turn**，需重新 send 续跑；且须在写入该 rollout 时的**同一 `CODEX_HOME`** 下，否则找不到线程）。同名 label 跨会话歧义会**报错不静默串线程**，用 `owner_sid` / `thread_id` 消歧。

## 进阶（按需读权威文档，别塞满这里）

- 三层生命周期、durable label→thread registry、push 机制（带正文 / push_filter / sentinel / 问答 feature）、看门狗与 poll 运行时信号（near-cap/dropped/stale/turn-stalled/connection-dead）、无孤儿拆除 → [docs/ARCHITECTURE.md](../../docs/ARCHITECTURE.md)。
- driver 子代理的完整操作循环、approval posture、返回契约 → [agents/codex-driver.md](../../agents/codex-driver.md)。
- 写 / 跑**驱动真实 codex 的 billed E2E** 测试（drain-after-completion、withTimeout 等 harness 坑）→ Skill `codex-billed-e2e`。
