---
name: orchestrate-dont-diy-burn-context
description: 调研/across-files 信息收集阶段要并发外包给 agent、别自己 grep 大文件烧主上下文；主控居中调度+汇总决策
metadata: 
  node_type: memory
  type: feedback
  originSessionId: 32b58936-3d13-4b32-90c6-2dac10606c5b
---

2026-07-10:设计一个跨插件特性(codex-subagent 加 intercom 式异步互投)时,我在主线自己 grep 24MB 的 `refs/claude-code-2.1.206/app.pretty.js` 找 subagent 消息路由。用户两次纠正:「你不应该亲历亲为,你负责居中调度,充分并发 agents」。

**Why:** 在大代码库/多文件里找答案是典型的 fan-out 调研,自己逐段 grep 会把海量中间片段灌进主控上下文、挤占决策带宽,且串行慢。主控的价值是「居中调度 + 汇总判断」,不是当搬运工。派多个 agent 并发覆盖独立子问题,每个只回距离化的结论,主控上下文只留结论。

**How to apply:**
- 任务是「在大代码库里找 X / across files 调研现状 / 逆向一个大 bundle」→ 立即并发派 agent(一条消息多个 Agent 调用),给足工具 + 明确判据,自己只汇总。别自己 grep/read 大文件。
- 任务是「我在写这一段实现代码 / 做紧耦合的小编辑」→ 主线自己做(见 [[main-thread-impl-subagent-verify]] 的边界:那条讲*实现*阶段自己在主线做+随时拉 subagent 核验;本条讲*调研/信息收集*阶段应外包)。
- 边界判据:找答案=外包并发;写代码=主线。审查也外包(见 [[review-on-completion]])。
- 配合 [[taskoutput-block-returns-raw-transcript-on-timeout]]:后台 agent 用完成通知/足够长超时收结论,别短超时 block 拉回原始 transcript。
