---
name: tests-behavior-not-template-text
description: 测试断言行为/结构/接线，绝不对面向用户/agent 的模板文本(描述/提示/回执/persona/报错措辞)做「全量字节不变」常驻断言；文本须能自由改，byte 保持只在重构期一次性 throwaway diff 核验；真·契约串与「派生产物==源」一致性断言是例外
metadata:
  node_type: memory
  type: feedback
  originSessionId: c44dff32-b860-4929-8109-43c65d3e5171
---

用户两会话两度明确：测试**绝不**逐字钉死可随时演化的模板文本——工具描述、提示串、回执措辞、persona 介绍、报错 prose、lock 提示等。「无论如何都不应该对模板文本的全量不变性做测试，可以做功能性的，但不能要求它总是不变的。」byte-pin 这些展示文案零行为价值，只逼着每次改词「疲惫地」同步测试，是纯负担。

**Why:** 把每条用户 / agent 可见文案逐字节钉死成常驻测试，会让文本变成冻结负债——每次措辞微调都炸测试，与「文本本就该自由迭代」相悖。这优先级高到**推翻了既有的逐字节 pin 旧纪律**。（2026-06-16：做「去 from」工单时我反复更新 server-outputs / deliver / watcher-run / hook 等测试里的模板 byte-pin，用户斥责「为什么你在为测试中的描述文本疲惫更新，这是错误的，测试不要写死这些可能会随时被改动的模板文本」。）

**How to apply:**
- 断言**行为 / 结构 / 字段存在 + 变量接线 + 分支可区分**，用 `assert.match` / 包含断言，容忍措辞变化——不要 `assert.equal` 整句：
  - 回执含解析出的发方别名 + 收件方 + `id=`（验 from 注入这一行为），而非整句「X 已投递消息（id=…）给 Y」。
  - 报错断言判**路径 / 类别**：用稳定子串或语义（如 `/尚未就绪|稍后重试/`）、或验证抛错发生，而非 `e.message === '本会话别名尚未就绪，请稍后重试。'`。
  - 行格式只钉**结构骨架**（分隔符 `[#…→…]`、字段顺序、`↩#`、`id=` 存在），不钉 prose。
  - 分支可辨示例：expects_reply 真 / 假产出不同、批 N 条 → N 行、list 排除自己、含关键插值变量。
- **行为保持**（重构不无故改文本）靠**重构期一次性 throwaway 的 before/after diff** 核验（不提交、不留常驻），或对照旧公式一次性断言「重构未漂移」；绝不固化成「文本永不变」的常驻 gate。新写 / 改测试时顺这个方向，别再加逐字 pin。
- **例外**：① 极少数真·契约串（协议常量、跨系统边界格式）可保留逐字断言；② 「派生产物 == 源」这类一致性字节断言保留——那是构建一致性、不是文本不变性（如曾经的 bundle-freshness；适用于任何有派生物的仓库，本仓库现已无 bundle）。

关联 [[fix-all-comparison-sites]]、[[review-on-completion]]、[[meaningful-complete-not-minimal]]、[[long-term-correctness-over-roi]]（可读性 / 正确性是独立目标轴，但「文本可改」压倒「防漂移」）。
