---
name: channels-always-available-patched
description: 用户给 Claude Code 打了补丁，claude/channel 推送恒为开启——本环境不要再纠结 allowlist/flag 门控
metadata:
  node_type: memory
  type: project
  originSessionId: 25975b52-ac9c-444b-9be1-66838e5c6442
---

用户给自己的 Claude Code 打了补丁，使 `claude/channel` 通道**恒可用**——`notifications/claude/channel` 推送总能落进上下文，与 `--dangerously-load-development-channels` 标志或 per-plugin allowlist 无关。

**Why:** 这消除了 channel 推送去重工作的关键不确定性。fire-and-forget 推送不会再被静默丢弃，故「`chancursor` 推进 == 内容确实到达了上下文」。

**How to apply:** 做 channel/投递去重时（`DELIVERY_MODE=auto` 对 channel 已推消息的重显，见 [[storage-1b-carried-followups]] 与 golden-puma 的 de-dup Step1+2），**不要**设计能力探测 / 落地探测。本前提下按 chancursor 去重无条件安全——原本的悬念是「能否得知推送落地」，此处答案恒为「是」。别再翻出 allowlist/flag 顾虑。产品化注记：未打补丁的用户仍需安全门控，故正式改动须保留 fallback——但 POC/本环境工作按恒开假设。
