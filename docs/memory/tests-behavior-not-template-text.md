---
name: tests-behavior-not-template-text
description: "用户禁止对面向用户/agent 的模板文本做「全量字节不变」常驻测试；只测功能/行为，文本须能自由改"
metadata: 
  node_type: memory
  type: feedback
  originSessionId: c44dff32-b860-4929-8109-43c65d3e5171
---

用户明确：「无论如何都不应该对模板文本的全量不变性做测试，可以做功能性的，但不能要求它总是不变的」。

**Why:** 把每条用户/agent 可见文案逐字节钉死成常驻测试，会让文本变成冻结负债——每次措辞微调都炸测试，与「文本本就该自由迭代」相悖。这优先级高到推翻了既有的逐字节 pin 旧纪律。

**How to apply:**
- 测试断言**结构与变量接线、分支可区分**（如 expects_reply 真/假产出不同、批 N 条→N 行、list 排除自己、含关键插值变量），用 `assert.match`/包含断言，容忍措辞变化——不要 `assert.equal` 整句。
- 行为保持（重构不无故改文本）靠**重构期一次性 throwaway 的 before/after diff** 核验（不提交、不留常驻），而非永久不变性测试。
- 装配/模板的 byte-exact 正确性可在**重构期**对照旧公式断言一次性验证（属「重构未漂移」核验），但别把它固化成「文本永不变」的常驻 gate。
- 例外：bundle-freshness 这类「构建产物==源」的字节断言保留（那不是文本不变性，是构建一致性）。

关联 [[meaningful-complete-not-minimal]]、[[long-term-correctness-over-roi]]（可读性/正确性是独立目标轴，但「文本可改」压倒「防漂移」）。
