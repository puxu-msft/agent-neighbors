---
name: tests-assert-behavior-not-template-prose
description: 测试断言行为，绝不写死可随时变动的模板文本（描述/提示/回执/persona/报错措辞）
metadata: 
  node_type: memory
  type: feedback
  originSessionId: 2e86b91f-ff02-4ab7-9dcc-689f6b3026a5
---

测试**绝不**逐字钉死可随时被改动的模板文本——工具描述、提示串、回执措辞、persona 介绍、报错 prose、lock 提示等。这些是展示文案、会频繁演化，byte-pin 它们只会逼着每次改词都「疲惫地」同步更新测试，零行为价值、纯负担。

**Why:** 用户明确斥责（06-16，做「去 from」工单时我反复更新 server-outputs/deliver/watcher-run/hook 等测试里的模板 byte-pin）：「为什么你在为测试中的描述文本疲惫更新，这是错误的，测试不要写死这些可能会随时被改动的模板文本」。模板文案的「正确措辞」不是测试该守的契约；行为才是。

**How to apply:**
- 断言**行为/结构/字段存在**：回执含解析出的发方别名 + 收件方 + `id=`（验证 from 注入这一行为），而非整句「X 已投递消息（id=…）给 Y」。
- 报错断言判**路径/类别**而非整句 prose：用稳定子串或语义（如 `/尚未就绪|稍后重试/`）、或验证抛错发生，而非 `e.message === '本会话别名尚未就绪，请稍后重试。'`。
- 行格式只钉**结构骨架**（分隔符 `[#…→…]`、字段顺序、`↩#`、`id=` 存在），不钉 prose。
- 本项目有专门的「去逐字锁测试」清理（violet-finch 域）：byte-pin 降级为行为断言。新写/改测试时顺着这个方向，别再加逐字 pin。
- 例外：极少数真·契约串（协议常量、跨系统边界格式）可保留，但展示文案不算。

关联 [[fix-all-comparison-sites]]、[[review-on-completion]]。
