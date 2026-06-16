---
name: multi-session-neighbors-coordination-loop
description: 共享树多 agent 并行时用 neighbors 主动协调闭环：开工设状态、碰共享文件前预告区域确认不重叠、每步落绿即提交不挡别人、同文件共存用 filtered-patch、共享资源(输出目录/锁/外部资源)串行化、交接显式确认归属
metadata: 
  node_type: memory
  type: feedback
  originSessionId: d4acf9ab-4d36-4545-ad57-27dc66038d5d
---

同一 git 工作树有多个并行 Claude 会话（neighbors 插件：`list` / `status` / `send` / `lock`，from 填本会话别名）时，**主动协调闭环**避免撞车：

1. **开工先 `list`** 看在线邻居在改什么 + **`status` 设自己任务简述**（含将要碰的文件 / 区域），让别人能避让。任务转向 / 完成 / 下线时诚实改 status，别留过时的"进行中"。
2. **碰共享文件前 `send` 预告区域**：说清要改哪个文件的哪一段（行号区间 / 符号），并问对方未提交改动在哪——确认**区域不重叠**才动手。需对方确认时带 `expects_reply`（见 [[neighbors-coordination-expects-reply]]）。
3. **每步落到「构建绿」就立即提交**（用 pathspec，见 [[git-fine-grained-staging]]），不让红 / 半成品工作树挡住别人。中途若不慎破构建，别人会即时提醒——快速补绿再提交。
4. **同一文件与别人 hunk 共存**（对方未提交改动 + 你的改动在同文件不同区）→ filtered-patch：`git diff HEAD file > /tmp/x.diff`，删掉对方的 hunk（按 `@@` 行区间），`git apply --cached` 自己的 → 裸 `git commit`（读 index）。提交后 `git diff HEAD file` 应只剩对方的 hunk = 没碰到对方工作，再 `send` 告知对方"你的 hunk 原样留着，可以提交了"。
5. **同改同一结构** → 一方持有自己的改动不提交、等另一方落绿提交后再上，用消息排序；或各自 filtered-patch 只提交自己 hunk。
6. **共享资源是临界区，不只代码文件**：共享构建输出目录、`lock` 锁、外部独占资源（测试用的外部账户 / 端口 / 上游配额）——即使代码改动零重叠，这些仍会互踩。用前 `send` 问"现在有人在用吗"串行化，或用 `lock` 工具认领区段。协调维度 = **代码文件 hunk（git 可见）+ 共享资源 / 锁（git 看不见）两条线**，后者最易被忽略因为代码层一切正常。
7. **交接 / 下线时显式确认归属**：被新会话问"这段归谁做"，明确回"X 是我提交的已在 HEAD、Y 整段归你、我不再碰某文件"，并把铺好的起点（已就绪的抽象 / 待消费的脚手架 / 计划文档 execution-ready 节）一并交代。更新 `status` 标注已下线 / 已交接。

**Why:** 比"闷头改 + 提交时才发现冲突"省大量返工；预告 + 快绿提交把共享树的阻塞窗口压到最小。

**How to apply:** 任何共享树多 agent 场景。与 [[git-fine-grained-staging]]（提交隔离的 git 机制）、[[git-commit-per-stage]]（提交节奏）、[[neighbors-coordination-expects-reply]]（需确认就带 expects_reply）配套——本条是行为协调侧。
