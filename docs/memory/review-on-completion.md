---
name: review-on-completion
description: 完成/报告/实施前都要派独立对抗 subagent 复审达成共识——无条件(连翻译/改记忆这种琐碎改动也不跳过)；发现与修复方案都要过共识，别在未复审方案上 ExitPlanMode
metadata: 
  node_type: memory
  type: feedback
  originSessionId: d4acf9ab-4d36-4545-ad57-27dc66038d5d
---

把"完成 → 独立对抗复审"当成无条件反射：完成任何任务后、向用户报告结论前、动手实施前，先派一个独立 subagent 审/复审并达成共识。两条铁律：

1. **无条件——别预判"太简单不值得审"。** 随时随地，完成一项任务都要回头审它，尤其翻译、文案、改记忆这类看似低风险的改动。"看着简单"恰是漏检高发区，**不预先判断**某改动"太琐碎、不值得审"。
2. **发现与修复方案都要过共识——别在未复审方案上 ExitPlanMode。** 不只验"发现"，修复*方案*本身也必须过独立复审才能报告/实施。

**Why:** 自信 ≠ 验证，自评有盲点，独立对抗复审能抓住单遍漏掉的东西。用户在一次会话里两次强制此点（2026-06-16）：先要求"与 subagent audit/review 达成一致后再向用户报告"，后又打回一次 ExitPlanMode 追问"与 subagent review 过达成共识了吗"——即修复方案也必须过审。两则实证：① 一个复审者发现了**第二处**全等比较点（`watcher-run.mjs:64`），我只改 deliver.mjs 的方案在那处半修——见 [[fix-all-comparison-sites]]；② 把全部记忆批量转中文后我直接当完事，用户追问才补审（翻译的真实风险=串/漏技术 token、改原意、断 `[[链接]]`、坏 frontmatter）。纪律是"不该等人问"。

**How to apply:** 任何任务收尾、对用户说"完成"或 ExitPlanMode 之前，派一个独立 subagent（general-purpose，对抗式措辞——"试着反驳/挑错/击破它"），按该改动的失败模式给检查清单（翻译→token/链接/原意保真；代码→见 [[fix-all-comparison-sites]]；wire/格式→见 [[self-consistent-needs-independent-oracle]] 用独立 oracle）。验**发现**与**修复方案**两者、附 file:line 证据，归一到共识，报告共识，再实施——别在未复审的方案上 ExitPlanMode / 开始写码。承重交付一轮不够，多视角并行审。配合 [[completion-updates-docs]]（完成时还要更新活文档）、[[pass-null-clean-not-self-validating]]（连"通过"本身都可能是假象）。
