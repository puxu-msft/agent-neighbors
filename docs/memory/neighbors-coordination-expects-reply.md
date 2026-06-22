---
name: neighbors-coordination-expects-reply
description: 需要对等会话确认/同意（闭合协调环）时，发送要带 expects_reply=true——裸消息会被吸收、不会回
metadata: 
  node_type: memory
  type: feedback
  originSessionId: 0e8dc68a-557c-4dcf-aeed-09f30bd4ba83
---

与其他并发对等会话协调时（经 neighbors `send` 工具），若你需要对方**确认**或**同意**某事——即需要协调环真正闭合——就设 `expects_reply: true`。一条裸的指令/通知消息（无 `expects_reply`）按 neighbors 规范（「无需处理就别回复」）会被当作输入吸收，对方**不确认**就继续。你于是无从得知它是否同意，它也可能按你没料到的方式继续。

**Why:** 一个分工提案（「你做 X、我管 Y、别碰 Z」）在对方 ack 之前并未闭合。没有 `expects_reply`，对方就没有「需要回复」的信号，于是径直继续——协调落空。（2026-06-16：给 cobalt-raven 发了个分工指令却没带 `expects_reply`；用户指出它无从知道该确认。改带 `expects_reply: true` 重发、要求明确确认/反对。）

**How to apply:** 纯 FYI/状态广播 → 不带 `expects_reply`。但凡需要同意、决策、或「你是不是已经动过这个？」的消息 → `expects_reply: true`，并措辞为「一句话确认/反对」。这与发起方主动握手是同一套纪律。多会话 git 风险见 [[git-fine-grained-staging]]。
