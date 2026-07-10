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

4. **聚合缺失 ≠ 系统坏（信号正确、因果推断错）。** 前三类是「检查没做到位」；这类是**检查做对了、却把一个正确的聚合信号塌缩到最坏因**。「全空 / 全 stale / 无人在线」常只说明「**没人在产生信号**」，不等于「通道 / 系统坏」。别在间接聚合信号上叠推断——**端到端主动探针（注入一个信号、看真实反应）才是定论**。典型踩坑（2026-07-10）：查「收不到 channel-ready」时见「整机 40 个会话 beat 全 stale、6.4 天无 fresh」，据此推「channel 传输不通」——错。真相是那些会话根本没在 beat（钩子层因 RUNTIME 未设全废、没注册）；手动 arm 一个 selfprobe 探针后 channel-ready 秒到，证明**通道端到端完全正常**。从间接信号（无 beat）一路叠推了三层错结论，最后靠活体注入探针才翻案。

**Why:** 信号本身要独立确认可信，这条专盯「信号是检查没真做到位造出来的假象」（1-3）**以及「信号真实但被塌缩到最坏因」（4）**。是 [[self-consistent-needs-independent-oracle]]（别信自家自证）、[[verify-blocker-on-real-runtime-not-code-reading]]（代码事实≠runtime 行为）的同族。

**How to apply:** 空/无匹配 → 确认命令真 exec（裸 stderr + exit code）；通过 → 确认 oracle 验的是完整属性非 proxy；干净/0 → 确认扫的是全域；**聚合全空/全 stale → 别塌缩到最坏因,先想「是不是没人在产生信号」,再端到端主动探针（注入信号看真反应）定论**。**会话/阶段结尾固定做一次 whole-domain audit**（见 [[distill-lessons-at-boundaries]]）——它常揪出增量验证漏掉的 gap，值回票价。
