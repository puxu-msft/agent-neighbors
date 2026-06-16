---
name: subagent-consensus-before-reporting
description: 报告结论或实施修复前，先与独立 subagent 审计/复审达成共识（用户对此设了门槛）
metadata:
  node_type: memory
  type: feedback
  originSessionId: ab97a108-a888-4e3d-9ff9-978cfad2fd29
---

做审计、复审、或设计非平凡修复时，在**向用户报告结论之前**、**实施之前**，先与独立 subagent 审计/复审达成共识。用户在一次会话里两次强制此点（2026-06-16）：先是"与 subagent audit/review 达成一致后向用户报告"，后又打回一次 ExitPlanMode 追问"与 subagent audit/review 过达成共识了吗"——即修复*方案*（不只是发现）也必须过独立复审。

**Why:** 独立对抗复审能抓住单遍漏掉的东西——本会话里一个复审者发现了**第二处**全等比较点（`watcher-run.mjs:64`），我只改 deliver.mjs 的方案在那处半修。自信 ≠ 验证。

**How to apply:** 派一个 subagent（general-purpose，对抗式措辞——"试着反驳/击破它"）去验证**发现**与**修复方案**两者，附 file:line 证据。归一到共识，报告共识，再实施。别在未复审的修复方案上 ExitPlanMode / 开始写码。见 [[fix-all-comparison-sites]]。
