# channel 推送去重 Tier2 — POC FINDINGS

**前提(用户已 patch CC):** channels 总是可用，`notifications/claude/channel` 推送**必落地**。
故 `chancursor 推进 == 内容已到上下文`，去重无假阳性风险。本 env 工作于此前提，不再质疑 channel 是否落地。

## 问题复现

默认 `DELIVERY_MODE=auto` 下，同一条邻居广播被**显示两次**：先经 channel `<channel>` 实时推送，再经 Stop 钩子注入。
根因：channel-server 把 `deliveryMode()`(默认 `'auto'`) 原样写进存活标记；on-stop 去重门控是 `channelMode(sid)==='channel'`([on-stop.mjs:18])，故 `'auto'` 下去重被关 → 重显。
**仅显示层重复**：投递游标(cursor.mjs)只进一次，无双提交/无丢消息。golden-puma 的 de-dup Step1+2 已正确，只是被门控关着。

## POC1 — 机制证明 (`poc.mjs`，跑真实 on-stop.mjs)

| 场景 | 标记 mode | 结果 | 含义 |
|---|---|---|---|
| A 复现 | `auto` | 重显(dup) + commit | 复现用户所见 |
| B Tier2 | `channel` | **不重显** + 仍 commit | 重复消除、不丢 |
| C 安全 | 无标记(channel 关) | 全显示 + commit | 降级安全(未 patch 兜底) |

**结论：** Tier2 = channel-server 在「落地可保证」时往标记写 **effective=`'channel'`**(而非原样回显 config)。
**on-stop 去重逻辑零改动。**

## 探索并放弃：capability 探测路（完整调查见 `capability-investigation.md`）

一度尝试让 channel-server 经 `getClientCapabilities()` 自动探测「推送是否落地」，据以决定 effective 模式（曾有 poc2 + probe-server 脚本，已删；**完整调查过程、踩坑与证据见 [`capability-investigation.md`](./capability-investigation.md)**）。放弃，两个原因：
1. **不必要**：前提已定——channels 恒可用、推送必落地（[[channels-always-available-patched]]）。落地是给定的，无须探测。
2. **不可行**：cobalt-raven 从 channel-server.mjs 时序确认——推送是 fire-and-forget（`server.notification(...).catch(()=>{})`），**接收侧无任何 hook/写点**会在 agent 消费 `<channel>` 时触发，故「落地」无法被动确定性检测。探针那次 `hasExperimentalChannel:false` 还是过早快照（写一次即停，早于 channel 注册），不可采信。

**结论：自动检测落地不可能。**

## 最终方案（已落 main）：插件启用即断言

自动既不可能，就用 **「启用 neighbors-channel 插件」本身作 Tier1 断言**——启用即声明「我用 channel 推送且它落地」。实现 = 把 channel 插件 `plugin.json` 的 `DELIVERY_MODE` 默认 `auto→channel`（f5168fe）：

- channel server 写 mark=channel → `on-stop.mjs:18` + `on-post-tool-use.mjs:22` 两处 `==='channel'` 门控**自然通过**，golden-puma 的去重逻辑**零改**。
- 安全契约现成：README 规定 channel 须带 `--dangerously-load-development-channels` 才生效 →「插件启用 + 正确启动 = 落地 = 去重安全」；用户 patch 让「正确启动」恒真。
- 未 patch 用户若开了插件却没正确启动 → 设 `DELIVERY_MODE=hooks` 或停用插件（plugin.json 描述已注明）。

**附带（d3b9e1a，P6.2b）**：chancursor/channel-server 推送游标 `id→_order` 跨机收口（FS 下 `_order===id`，单机行为零变化；严格未动 pump 推送集合，留给 golden-puma 惊群修复）。

> 早期还设计过把 on-stop 门控直接放宽到 `channelMode!==null`，后收敛到「翻默认值」形态——零碰去重逻辑、语义不变，更干净。


