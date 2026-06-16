---
name: fix-all-comparison-sites
description: 修归一化键 / id 粒度类 bug 时，要修每一处比较点，不只是显眼那处
metadata:
  node_type: memory
  type: feedback
  originSessionId: ab97a108-a888-4e3d-9ff9-978cfad2fd29
---

根源在于"在错误粒度上比较值"的 bug（如完整 ULID vs 6 位 `shortRef`），通常在不止一处比较点复发。要全修，否则方案半生效、在漏掉的那处静默失效。

**Why:** neighbors reply 匹配修复中（2026-06-16），显眼点是 `deliver.mjs::hasReply`（`m.reply_to === reqId`）。对抗复审者发现第二处一模一样的 `m.reply_to === replyTo` 在 `watcher-run.mjs:64`（reply *预览*过滤）。只修第一处会让 watcher 正确*唤醒*、但预览在正被修复的那个场景下静默空白。

**How to apply:** 改一处相等/归一化时，`grep` 全仓搜同一被比较的字段/值，逐处一致地修。最好让它们走同一个归一化函数。靠独立复审者帮你找到漏掉的点（[[subagent-consensus-before-reporting]]）。
