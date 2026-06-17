---
name: no-meaningless-line-wrapping
description: 用户极度厌恶为列宽硬折行；散文/注释/文档一段写成一行，靠编辑器软换行
metadata: 
  node_type: memory
  type: feedback
  originSessionId: d4acf9ab-4d36-4545-ad57-27dc66038d5d
---

用户极度厌恶「无意义的因行宽而换行」——即为了满足某个列宽（80/100/120）而把一段连续的散文、注释或文档硬折成多行。

**Why:** 硬折行让文本在不同视口/编辑器里重排错乱，diff 噪声大，复制困难；现代编辑器会软换行，无需手动折。

**How to apply:** 写 Markdown 文档、代码注释、计划文件、commit body、记忆正文时，**一个逻辑段落写成一行**，靠编辑器软换行，不在中途插硬换行。仅在语义需要时换行（列表项、段落之间、代码块）。这条适用于本项目所有产出。语言规范见 [[chinese-language-convention]]。
