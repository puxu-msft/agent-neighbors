---
name: tests-behavior-not-template-text
description: 测试断言行为/结构/接线，绝不对面向用户/agent 的模板文本(描述/提示/回执/persona/报错措辞)做「全量字节不变」常驻断言；真·契约串与「派生产物==源」一致性断言是例外
metadata:
  node_type: memory
  type: feedback
  originSessionId: c44dff32-b860-4929-8109-43c65d3e5171
---

用户两会话两度明确:测试绝不逐字钉死可演化的模板文案(工具描述/提示/回执/persona/报错 prose),零行为价值、只逼着每次改词疲惫同步,优先级高到推翻既有逐字节 pin 旧纪律。断言行为/结构/字段存在+变量接线+分支可辨,用 assert.match 容忍措辞;行为保持靠重构期一次性 throwaway diff,不固化成常驻 gate。例外:真·契约串、「派生产物==源」一致性断言。

**完整断言示例与例外见 skill `.claude/skills/intercom-test-discipline`。** 关联 skill `.claude/skills/intercom-sweep`（改一处比较点/改名后全仓全类型 grep 逐 hit）、skill `spec-plan-exec-workflow`（完成前无条件对抗复审）。
