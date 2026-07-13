# Roadmap — codex-subagent / 路线图 —— codex-subagent

`codex-subagent` 是 codex-broker 第四张面面向 marketplace 的封装。行为源在 [`claude-remote-3rd/codex-broker`](../../../claude-remote-3rd/codex-broker/)；插件通过 `scripts/sync-core.mjs` 再生成并以 drift guard 锁定。

## 现状 / Status

**高层意图面 + pull/push 模式化里程碑已完整交付。** 当前工具面是 11 个低层 `ll_*` 原语 + 6 个高层 `spawn/send/poll/recv/stop/resume` 意图，共 17 个工具。

本里程碑包括：

- `ll_open` 取代旧 open 工具名，准确表达“只开 handle、不起 turn”；低层 open/resume 默认 pull。
- `ll_recv_mode` 运行时切 pull/push，pull/push 共用持久 categories；`ll_status` 回显共享状态。
- 高层 6 工具由低层组合，覆盖起任务、交互、收取、切实时、停止与续聊；高层裸 `await` 已删除，`ll_await` 反转为状态变化等待。
- `message` 定向恒送、`text` 表示非定向工作产出；每个 accepted `TURN_COMPLETED` 或 synthetic timeout 由 text 尾部形成 `completion` 并无条件写 ring，成功 interrupt 只产生状态变化，兼顾内联 push 与子代理 pull。
- completion 生产者唯一化、收取语义迁移、reap-persist 冗余快照删除；durable resume 继续以完整 Codex conversation context 为权威。
- push/poll/status 统一为不可伪造的 `<codex>` 结构化块。
- 无效全局 `PUSH_NUDGES` 配置删除；receive mode 由高层组合或 `ll_recv_mode` 显式拥有。
- 29 Tier broker selfcheck、plugin 17-tool boot smoke 与 11-file byte-exact drift guard构成零计费门禁。

完整现状见 [ARCHITECTURE.md](ARCHITECTURE.md)，实施规格见 [高层意图面 + pull/push spec](../../../claude-remote-3rd/docs/spec/2026-07-12-codex-highlevel-face-pullpush.md)，交付历史见 [../CHANGELOG.md](../CHANGELOG.md)。

## 候选未来方向 / Candidate directions

未承诺的候选大特性、已裁定边界与 standing follow-ups 集中记录在 [BACKLOG.md](BACKLOG.md)。其中与本里程碑直接相关的已知限制是：同一会话共享 handle 时 mode/categories/游标会互相影响；当前按用户裁决以工具警告、`ll_status` 可诊断性和协作纪律管理，真实需求出现时再评估 owner/lease 或 per-consumer 状态。
