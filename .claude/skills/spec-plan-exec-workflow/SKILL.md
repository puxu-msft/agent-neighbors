---
name: spec-plan-exec-workflow
description: 当你在本仓库开始一个非平凡工作单元、将要 ExitPlanMode、或将要向用户/同伴报告「完成」之前使用。多会话共享同一 git 工作树,自评有盲点、跨件文档会漂移、半成品红树会挡住同伴。
---

# spec-plan-exec-workflow —— 本仓库的工作单元纪律

## 为什么固化这条(即便与 superpowers 重复)

superpowers 有 `verification-before-completion` / `requesting-code-review` 等同类纪律,但它们**不可靠触发**——本仓库 memory 里 `review-on-completion` 被反复违反就是铁证(一次会话两度被用户强制、修完自 certify 不闭环)。**正因为通用 skill 不 fire,项目内固化一份强制 fire、且带本仓库特有失败模式(多会话共享树 / 跨件 doc 漂移 / 按归属收尾)的纪律才有意义——这是加强,不是冗余。**

**违反字面=违反精神。** 「我读了反馈、我认为处理了」不是共识;「各件分别审过」不是合并态审过。

## 四阶段(每个边界都有独立对抗复审)

### 1. spec —— 先写清楚做什么/为什么
- 一句话目标 + 验收标准。方向明确就别停下来问「做 A 还是 B」,只有破坏性操作 / 真 either-or / 上下文不足才停。

### 2. plan —— 复审计划本身,再 ExitPlanMode
- 派独立对抗 subagent 审**计划/修复方案**(措辞:「试着反驳/挑错/击破它」),附 file:line。
- **别在未复审的方案上 ExitPlanMode。** 不只验「发现」,修复*方案*本身也要过共识。

### 3. exec —— 落绿即提交,细粒度暂存
- **多会话共享同一工作树:一律 `git add -- <paths>` / `git commit -- <paths>` 精确 pathspec,绝不 `git add -A`/`-am`。** 提交前 `git diff --cached --name-status` 验暂存集只含自己的文件。
- **绝不对共享 main 树跑 `git clean -d`/`git restore`/`git reset --hard`**——对别人未提交 WIP 没有 pathspec 安全,会永久摧毁同伴在途改动;确需清理只藏自己点名的文件 `git stash push -u -- <你的文件>`(绝不裸 `git stash -u`,会卷走同伴未提交 WIP)或在自己的 worktree 做。配方见 git-commit-discipline 插件的 avoiding-shared-worktree-conflicts skill。
- 每完成一个逻辑阶段、构建绿了就 commit(conventional commits),不堆 catch-all、不让红树长期挡别人。

### 4. verify —— 复审是双边闭环 + 全仓收尾
- 派独立对抗 subagent 验**结果**(发现 + 修复方案两者)。
- **复审是闭环:修复后必须回到同一个复审者再确认其同意已解决**(subagent 经 agentId/SendMessage 续起、上下文还在),逐条判 AGREED / NOT-RESOLVED / NEW-ISSUE,迭代到共识。**绝不单方面自 certify「我修好了」。** 复审者可续起,闭环成本很低,没有不闭环的借口。
- **多件全部落地后,再派一道「全面收尾」subagent 审合并态全局**——专扫跨件遗漏:docs/roadmap/记忆是否都对账(含 tracked repo 与 auto-memory 两份)、集成接缝、孤立 spec、死代码、commit 声称与代码是否相符。各件分别审 ≠ 合并态审。
- 收尾按归属 triage:**不信 channel 的 git 状态断言**,用真 git(`git show <c>` 看 author、`list` 活动锁区块看谁锁着)核实每项 dirty/红的归属;同伴把任务派给你 ≠ 归你,不归你就 redirect、绝不 clobber 别人 ENGAGED 的在途树。
- 「通过/空/干净」不自证:下结论前确认检查真执行到目标(命令真 exec 看裸 stderr+exit、oracle 验的是完整属性、扫的是全域)。详见 [[intercom-sweep]]。

### 收尾别忘活文档
- 改了机制/架构/用法/接口/配置 → 收尾时回写受影响的常驻活文档(ARCHITECTURE/README/索引)。自检:「这个完成的机制,未来的人从哪个常驻文档能看到?」若答案只有 git log 或孤立 spec,先补活文档再收尾。

## Red Flags —— 看到这些,停
- 「这改动太简单/太琐碎,不值得审」(翻译、文案、改记忆也不跳过——看着简单恰是漏检高发区)
- 「我读了复审者反馈、我认为我处理了」(没回到复审者确认 = 没闭环)
- 「各件我都分别审过了,可以报完成」(缺最后那道合并态全面收尾)
- 「先 `git add -A` 把活提了再说」(会 sweep 进同伴未提交改动)
- 「channel 里说这块归我 / 已干净」(用真 git author + 活动锁核,别信过时断言)

## 关联
- 全仓兜底 grep 的具体操作见 [[intercom-sweep]];wire/测试判据见 [[intercom-test-discipline]]。
- 与 intercom 协调(list/status/send/lock)配合见 intercom-coordination skill。
