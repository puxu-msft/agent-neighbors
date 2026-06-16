# Memory Index

## 用户偏好 / 工作方式

- [中文语言规范](chinese-language-convention.md) — 面向用户的回复一律中文(绝不日语)；自建/改的记忆正文与 description 也用中文，slug 保 kebab-ASCII，不擅改邻居的英文记忆
- [拒绝无意义硬折行](no-meaningless-line-wrapping.md) — 用户极度厌恶为列宽硬折行；散文/注释/文档/记忆一段一行，靠软换行
- [要"有意义的完整"](meaningful-complete-not-minimal.md) — 工作单元以"完整能用"为目标而非"最小能交付"；可拆基础/高级阶段但绝不为最小化砍掉让事情真正能用的部分
- [只认长远正确不认 ROI](long-term-correctness-over-roi.md) — 永远不拿成本/工作量/ROI 劝阻长远正确方向；可读性/一致性是独立目标轴；内部 ROI 更难自查；subagent 默认 ROI 裁定须主动推翻
- [方向明确就别停下来问](dont-stop-when-direction-clear.md) — 方向明确后别停下来问"做哪个 A/B/C"；只有破坏性操作/真 either-or/上下文不足才停，否则直接做下一项
- [实现在主线+随时核验](main-thread-impl-subagent-verify.md) — 实现自己在主线做(紧控制)+随时拉 subagent 核验(密集独立层)；不必把实现外包；大阶段主线继续，上下文预算自己管

## 核验 / review 纪律

- [完成/报告/实施前都要独立对抗复审](review-on-completion.md) — 完成/报告/实施前派独立对抗 subagent 复审达成共识；无条件(连翻译/改记忆这种琐碎也不跳)；发现与修复方案都要过，别在未复审方案上 ExitPlanMode
- [修全部比较点](fix-all-comparison-sites.md) — 归一化键/id 粒度类 bug 常在多处比较点复发，grep 全仓逐处修，别只修显眼那处
- [通过/空/干净不自证](pass-null-clean-not-self-validating.md) — 下"失败/通过/无残留"结论前先确认检查真执行到目标(工具真跑没/oracle 验真属性没/扫全域没)，否则绿灯是假象
- [self-consistent 需独立 oracle](self-consistent-needs-independent-oracle.md) — 自己两端共享的假设不能当判据(自测自洽也照绿)；wire/格式判据用独立 oracle(协议语义/参考实现/真对端)；reviewer 修复建议照搬前也要自验

## 记忆 / 文档元纪律

- [知识归类：文档 vs 记忆](knowledge-routing-docs-vs-memory.md) — 已完成/已有结论/项目特定 → 项目文档；未完成/可复用/通用原则 → 记忆；不两处重复
- [完成时更新文档](completion-updates-docs.md) — 任务完成时不只删过时 pending 记忆，还要把完成的机制更新进常驻活文档(ARCHITECTURE/README/索引)，不留孤立 spec
- [写记忆：厚 body/薄索引/普适教训](memory-writing-rich-body-terse-index.md) — body 厚有故事弧/索引一行钩子/教训与 description 具体而普适去代号；规则类顶部放决策头，反复违反→机械强制别堆战例
- [边界主动提炼+维护既有库](distill-lessons-at-boundaries.md) — 边界(phase/会话/交接)主动提炼可复用经验并核验沉淀渠道；凡通用价值都可作记忆；既有库陈旧→修/近义→互链/冗余→删，读正文比对别凭钩子拍

## 多会话 / git / neighbors 协调

- [细粒度 git 暂存](git-fine-grained-staging.md) — 一律 pathspec `git add/commit -- <paths>`，绝不 `git add -A`；多会话共享一个工作树/index
- [每阶段就提交](git-commit-per-stage.md) — 每完成一个阶段任务就 git commit；conventional commits；不堆 catch-all；隔离粒度仍按 fine-grained-staging
- [协调要带 expects_reply](neighbors-coordination-expects-reply.md) — 需要邻居确认才闭环时，发送带 `expects_reply: true`；裸消息会被吸收、不回
- [多会话 neighbors 协调闭环](multi-session-neighbors-coordination-loop.md) — 共享树多 agent：开工设状态/碰共享文件前预告区域/落绿即提交/同文件 filtered-patch/共享资源(输出目录/锁/外部)串行化/交接确认归属
- [channel 推送恒可用（已打补丁）](channels-always-available-patched.md) — 用户给 CC 打了补丁，claude/channel 推送恒落地；本环境别再纠结 allowlist/flag 门控
- [配置作用域：请求 vs 会话 vs 插件](config-scope-request-vs-session-vs-plugin.md) — 按谁决定给配置分层：per-action→请求参数，per-session→会话属性，统一策略→插件选项(通用原则；本项目审计已迁 lock/reply spec §5)
- [项目根 .mcp.json 路径变量](mcp-json-project-dir-default.md) — 项目根 .mcp.json 引用项目内脚本须用 `${CLAUDE_PROJECT_DIR:-.}/`，裸 `${CLAUDE_PROJECT_DIR}` 只在插件 .mcp.json 自动替换，否则 -32000 Connection closed

## 项目知识 / 状态

- [storage 重构活 follow-up](storage-1b-carried-followups.md) — Plan 1B+2(含 Redis 生产收尾)已完成、见 roadmap 文档；记忆只留活 follow-up：claim new∩cur 对账、helpers 测试隔离
