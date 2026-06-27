---
name: multi-session-neighbors-coordination-loop
description: 共享树多 agent 并行时用 neighbors 主动协调闭环：开工设状态、碰共享文件前预告区域确认不重叠、每步落绿即提交不挡别人、同文件共存用 filtered-patch、共享资源（输出目录/锁/外部资源）串行化、派生共享产物（多源 build 生成的 bundle/生成代码/镜像/编译物）在别人有未提交源时只提交自己的源、不 rebuild 后连产物一起提交（rebuild 会夹带别人未提交的源）；例外：你的改动绕不开某共享产物、而该产物又烘焙着别人未提交的源时 defer 不可行→取得同意后合并提交并注明归属；交接显式确认归属
metadata: 
  node_type: memory
  type: feedback
  originSessionId: d4acf9ab-4d36-4545-ad57-27dc66038d5d
---

同一 git 工作树有多个并行 Claude 会话（neighbors 插件：`list` / `status` / `send` / `lock`，from 填本会话别名）时，**主动协调闭环**避免撞车：

1. **开工先 `list`** 看在线同伴在改什么 + **`status` 设自己任务简述**（含将要碰的文件 / 区域），让别人能避让。任务转向 / 完成 / 下线时诚实改 status，别留过时的「进行中」。
2. **碰共享文件前 `send` 预告区域**：说清要改哪个文件的哪一段（行号区间 / 符号），并问对方未提交改动在哪——确认**区域不重叠**才动手。需对方确认时带 `expects_reply`（见 [[intercom-coordination-expects-reply]]）。
3. **每步落到「构建绿」就立即提交**（用 pathspec，见 [[git-fine-grained-staging]]），不让红 / 半成品工作树挡住别人。中途若不慎破构建，别人会即时提醒——快速补绿再提交。
4. **同一文件与别人 hunk 共存**（对方未提交改动 + 你的改动在同文件不同区）→ 用 **filtered-patch** 只把自己的 hunk 暂存提交、对方 hunk 原样留着；提交后**务必**校验只剩对方的 hunk（别只信 apply 退出码），再 `send` 告知对方「你的 hunk 原样留着、可以提交了」。命令级配方见 `avoiding-shared-worktree-conflicts` skill。
5. **同改同一结构** → 一方持有自己的改动不提交、等另一方落绿提交后再上，用消息排序；或各自 filtered-patch 只提交自己 hunk。
6. **共享资源是临界区，不只代码文件**：共享构建输出目录、`lock` 锁、外部独占资源（测试用的外部账户 / 端口 / 上游配额）——即使代码改动零重叠，这些仍会互踩。用前 `send` 问「现在有人在用吗」串行化，或用 `lock` 工具认领区段。协调维度 = **代码文件 hunk（git 可见）+ 共享资源 / 锁（git 看不见）两条线**，后者最易被忽略因为代码层一切正常。
7. **派生共享产物（由多个源 build 生成的 bundle / 生成代码 / 镜像 / 编译物）是跨多源的共享物**：当别人正改某个源、其改动还没提交时，你 rebuild 这个产物会把**别人未提交的源**一起打包进去；你再提交它，就等于把对方的未提交改动夹带进你的提交（违 [[git-fine-grained-staging]] 的「不 sweep 别人未提交改动」）。所以：**只提交你自己改的源（pathspec），派生产物先不要 rebuild、也不要提交**——留给「等所有相关源都提交了、由某一方统一 rebuild 再提交」那一步。代价要透明化：统一 rebuild 之前，「产物 vs 源」一致性校验会短暂红（你提交的源是新的、工作树里的产物还是旧的），属过渡态、统一 rebuild 后转绿——提交前先 `send` 跟对方讲清这个过渡红，别让人误以为坏了。（本仓库现已**无 bundle / 派生物**，见 `docs/ARCHITECTURE.md` §14——改 `lib/*` / `mcp/*` 直接提交即可；此条作为**通用原则**保留，适用于任何有派生共享产物的仓库。）
   - **7b 例外（defer 不可行 → 协调合并提交）**：当你的源改动**本身就合法地改变了某个共享派生产物**（如一个源被多个产物共同内联——改它必然重建多个产物），而那个产物里**同时**还烘焙着另一贡献者**未提交的源**（如别人滞留工作树的重构），则「defer 产物」不可行：一致性校验把「已提交源 ↔ 已提交产物」强耦合，你不连带提交产物就过不了、提交产物就必然夹带对方的源。此时**不能单方提交也不能单方丢弃对方工作**——`send`（带 `expects_reply`）找到对方、说清「你的 X 改动其实没落库、在共享树里、和我的改动经单一产物不可分割」，**取得明确同意后合并提交**，commit message 注明哪部分是对方的先前工作（同仓库作者都同名，git 不丢、但归属要写清）。先用 `git show HEAD:<file>` / `git diff --cached` 核实对方改动真未落库、是哪份工作，别凭 channel 自述（呼应 [[closeout-triage-by-ownership]]）。判据：产物能 defer 就 defer（点 7）；defer 不可行（你的改动绕不开那个产物）就升级为「协调 + 合并提交 + 注明归属」。
8. **交接 / 下线时显式确认归属**：被新会话问「这段归谁做」，明确回「X 是我提交的已在 HEAD、Y 整段归你、我不再碰某文件」，并把铺好的起点（已就绪的抽象 / 待消费的脚手架 / 计划文档 execution-ready 节）一并交代。更新 `status` 标注已下线 / 已交接。

**Why:** 比「闷头改 + 提交时才发现冲突」省大量返工；预告 + 快绿提交把共享树的阻塞窗口压到最小。

**How to apply:** 任何共享树多 agent 场景。与 [[git-fine-grained-staging]]（提交隔离的 git 机制）、[[git-commit-per-stage]]（提交节奏）、[[intercom-coordination-expects-reply]]（需确认就带 expects_reply）配套——本条是行为协调侧；命令级的进阶 git 配方（filtered-patch、partial stash、隔离阶梯）见 `avoiding-shared-worktree-conflicts` skill。
