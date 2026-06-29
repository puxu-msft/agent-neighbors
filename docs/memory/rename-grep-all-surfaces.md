---
name: rename-grep-all-surfaces
description: 重命名/删一个有名字的符号(尤其 MCP 工具名)波及非代码面（allowed-tools 白名单=能力门/persona/文档表/测试名串/manifest/注释）；逻辑导向复审系统性漏；唯一兜底=声明完成前对该符号全仓全类型 grep 逐 hit triage
metadata:
  node_type: memory
  type: feedback
  originSessionId: 0e8dc68a-557c-4dcf-aeed-09f30bd4ba83
---

重命名/删一个会被多处文本引用的名字(MCP 工具名、导出符号),引用面远大于代码调用点,散进非代码面:skill 的 `allowed-tools` 白名单(能力门——没跟上则工具调不出)、persona 注入、文档表(ARCHITECTURE/README)、测试名字串、注释、manifest。逻辑导向的对抗复审系统性漏这些(本会话 read→query 咬了 4 次,第 4 次正因 grep 写成枚举子目录漏了仓库根 README)。判据:改一个会被文本引用的名字,**声明完成前全仓全类型 grep + 逐 hit triage** 是强制收尾步。

**完整 how-to(grep 命令、triage 表、非代码面清单)已固化为 skill `.claude/skills/intercom-sweep`——触发式;此条作每轮背景兜底。** 同源 [[fix-all-comparison-sites]]、呼应 [[completion-updates-docs]]。
