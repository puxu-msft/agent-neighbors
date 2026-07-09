---
name: channel-self-probe-pending-acceptance
description: intercom channel 自检探针已实现+645 确定性测试全绿并合入 main（会话静默自知实时接收就绪）；但真机 render 验收 AC1-3 + B1(/clear 进程语义)仍待一次交互式会话人工核验——headless -p 跑不了
metadata:
  node_type: memory
  type: project
---

intercom 的 **channel 自检探针**（session 静默自知「channel 实时接收是否就绪」：SessionStart 落 Redis 标记 `selfprobe:<sid>` → server `armChannelPump` arm-read + 2s 轮询 → `pushSelfProbe` 发纯正向 `⟦intercom:channel-ready⟧` `<channel>` 通知；正向-only、收不到不推论、零投递路径交互）**已实现并合入 main、645 确定性测试全绿**。这是一条**指针 + 一个在途 TODO**——完整设计/实现/机制见活文档，不在记忆复述（[[knowledge-routing-docs-vs-memory]]）：

- 设计 spec：`plugins/intercom/docs/specs/2026-07-09-channel-self-probe-design.md`
- 实施 plan：`plugins/intercom/docs/plans/2026-07-09-channel-self-probe.md`
- 机制：ARCHITECTURE §8.1；CHANGELOG；验收：ACCEPTANCE §8。

**在途 TODO（别忘）：真机 render 验收未过。** 确定性层只证到「server 调了 `notification()`」，**没证 CC 真把它 render 进模型上下文**（spec §7 oracle 铁律：发了≠落地）。仍待一次**交互式**真机会话核验：**AC1** 带 channel 补丁→transcript 出现 `⟦intercom:channel-ready⟧`；**AC2**（配对正控）不带补丁→不出现；**AC3** `/clear`→重现；**B1** `/clear` 是否换 MCP server pid（决定 hook 标记是载重还是双保险，§5.1）。**headless `claude -p` 跑不了**（不执行 SessionStart 钩子体，见 [[channels-always-available-patched]] 2026-07-09 追加）；须 `/plugin update intercom` 拉活码 + 交互启动。AC1-3 过后把 spec 按其 §11 归档进 `plugins/intercom/docs/archive/specs/`。
