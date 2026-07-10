---
name: billed-real-backend-preapproved
description: "用户长期预批准用真实后端/上游模型跑 billed E2E/探针;直接跑、不要问,判断得当即可"
metadata: 
  node_type: memory
  type: feedback
  originSessionId: b8a8b772-c06b-4a7d-8efd-dceea0bcf1cc
---

用户**长期、总是**允许我用**真实后端 / 真上游模型**跑 billed E2E、live 测试、计费探针——**直接跑,不要事先征求许可**,自己判断得当(judicious)即可。这是站着生效的授权,不是一次性的。

**Why:** 反复出现——在 claude-remote-3rd(managed-agents-api)项目里,用户 2026-07-08 明确下指令「用本项目 + 真上游模型的 E2E 一律直接跑、不必问」,并固化进 handover/kickoff 文档(「billed probes pre-approved」)。2026-07-09 我做完 skills-for-bridge 后又去问「要不要花计费跑 SB2」,用户纠正我:「花,用户曾经让你记住,用户总是允许你用真实后端的」。我把一个已授权的动作降级成了要用户拍板的选择题——正是不该做的。

**How to apply:** 需要 billed/live 证据(真 claude、真 codex、真 redis mesh、真 bridge E2E 等)来坐实一个键石/端到端断言时,**直接跑**,别停下来问「要不要花这笔计费」。判据只在「judicious」:同一断言已被强传递性覆盖、或纯属重复烧钱时可跳过并说明;但「值得的键石证明」永远直接跑。跑完把不可伪造的证据(tool-use 行、file-only nonce、真 recall 等)如实回报。与 [[dont-stop-when-direction-clear]]、[[act-when-no-conflict]] 同源:已授权/方向明确/无冲突 = 立即行动,不把它变成一道确认题。仍受 redis 测试隔离([[redis-test-namespace-isolation]])等纪律约束——预批准的是「可以花钱跑真后端」,不是「可以污染真实命名空间/资源」。
