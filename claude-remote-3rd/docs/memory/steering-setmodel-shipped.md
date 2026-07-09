# Phase E steering + setModel 已交付（as-built 指针）

acp-adapter 的 Phase E（steering + setModel + forced-interrupt）已交付合入 main（T1-T8，commits `f8335eb`..`8c6c441`，2026-07-07）。**权威活文档 = [`docs/steering-setmodel/as-built.md`](../../acp-adapter/docs/steering-setmodel/as-built.md)**（A1 turn 状态机、settleSteered、orphan 四路径、gate 拆分、setModel 真相源、wire 契约）；D-E 真门结果记在 [`docs/steering-setmodel/plan.md`](../../acp-adapter/docs/steering-setmodel/plan.md)。本条只留跨会话的**非显然教训**（不重复 as-built 细节）：

- **steer 判别子对真 claude 已实证。** 「后一轮 echo 在前一轮 result 前到达 ⟺ steer;严格晚于 ⟺ FIFO」不只是 PoC——D-E 真门（`scenarios/steer-de-gate.ts`，claude 2.1.186 PASSED）确认:tool 轮 steer → turn-1 `cancelled`+`_meta.claudeCode.steered` + turn-2 `end_turn` 单合并 result;原子轮 → 2 个 `end_turn`（FIFO）。依赖 SDK 单条有序流(RC-3)。

- **RC-5 是 orphan 记账的关键陷阱。** steer 取代轮**绝不 bump `pendingOrphanResults`**——被取代轮无自己的 result（唯一 result 归取代者），若像 user-cancel 那样 `expectOrphanIfUnconsumed` 会吃掉取代者的真 result → 挂起。区分:user-cancel/cancel-queued/forced-interrupt **会** bump（那些轮确实产出自己的收尾 result），steer-supersede **不** bump。四路径共用 `pendingOrphanResults`/`cancelled`/`cancelledResultSeen`，`activateTurn` 每次激活清零、recreation 前显式清零（fresh stream = fresh accounting）。

- **manager 返回块曾丢 `_meta`（T7 抓到的真 bug）。** consumer 的 settleSteered 设了 `_meta.claudeCode.steered`，但 manager `prompt` 的 return 只转 stopReason+usage → DE-2 wire 契约在 manager 边界断裂。端到端契约(consumer 产出→manager 返回→client)必须有端到端测试兜（fake 只验接线,SDK 排序假设由 D-E 真门独立兜）。

- **REORDER 误标 steered 只 fake 可造、真 SDK 不可达。** forced-interrupt 后若 echo-2 早于 turn-1 的 idle 到达，`activateTurn` 会把 turn-1 误标 steered;但 `submit` 在 push turn-2 前 `await query.interrupt()`，真 SDK 单条有序流令 idle-1 严格先于 echo-2 → 不可达。这类「fake 能造但真 wire 不产生」的缺陷是**非阻塞**（同 T6 那条），但测试注释要标明、别让后人误加 fake-only 用例。

- **gate 竞态守卫用同步计数器。** RC-1 的 `promptPending` 是**同步计数器**（enter 里任何 await 前 ++），堵住「prompt 已 enter、正 `await admitSpawn`、turn 未 push、`runtime.isBusy()` 仍 false」的窗口;控制 op 查 `promptPending>0 || runtime.isBusy()`。setModel 用独立 `configBusy`、**绝不**拒 `runtime.isBusy()`（B3:轮中 setModel 合法）。

流程教训:每任务独立对抗复审 + mutation 探针验测试非空(揪出 T8「headline active-turn 路径被 queued-path 平凡通过、cancelled=true 无覆盖」、T3「收养会话永不广告」等自欺绿)+ 双边闭环 + 合并态全面收尾审(专扫跨件 orphan 记账自洽)。see [[review-on-completion]]、[[pass-null-clean-not-self-validating]]、[[self-consistent-needs-independent-oracle]]。
