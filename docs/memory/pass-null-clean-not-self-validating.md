---
name: pass-null-clean-not-self-validating
description: "通过/空/干净的检查结果不自证——下「失败/通过/无残留」结论前先确认检查真执行到了目标（工具真跑了没/oracle 真验了那个属性没/扫的是整个域没），否则绿灯是假象"
metadata: 
  node_type: memory
  type: feedback
  originSessionId: d4acf9ab-4d36-4545-ad57-27dc66038d5d
---

绿灯 / 空 / 干净是最容易被误当「完成」的信号——但它们可能只是「命令没真跑 / 验错了东西 / 没覆盖全域」的副产物。下「X 失败 / X 通过 / X 干净 / 无残留」结论前，反问一层「**这个检查真的执行到 X 了吗**」。

**三类假象（各换一层皮的同一元错误）：**

1. **空 ≠ 不存在（工具没真跑）。** 命令返回空 / 无匹配，先确认它真 exec 了——看**裸 stderr + exit code**，别只 `2>&1 | grep`。`2>&1 | grep` 会把 `command not found` / IO 错误吞进合并流，让你把「空输出」读成「目标不存在」。典型踩坑：用了不存在的工具路径，错误被 grep 吞掉，于是误判「功能没起」，顺着错误前提深挖十步。

2. **通过 ≠ 健全（oracle 验的是 proxy 不是真属性）。** 测试 / harness 跑过 ≠ 无 false-PASS 洞。确认 oracle 比对的是声称的**完整属性**，而非前缀 / 缓存 / proxy / 子集。这类洞由「逐 oracle 审它**实际比对什么 vs 声称证什么**」的对抗 review 抓，不由再跑一次抓——所以 harness 也算「改完必 review」（见 [[review-on-completion]]）。

3. **子域 0 ≠ 全域 0（sweep 范围不全）。** blanket find-replace / 改名 / 清理后，确认扫的是**全域**（`git grep` 全仓库）而非手挑子目录。子域内 grep 显示 0、看着「扫干净了」，会话尾的 whole-repo audit 才揪出散在别处的残留。这正是 [[fix-all-comparison-sites]] 那类 bug 漏修的根。

**Why:** 信号本身要独立确认可信，这条专盯「信号是检查没真做到位造出来的假象」。是 [[self-consistent-needs-independent-oracle]]（别信自家自证）的同族。

**How to apply:** 空/无匹配 → 确认命令真 exec（裸 stderr + exit code）；通过 → 确认 oracle 验的是完整属性非 proxy；干净/0 → 确认扫的是全域。**会话/阶段结尾固定做一次 whole-domain audit**（见 [[distill-lessons-at-boundaries]]）——它常揪出增量验证漏掉的 gap，值回票价。
