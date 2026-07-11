---
name: optimality-reflection-catches-overengineering
description: "除了「这方案对不对」的对抗复审，还要专门派一个 subagent 从「这是不是最优方案/有没有过度工程/该借力而非自造」的高度反思——它在本次连揪出 3 处过度设计（relay MCP server、crypto-token 注册表被砍），对抗复审只查正确性抓不到"
metadata: 
  node_type: memory
  type: feedback
  originSessionId: 32b58936-3d13-4b32-90c6-2dac10606c5b
---

2026-07-11 设计 codex→Claude 主动发声时，常规对抗复审（查可行性/一致性/BLOCKER）一路放行，但**专门的「是否最优」反思 subagent** + **battle-tested-vs-hand-rolled 库审计**连续砍掉 3 处过度工程，大幅简化了方案。

**Why:** 对抗复审问的是「这方案**做对了吗**」（正确性/完整性/一致性），它不会问「这方案**该不该存在**/有没有更简的原生原语」。本次三次过度设计都不是「错」、都能通过对抗复审：
1. **crypto-token 注册表**做 relay 身份路由——被用户一句「没有威胁模型的价值」戳破：loopback+同进程+同 uid，没有需防伪造的不可信方，token 是空税。改透传现成 handleId/持久句柄键。
2. **整块 relay MCP server**（给 codex 挂自定义 MCP 工具让它主动发声）——被「是否最优」反思砍掉：codex **原生**已有 `item/agentMessage`（每句逐条 mid-turn）+ `request_user_input`（问答）两个原语几乎填满问题空间，relay 唯一独占的「有向 fire-and-forget」用 prompt sentinel 软约定即可。造反向 MCP 通道是被「push nudge 雏形」历史框架带偏的 path-dependence。
3. **库审计**确认 Redis/嵌入式 KV 对本范围是**反简化**（per-session 零依赖是刻意拓扑；durable registry 用 Redis 会造指针与 rollout 文件不同域的一致性接缝）。

**How to apply:**
- 设计定稿前，除对抗复审（正确性），**另派一个 subagent 专职反思最优性**：判据写明「大胆挑战前提、提替代方案即使推翻当前设计、抓过度工程、问有没有更简的原生原语/成熟库」。它与对抗复审角色不同、并发派。
- 反思提出的简化**不要凭它一句自信就翻**——先派事实核验 subagent 用真代码/真机坐实承重前提（本次核验 codex agentMessage 是否真逐条 mid-turn + request_user_input 是否被 Plan-mode 门控 + 零牺牲解锁路径），再据实改设计。
- 反思砍掉的东西**推迟存档（record-not-adopted）不删**，注明「被 X 取代、因 Y」+ 未来重估触发条件（如「仅当真机证明 sentinel 软约定不可靠且该 niche 高频刚需时，relay 才是有据补强」）。
- 触发时机：方案「能用但不优雅」/「为一格造整套机器」/「手搓了个库能做的事」/「被现有架构雏形带着走没回头问该不该」——都该上最优性反思。
- 关联 skill `spec-plan-exec-workflow`（完成前无条件对抗复审查对错）、用户级规则 `distill-lessons-at-boundaries`、用户规则 battle-tested-over-hand-rolled / against-yagni（反思砍的是过度工程，不是砍真实迭代路线——二者要分清）。
