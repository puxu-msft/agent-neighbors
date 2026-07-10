---
name: taskoutput-block-returns-raw-transcript-on-timeout
description: TaskOutput(block) 在后台/SendMessage-续起的 subagent 上超时会返回截断的原始 JSONL transcript 淹没上下文；用足够超时或等完成通知
metadata: 
  node_type: memory
  type: reference
  originSessionId: f65604ae-7d66-4e59-bea4-186e8ae462c5
---

做 subagent-driven 长流程时,续起一个后台 agent(`Agent(run_in_background:true)` 或 `SendMessage` 续起已完成的 agent)后要拿它的结果,别用**短超时**的 `TaskOutput(block:true, timeout:小)`——**一旦超时,它返回的是那个 agent 的截断原始 JSONL transcript**(几千 token 的内部 thinking/tool_use 逐条),直接淹没主控上下文。本轮做 unbun 增强时我重复踩了 4-5 次。

正确做法二选一:
- **用足够长的超时**(如 300000-600000ms),让 agent 在超时前**完成**——完成时 `TaskOutput` 返回的是干净的最终 summary,不是 transcript。
- **干脆不 `TaskOutput`-block**,等**完成通知**(`<task-notification>`,以 user-role 消息自动送达)——它带的 `<result>` 就是干净 summary。

同步派发(`Agent(run_in_background:false)`)不受此影响——直接返回干净结果,首选用于 implementer/reviewer 派发。`TaskOutput` 已被标 DEPRECATED,原始 `.output` 文件是 JSONL transcript 符号链接,harness 也明确警告别 Read 它。相关:[[main-thread-impl-subagent-verify]]、[[review-on-completion]]。
