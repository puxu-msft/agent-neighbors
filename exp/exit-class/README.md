# exit-class：watcher 退出标签决定性实验

## 待答问题（crux）
会话真实拆除时，一个存活的 harness-已跟踪 watcher 任务，**叶子优雅 exit 0（A 方案所为）能否让 harness 记成 `completed` 而非 `killed`**？
若不能，则 A 方案（SessionEnd 把 watcher 优雅 SIGTERM→exit 0）根本无法消除用户看到的 killed 卡片，应如实降级为 cosmetic。

## 已学到（决定本设计的两件事）
1. **harness 标签只在两种时刻浮现：任务自完成、或真实会话拆除。** `TaskStop`（agent 主动停止）实测**不回标签、且把任务移出注册表**（`TaskOutput` 找不到），故**没有不靠用户退出的捷径**——必须真机退出一次。
2. **收敛证据已强烈指向"标签跟的是『谁结束了任务』，非退出码"**：
   - 自退出 0（T1 探针、bokj3p8us）→ **completed**。
   - harness 结束存活任务（bik1xhjuu 真实拆除 / TaskStop）→ **killed / 无标签**。
   本实验只为钉死最后一丝缝：bik1xhjuu 的取证分不清叶子"优雅 exit 0 了仍被记 killed"还是"没来得及 exit 0 就被杀"。补上**叶子退出日志**即可判别。

> 历史：初版四变体矩阵（V0–V3）经独立对抗审计判为"回答了一个更窄/失真的问题"（绕了 volta、只受 harness 一条信号、run.log 误当标签兜底）。已弃，收敛为下面这一个真实形态主体 + 一次拆除。审计副产的本地发现：**向 volta shim 发 SIGTERM 不会转发给其 node 子进程**（`exec node` 经 shim 时叶子 handler 不触发，退 143）——故本主体经 `node`(shim) 武装以保真实形态，但 on-session-end 是按 pid 直接 SIGTERM 真 node、绕开 shim。

## 被测主体（`subject.mjs`）
与真 watcher **同构**：经 volta `node` 以 `Bash(run_in_background)` 武装（→ harness 跟踪）、写**真实会话 pidfile**（→ on-session-end 在 SessionEnd 按 pid SIGTERM 它）、SIGTERM/INT/HUP 处理器优雅 exit 0。唯一增量：处理器**先把 `caught=<sig> exit=0 @ts` 落盘、再 exit(0)**。于是一次拆除同时承受真 watcher 的两条信号（on-session-end 定向 SIGTERM + harness 停止任务），且留下叶子退出实情。

## 两路独立测量（修正了"run.log 当标签兜底"的测量学错误）
- **harness 标签**：恢复后 subject 任务的 `<task-notification>` 的 `status`（`completed`/`killed`/`failed`）。**这是唯一的标签来源，漏投则该轮作废、不可用日志替代。**
- **叶子退出实情**：`run.log` 里有无 `caught=SIGTERM exit=0` 行。这测的是**进程退出方式**（另一个量），不是标签。

## 三种结局，皆决定性
| run.log | 标签 | 裁决 |
|---|---|---|
| 有 `caught=… exit=0` | **killed** | **A 结构性 cosmetic**：harness 按"谁停"分类，无视叶子退出码 |
| 有 `caught=… exit=0` | **completed** | **A 真能生效**（竞态可赢）→ 保留 A，回查 bik1xhjuu 为何不同 |
| 无 caught 行 | killed | harness 直接 SIGKILL / 信号没送达叶子 → 叶子根本没机会退 0 → A 不可能 |

## 执行协议
1. （已确保本会话无其它存活 watcher 占用 pidfile。）agent 用 `Bash(run_in_background)` 武装：
   `node "<root>/exp/exit-class/subject.mjs" <sid> "<root>/exp/exit-class/run.log"`
2. 确认 `run.log` 出现 `start pid=…` 行（主体已存活、已认领 pidfile）。
3. 用户**以"看到 killed 卡片那次相同的方式"退出并恢复会话**（恢复同一 sid）。
4. 恢复后 agent 读：subject 任务的通知 `status` + `run.log`，对照上表裁决。
5. 若想测退出方式是否影响标签（graceful 关窗 vs 强杀），可换方式重复 1–4 各一次。

## 结果（2026-06-15，决定性）
一次真实退出+恢复，外加一个并排对照：

| 跑次 | 场景 | 进程侧（run.log） | harness 标签 |
|---|---|---|---|
| `b8h92fidq` | **真实退出+恢复** | `caught=SIGTERM exit=0`（pidfile 被处理器 rmSync，证明处理器完整跑完 exit 0） | **killed** |
| `biugadihj` | 会话存活期手动 `on-session-end` | `caught=SIGTERM exit=0`（同上） | **completed** |

- 落矩阵**第一行**：叶子优雅 exit 0 + 标签 killed → **A 结构性 cosmetic，已证实**。
- 两跑进程侧**一字不差**，标签却相反 → **唯一变量 = 会话存活 vs 正在拆除**。harness 按"谁结束任务"分类：任务自完成（含存活期被钩子 SIGTERM 后自退）→ completed；harness 在拆除时停止它 → killed。
- 这解释了先前"A 验证生效（bokj3p8us→completed）"——那是**会话存活期手动跑 on-session-end** 的假阳性，非真实退出。
- **裁决**：A 不可救。已移除 `scripts/on-session-end.mjs` 钩子。**idle 唤醒在主动退出时留 killed 卡片 = 该能力固有成本**（唤醒需常驻已跟踪任务，harness 对拆除时存活的此类任务一律记 killed）。

## 清理
实验后：`run.log` 可删；若 subject 残留 `pkill -f exp/exit-class/subject` ；并确认真实会话 pidfile 不残留陈旧 pid（新 watcher 的 `claimWatchPid` 会夺取，orphan-guard 也会自清，但手动确认更稳）。
