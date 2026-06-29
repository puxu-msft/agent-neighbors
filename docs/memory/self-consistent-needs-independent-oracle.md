---
name: self-consistent-needs-independent-oracle
description: 自己两端共享的假设不能当判据(自测自洽也照绿);wire/格式判据用独立 oracle(协议语义/参考实现/真对端);reviewer 修复建议照搬前也要自验
metadata:
  node_type: memory
  type: feedback
  originSessionId: d4acf9ab-4d36-4545-ad57-27dc66038d5d
---

wire/协议/格式判据问一句:这是协议语义还是我自己两端的 self-consistent 约定?后者一律可疑——自写编解码两端时共享错误假设两边都不报错、单测自洽照绿但 bug 真在,捅破它的是独立第二实现/真对端/spec 原文(三道防线全自洽,唯真对端兜住)。reviewer 发现问题价值高,但其修复建议照搬前要自验(尤其控制流层级、闭包边界、数值)。

**两面纪律完整版见 skill `.claude/skills/intercom-test-discipline`。** 配套 [[pass-null-clean-not-self-validating]]、[[review-on-completion]]。
