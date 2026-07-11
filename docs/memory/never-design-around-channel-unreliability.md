---
name: never-design-around-channel-unreliability
description: "铁律——永远不要基于「channel push 不可靠」设计功能或护栏；channel 可靠性由用户 patch 承担并开启，不是模型该防的风险"
metadata: 
  node_type: memory
  type: feedback
  originSessionId: 32b58936-3d13-4b32-90c6-2dac10606c5b
---

**决策头（铁律，反复违反过，须机械自查）：** 设计 codex-subagent / intercom / 任何用 `notifications/claude/channel` 的功能时，**绝不**以「channel push 可能丢消息」为前提去加兜底、降级、双投对账、「poll 才是唯一权威」之类护栏。**channel 的可靠性是用户的责任**——用户总是给 claude 打 channel 补丁、承担并开启这条通道；把 push 当**可靠主通道**设计即可。

> 权威定居：此判断已固化为**仓库级 ADR-0001**（`docs/decisions/0001-channel-push-reliability.md`，证据/机制/影响面全在那）。本记忆只留**行为自查钩子**（下方 How to apply）+ 触发指针，不重复 ADR 详情。

**Why:** 2026-07-11 用户严厉纠正：我把 channel 的不可靠**彻底放大**，spec 的整个地基（§2.0「所有内容进 ring buffer、poll 唯一权威、push 只是不可靠加速层」+ BLOCKER-1 的严重性 + seq 双投对账）全建在「channel 会丢」这个**被否定的错误前提**上。根因：我把「用户没 patch 的假想退化态」当常态设计（详见 [[channels-always-available-patched]]）。「最新版没 patch 丢消息是用户活该」——那是用户自招、自修的瞬态，不是系统缺陷，**不该反向污染设计基线**。为一个用户随手就修的状态牺牲主通道设计，是本末倒置。

**How to apply:**
- **设计功能**：内联直驱 + patched 环境，channel push 是**可靠主通道**。要低延迟送达就直接送，别加「怕丢所以还得 poll 兜底/双投/去重对账」那套。
- **写护栏**：不为「channel 可能丢」写护栏。poll/buffer 若保留，定位是**架构墙兜底**（idle 不唤醒、子代理路由不到、断连重连、历史补取），**不是**「因为 push 不可靠」。措辞上把「push 是不可靠加速层」改成「push 是主通道」。
- **真正该防的**只有架构墙（idle/子代理——那是路由边界不是丢）和自招瞬态（没重打补丁/钩子层死——用户/环境自修），见 [[channels-always-available-patched]]。
- **自查触发**：当我正要写「怕丢/兜底/at-most-once/poll 权威/双投对账」且理由涉及 channel push 可靠性时，停——这条铁律否定它。
