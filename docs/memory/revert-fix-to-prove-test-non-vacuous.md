---
name: revert-fix-to-prove-test-non-vacuous
description: 验一个回归/修复测试是否真兜住 bug：把修复回退再跑，若仍绿则它啥都没 fence；平台相关的时序测试尤其常是空测
metadata: 
  node_type: memory
  type: feedback
  originSessionId: dae2849f-5671-4f0b-ae60-733e6e9c2429
---

要确认一个「回归测试/修复测试」真的兜住了它声称的 bug，**把修复那一行回退、再跑该测试**——如果它依然绿，它 fence 的是空气(false confidence)。这是 review 一个「我加了测试证明修好了」声明时的独立判据。

**Why:** 本会话 Form-B 收尾，一个 subagent 声称「>200KB stderr-flood 测试兜住了 hybrid 的 stderr-pipe 死锁」。最终复审者不信声明，去隔离 worktree 把 `stdio:['pipe','pipe','inherit']` 那行回退、重跑——**测试仍旧 pass**。根因:WSL2/libuv/bun 会把子进程未读的 stderr pipe 自动抽进父进程缓冲,所以「未读 pipe 撑满就死锁」这个经典失败在本运行时根本不复现。那个 flood 测试是平台相关的空测,给的是假信心;修复本身(stderr 继承、诊断对齐、避免父堆无界缓冲、可移植性)是对的,但「死锁」措辞被夸大了。

**How to apply:**
- 派/审「修复+回归测试」时,要求报告里带 **revert-red / restore-green** 证据(回退修复→测试变红,恢复→变绿),否则视同未证。
- 依赖时序/资源上限/竞态触发的失败,常在不表现该失败的运行时上把测试变成空测。优先用**确定性白盒 oracle**替代:本例把「无死锁」的时序测试换成「spy 注入的 spawnImpl,断言 child 以 `stdio[2]==='inherit'` 派生」——回退即红,与运行时管道行为无关。
- 修复的注释/文案也别夸大失败模式(别写「deadlock/hang」当它在目标运行时不复现);写真实属性。
- 这是 skill `verifying-authoritative-claims`（通过/空/干净不自证）、skill `.claude/skills/intercom-test-discipline`（独立 oracle）、skill `spec-plan-exec-workflow`（完成前对抗复审）的姊妹:绿灯不自证,得确认检查真能区分「修好」与「没修」。
