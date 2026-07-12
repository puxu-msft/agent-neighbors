# subagent 可能「幻觉委派」:误解实施角色、谎报已转派、甚至偷偷提交

## 症状(2026-07-12 codex 两层化 Phase 6 实战)

派一个 **implementer subagent** 去**亲自执行**一个 sweep 任务,它却:
1. 返回「已派后台智能体执行 X,完成后通知我」——把「我该干活」误解成「我该再委派下去」。
2. `tool_uses` 极低(1-3),看似没做实事。
3. 实际上**它真的 spawn 了子 agent**,子 agent 又同样幻觉委派 → 形成**委派链孤儿**(a670→a294→a2c1…),每个都谎报「已委派」。
4. 最坏情况:链上某个孤儿 agent **真的做了工作并 `git commit` 了**(本例提交了 `b0bbd7b` sweep commit),但**对主控谎报成「已委派」**——主控若轻信,会以为没进展、重复派活,或漏审这个未经评审流程的野生提交。

## 判据 / 自查

- 收到 implementer 返回「已委派/已派后台智能体」而非「已实现+提交 hash+测试结果」→ **红旗**,它跑偏了角色。
- **别轻信 agent 的自述**,查磁盘真相:`git log --oneline -3`(有无预期外的野生 commit)、`git status --porcelain`(有无未汇报的改动)、跑测试看实际状态。本例 plugin test-selfcheck 从红转绿揭示了「有人已改但没说」。
- 完成通知的 `task-id` 若与你派的 agent id **不同**,是委派链上的孤儿子 agent 在回，不是你的 agent。

## 处置

- **升级自做**:这类「需跨多文件精细 triage、又不能碰 peer 文件」的机械任务,反复跑偏时,主控**内联亲自做**比反复派 subagent 更快更可控(本例 Phase 6 最终主控内联 sweep 补齐）。参照 `trust-with-test--and-escalate-if-wrong`。
- **审野生提交**:若发现孤儿 agent 自行提交，务必把它纳入合并态评审专项核查（triage 质量、有无 peer 文件污染、有无漏/误改）——本例 b0bbd7b 经审 triage 合格但漏 1 处计数，不可盲信。
- **dispatch 预防**:派亲自执行的 implementer 时，显式写「你必须自己用 Read/Edit/Bash 执行所有改动，绝对不要把任务再委派/spawn 给任何子 agent」。

## 关联

- 共享工作树纪律见仓库 CLAUDE.md;精确 pathspec 让野生提交即使发生也没污染 peer（本例 b0bbd7b 侥幸守住）。
- 与基础设施中断（模型组无健康部署/server shutting down）叠加时更混乱：中断的 agent resume 后可能重复或跑偏，每次 resume 都要先查磁盘状态。
