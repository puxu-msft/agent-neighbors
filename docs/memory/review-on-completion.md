---
name: review-on-completion
description: 完成/报告/实施前都要派独立对抗 subagent 复审达成共识——无条件（连翻译/改记忆这种琐碎改动也不跳过）；发现与修复方案都要过共识，别在未复审方案上 ExitPlanMode；**复审是闭环——修复后必须回到同一个复审者再确认其同意已解决，绝不单方面自 certify「我修好了」**；多件任务全部落地后还要一道全面收尾 subagent 审合并态全局
metadata: 
  node_type: memory
  type: feedback
  originSessionId: d4acf9ab-4d36-4545-ad57-27dc66038d5d
---

把「完成 → 独立对抗复审」当成无条件反射：完成任何任务后、向用户报告结论前、动手实施前，先派一个独立 subagent 审/复审并达成共识。两条铁律：

1. **无条件——别预判「太简单不值得审」。** 随时随地，完成一项任务都要回头审它，尤其翻译、文案、改记忆这类看似低风险的改动。「看着简单」恰是漏检高发区，**不预先判断**某改动「太琐碎、不值得审」。
2. **发现与修复方案都要过共识——别在未复审方案上 ExitPlanMode。** 不只验「发现」，修复*方案*本身也必须过独立复审才能报告/实施。
3. **多件任务全部落地/合并后，还要一道「全面收尾」subagent——审合并态全局，不止逐件。** 各件分别审过 ≠ 合并态审过。收尾 subagent 专扫**跨件遗漏**：所有 docs/roadmap/记忆是否都对账（含 tracked repo 与 auto-memory 两份副本）、集成接缝（别人并行改的东西有没有把你依赖的东西动了）、孤立 spec、死代码、commit 声称与代码是否相符、合并/rebase 有没有丢改。这类是逐件审**结构性看不见**的。
4. **复审是闭环——修复后回到同一复审者再确认，绝不自 certify。** 复审者提出 N 个发现后，我修复，然后**必须把修复送回提出问题的那个复审者**（subagent 可经 agentId/SendMessage 续起、上下文还在），让它逐条判 AGREED / NOT-RESOLVED（附原因）/ NEW-ISSUE，迭代到共识、或把残留分歧显式记录在案。**单方面「我读了你的反馈、我认为我处理了」不是共识**——「达成共识」是双边的，提出缺陷的人要点头才算解决。自己改完自己宣布解决，等于又一次自评盲点（正是复审本要防的）。

**Why:** 自信 ≠ 验证，自评有盲点，独立对抗复审能抓住单遍漏掉的东西。用户在一次会话里两次强制此点（2026-06-16）：先要求「与 subagent audit/review 达成一致后再向用户报告」，后又打回一次 ExitPlanMode 追问「与 subagent review 过达成共识了吗」——即修复方案也必须过审。又一次（2026-06-17）：两件 follow-up（find-session-on-Redis、claim new∩cur）我**各自**派了对抗复审且都绿、合并完成，便直接向用户报「完成」；用户追问「做完了要 subagent 参与全面收尾，这些纪律你做到了吗」——我确实漏了**最后那道全面收尾**。补派收尾 subagent 立刻揪出：tracked repo 记忆 `docs/memory/storage-1b-carried-followups.md` 仍把已合入 main(eb8c309) 的 claim new∩cur 写成「⏳ 仍未做」（我只同步了 auto-memory 那份、漏了 repo 那份），且 MEMORY.md 索引同样陈旧——这种**跨件 doc 漂移**逐件审结构性看不见。三则实证：① 复审者发现**第二处**全等比较点（`watcher-run.mjs:64`）我只半修——见 [[fix-all-comparison-sites]]；② 批量转中文记忆后直接当完事，用户追问才补审；③ 上述跨件 doc 对账漏检。纪律是「不该等人问」。又一则（2026-06-27）:claude-remote-3rd 重构文档集,我派对抗复审 subagent 抓出 5 个 BLOCKER + 多处虚假事实声明,我**逐条修了、还写了 review-notes，却没把修复送回复审者确认就向用户报「已修、复审有价值」**——单方面自 certify。用户追问「修复后是否重新问对应 subagent 达成共识了」才暴露:我把闭环砍成了「review→fix→自证」。补救:经 agentId/SendMessage 续起原复审者、把 commit 的修复逐条送回求 AGREED/NOT-RESOLVED/NEW-ISSUE。**复审者可续起,闭环成本很低,没有不闭环的借口。**

**How to apply:** 任何任务收尾、对用户说「完成」或 ExitPlanMode 之前，派一个独立 subagent（general-purpose，对抗式措辞——「试着反驳/挑错/击破它」），按该改动的失败模式给检查清单（翻译→token/链接/原意保真；代码→见 [[fix-all-comparison-sites]]；wire/格式→见 [[self-consistent-needs-independent-oracle]] 用独立 oracle）。验**发现**与**修复方案**两者、附 file:line 证据，归一到共识，报告共识，再实施——别在未复审的方案上 ExitPlanMode / 开始写码。承重交付一轮不够，多视角并行审。配合 [[completion-updates-docs]]（完成时还要更新活文档）、[[pass-null-clean-not-self-validating]]（连「通过」本身都可能是假象）。
