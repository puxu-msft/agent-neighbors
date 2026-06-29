---
name: fix-all-comparison-sites
description: 修归一化键 / id 粒度类 bug 时，要修每一处比较点，不只是显眼那处
metadata:
  node_type: memory
  type: feedback
  originSessionId: ab97a108-a888-4e3d-9ff9-978cfad2fd29
---

根源在「错误粒度上比较值」的 bug(完整 ULID vs 6 位 shortRef)通常多处比较点复发,全修否则半生效、漏处静默失效。实证:reply 匹配修复显眼点是 `deliver.mjs::hasReply`,对抗复审揪出第二处 `watcher-run.mjs:64` 同形——只修一处会让预览静默空白。改一处相等/归一化就 grep 全仓搜同一字段,最好走同一归一化函数。

**全仓兜底配方见 skill `.claude/skills/intercom-sweep`。** 靠独立复审帮找漏点 [[review-on-completion]]。
