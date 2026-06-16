---
name: distill-lessons-at-boundaries
description: 元纪律——在工作边界(phase/会话/交接)主动提炼可复用经验/教训/偏好并核验已用恰当渠道沉淀；捕获阈值=凡具通用价值都可作记忆；并主动维护既有记忆库(陈旧→修/近义→互链/冗余→删)，不止 append-non-dup
metadata: 
  node_type: memory
  type: feedback
  originSessionId: d4acf9ab-4d36-4545-ad57-27dc66038d5d
---

用户把"对可复用知识的提炼与沉淀"确立为 **standing 元纪律**（不是一次性请求）。在工作边界（一个 phase / 语义单元完成、会话将结束、要交接 new context 时），主动做这两件事，不等用户开口：

**1. 提炼。** 回顾本段工作，找出可复用的经验 / 教训 / 偏好——技术坑、设计教训、用户偏好 / 纠正、流程改进。**捕获阈值 = 凡具有通用价值的都可以作为记忆**：判据是「换个项目 / 未来的我还用得上吗」，是就落记忆，别因为「这只是顺带说的一句」或「不够大」而漏掉。包括用户在过程中随口立的工作方式约束本身。

**2. 核验流传。** 逐条确认每个都用**恰当渠道**沉淀了（见 [[knowledge-routing-docs-vs-memory]] 的归类）：工作风格 / 偏好 / 纠正 → 记忆(feedback)；项目进度 / 状态 → 记忆(project)+ ROADMAP / PROGRESS；可复用技术教训 → 记忆或 docs；被这次改动改得过时、或专门追踪它的常规文档 → 随改随同步（见 [[completion-updates-docs]]）。核验时实际 read MEMORY.md 对照已存的，找缺口、更新而非重复。

**3. 主动维护已存记忆库（不只 append-non-dup）。** 核验流传时发现某条已被现存记忆覆盖，**正确做法不是就此打住（"已有了，不重复"）**——而是**深入读那条（及相关簇）的正文**（不是只看 MEMORY.md 一行钩子——钩子≠正文，本身就是 [[pass-null-clean-not-self-validating]]），再判它是否值得 重构 / 合并 / 增强 / 删改 / 修陈旧：① 本会话的改动可能让既有 `project` 记忆**过时** → 逐条修；② 近义两条机制不同则**互链成伞↔子case**而非合并（逐条比对 actionable advice 确认不同后并存 + 双向链）；③ 真冗余 / 真过时才合并 / 删。判定要**读正文逐条比对**，别凭索引钩子拍。

**Why:** 用户多次在会话尾追问"你 review / save 了吗""这些在计划里吗""这些要求本身也记住"。把"提炼 + 核验流传 + 维护既有库"做成边界处的默认动作，省去用户每次追问，也防止可复用知识随会话蒸发。

**How to apply:** phase 收尾 / 交接前，除更新本 phase 的 project 记忆外，主动扫一遍本会话产生的 feedback / lesson / 流程改进逐条落渠道，并对受本会话影响的既有记忆簇做一次 deep-read + re-judge，向用户简述"提炼 / 重构了哪些、各自存哪"。配套 [[memory-writing-rich-body-terse-index]]（沉淀质量标准）。
