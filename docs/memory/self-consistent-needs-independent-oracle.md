---
name: self-consistent-needs-independent-oracle
description: 自己两端共享的假设/约定不能当正确性判据(自家测试自洽也照样绿)；wire/协议/格式判据用独立 oracle(协议语义/参考实现/真对端)；reviewer 发现问题价值高但其修复建议照搬前必自验
metadata: 
  node_type: memory
  type: feedback
  originSessionId: d4acf9ab-4d36-4545-ad57-27dc66038d5d
---

任何 wire / 协议 / 格式判据，问一句："这是协议语义（字段 / flag / spec 原文）还是我的 **self-consistent 约定**（我自己两端的默契 / 编号范围 / 不可信输入自证）？" 后者一律可疑，用前者。本项目里 reply 匹配、id 粒度（完整 ULID vs 6 位 shortRef）、消息投递判据都属此类——正确性判据必须是**真实契约 / 真对端行为**，不是"我自己读写两端约定好就行"。

**Why:** 自己既写编码端又写解码端时，共享的错误假设两边都不报错——单测用的数据恰好自洽，所以测试绿，但 bug 真实存在。catch 它的恰恰是**独立第二实现 / 真对端 / spec 原文**（differential oracle 的全部价值）。最强的印证：self-consistent 假设不止骗过自家测试，还能骗过"我读的 spec"和"architect review"——三道防线全自洽，唯一捅破的是真对端 / 参考实现作独立 oracle。

**两面纪律：**
1. **别自证。** 不把"我两端都这么约定"当正确性证明；wire/格式判据用协议语义，不用编号默契；不可信输入的边界校验用独立 oracle（如真实大小 / 真实长度），不用输入自己声明的值。
2. **reviewer 的修复建议照搬前也要自验。** reviewer **发现问题**的价值高，但它的**修复建议**（"改成 X 就等价 / 更一致 / 应该"）会错——尤其控制流嵌套层级、宏 / 闭包边界、数值这类。照搬前按"这个 break/return 跳哪层？这个值对吗？"自己再核一遍语义。review 是独立视角，不是免责权威。

**How to apply:** 凡自定义 wire / 格式 + 自测 + 自证 spec，三者同源不算验证，必须真对端（真客户端 / 参考实现 / 上游真实响应）独立核。配套 [[pass-null-clean-not-self-validating]]（连"通过"本身都可能是假象）、[[review-on-completion]]（独立对抗复审）。
