# 唤醒方向 A:保留 asyncRewake、退役 channel

> **状态:未采纳。** 最终选定 channel 中心方向(已实现,见 [channel-centric-architecture-design.md](channel-centric-architecture-design.md) / [ARCHITECTURE.md](../ARCHITECTURE.md))。本文是当时保留 asyncRewake 方案的对照候选,仅作决策溯源;其下对「当前实现 §8/§9/§10」的引用为**决策时点**状态(idle-rewake 子系统现已删除)。
>
> 本文与 [wake-direction-keep-channel.md](wake-direction-keep-channel.md) 是一对**决策候选**文档,各自完整描述一个唤醒架构方向、对话中的质询与回应、取舍与待验证项。两者均建立在 [ARCHITECTURE.md](../ARCHITECTURE.md) §8(channel 推送)、§9(钩子投递)、§10(idle 唤醒)的当时实现之上。本文描述的是「以 asyncRewake 为唯一 idle 唤醒路径、彻底退役 channel」的方向。

## 1. 核心命题

**asyncRewake-only 不是新设计,而是~~项目已支持、已测试、在无补丁环境天天在跑的基线~~（现:整个 idle-rewake/asyncRewake 子系统已删除,唤醒收口到 channel 推送 + MCP-beat）。** channel 从来只是叠在这个基线之上的可选加速器:[ARCHITECTURE §8](../ARCHITECTURE.md) 明载,不带 `--dangerously-load-development-channels` 时「服务器仍连、推送静默丢弃」,此时唤醒/投递全靠钩子 + asyncRewake。退役 channel = 把这条已验证的退化路径**扶正为唯一模式**,而非引入未测状态。

结论先行:**功能不受损。** 失去的只有「内容晚一个钩子边界可见」这点延迟、和「一条需打补丁的脆弱冗余唤醒路径」;换来删掉整套去重协调机械、消除 best-effort 不安全边、并彻底甩掉对 CC 二进制打补丁的依赖。

## 2. 这个方向的完整架构

| 职责 | 提供方 | 说明 |
|---|---|---|
| 身份/别名 | SessionStart 钩子 `writeSelf`/`claimAlias` | 不变 |
| 心跳/存活 | PostToolUse(`active`)+ idle-rewake `onTick`(`waiting`) | 不变;纯空闲会话靠 idle-rewake 每拍 beat 保鲜 |
| idle 唤醒 | **idle-rewake(asyncRewake)** | 唯一唤醒路径;盯 `inbox/new`+`broadcast`(+复合模式 `locks/`) |
| 内容投递 + commit | PostToolUse / Stop 的 `collectUnread` | 唯一投递方;receipt-independent commit |
| wake:false 广播投递 | 同上 `collectUnread`(不看 wake) | 会话活动时投递,不主动唤醒 |
| lock/reply 等待 | idle-rewake 复合谓词 + `.waits` + `settleWaits` | 不变 |
| GC | SessionStart `gc`/`gcLocks`/`gcLockSubs` | 不变 |

唤醒与投递分离:idle-rewake 是 **peek-only**(只叫醒、绝不 commit),被唤醒回合的下一个钩子(PostToolUse/Stop)经 `collectUnread` 投递+commit。

## 3. channel 退役后逐能力核对

| channel 当前职责 | asyncRewake/钩子是否覆盖 | 说明 |
|---|---|---|
| 唤醒 idle 收私信 | ✅ 完全 | idle-rewake 盯 `inbox/new`,`hasUnread` 私信恒唤醒 → exit 2 |
| 唤醒 idle 收 `wake:true` 惊群广播 | ✅ 完全 | `broadcastShouldWake` 同一谓词 |
| `wake:false` 普通广播 | ✅ 完全(行为不变) | 本就不经 channel;钩子在会话活动时经 `collectUnread` 投递 |
| 投递消息内容 | ✅ 由钩子独占 | 唤醒后下个动作的钩子投递+commit |
| 跨机(Redis 后端)唤醒 | ✅ asyncRewake **反而更好** | channel 的 pump 靠 `fs.watch`(FS 中心),Redis 下退化为 30s tick;idle-rewake 的 WatchPort 有**正经 Redis keyspace 通知**适配器,即时 |

**没有任何一项是 channel 能、asyncRewake 不能的。**

## 4. 唯一真实的差异:content-at-wake 延迟 →「盲动窗口」

- **现在(channel)**:唤醒事件里就带消息正文(`<channel>` 注入)。
- **退役后**:唤醒先到的是 hooks.json 里写死的**静态铃声** rewakeMessage(「⟳ 有同伴消息到达…正式投递会在你下一个动作的钩子完成」),真正内容紧跟在被唤醒回合的 Stop/PostToolUse 钩子里到达。

这点延迟的**实际后果**是一个「盲动窗口」:从唤醒到第一个钩子边界之间,模型可以推理、产出文本、发起**它的第一个工具调用**——而这第一步**可以是任何事**,在未见消息内容时发生。窗口被严格夹在「第一个工具调用完成」或「回合结束」为止:

- 模型醒来直接结束 → Stop 即时投递 + block 续跑,窗口≈0;
- 模型醒来第一件事就是**长时工具调用**(如 5 分钟 build)→ PostToolUse 在该工具完成后才触发 → 消息推迟到那时才到,这是窗口最长情形。

三条保证使窗口内不丢、不无限拖:① `collectUnread` 对任何钩子无条件触发,内容搭下一个钩子的便车必到;② Stop 的 block-续跑兜住「无视并停下」路径,把模型带着内容重新拉起;③ 跑不远——最多到第一个工具边界。

**对协调用途的含义**:同伴 A 广播「我占 `src/auth`」把 B 唤醒,若 B 醒来第一个动作就是改 `src/auth`,在投递前 B 是盲动的。channel 的 content-at-wake 会让 B 动手前就看到 A 的话。退役 channel 后这层硬保证消失,退回**软约束**(rewakeMessage 引导「先查看再处理」,靠 agent 自律)。这是退役 channel 唯一真实的损失,是否可接受取决于「醒来第一步就盲动冲突」的概率。

## 5. 唯一真实的「放弃」:一条冗余唤醒路径

今天 channel 活着时 idle-rewake 是**让位**的([idle-rewake.mjs:24](../../plugins/intercom/scripts/idle-rewake.mjs#L24)),所以两者并非并跑互备,而是「channel 醒、asyncRewake 退」。退役 channel = 把唯一 waker 从 channel 换回 asyncRewake。失去的是「万一 asyncRewake 在某 CC 版本失灵时 channel 作后备」这层冗余——但这层冗余**自身更脆**(需打补丁、ToS 风险、版本一升即失效、同样依赖未文档化内部),而 asyncRewake 不需补丁、更可移植。只有在「实测 asyncRewake 在你的 CC 版本漏唤醒」时才构成实际损失,而那本就该单独定位。

## 6. 收益与删除清单

- **删掉**:`channel-server.mjs`/`.impl.mjs`、`chancursor.mjs`、`channelmark.mjs`、`DELIVERY_MODE` 配置 + on-stop/on-post 的去重分支 + idle-rewake 的 `channelLive` 让位、`.mcp.json` 的 channel server 注册、`tools/channels-patch` 整套补丁依赖。
- **结果**:一本游标、一个 committer(钩子)、**零去重、零 best-effort 不安全边**(那个「推没推到却抑制了显示」的隐患彻底消失)、每会话少一个常驻 MCP 进程、**不再需要打补丁**。

**保留警告**:`_exit-on-disconnect.mjs` 是 chat + channel **共享**的([intercom-server.impl.mjs:262](../../plugins/intercom/mcp/intercom-server.impl.mjs#L262) 也用它防 WSL 孤儿),**保留**,只摘 channel 那处调用。

**建议保留回退旋钮**:asyncRewake 退役后变成承重唯一路径,建议保留 `IDLE_WAKE_MODE=agent`(旧版 task-notification 自武装)作为显式回退,以防个别 CC 版本 asyncRewake 抽风——这条不需补丁,是比 channel 更合适的「真后备」。

## 7. 支撑性机制事实(对话中逐一核实)

退役 channel 的信心来自对 asyncRewake 路径的逐点核实,记录如下:

### 7.1 asyncRewake 的挂载/等待机制

idle-rewake **不订阅外部推送**,它是 CC 经 `asyncRewake:true` 钩子声明保活的一个**阻塞 watcher 进程**;它的「退出」才是发给 CC 的唤醒信号。两层:

- **CC 侧挂载**:hooks.json 的 Stop/SessionStart 钩子声明 `asyncRewake:true`,CC 把 idle-rewake.mjs 作为后台进程拉起并保活(脚本在 `await runWatcher(...)` 阻塞不返回)。最终 `process.exit(2)` 被 CC 解读为「唤醒会话」、呈现 rewakeMessage。
- **进程内阻塞底座**:`runWatcher → runCondition → WatchPort.waitForChange` 返回一个直到条件满足才 resolve 的 Promise。触发源后端相关:
  - **FS 后端**:`fs.watch()`(Linux 下 inotify)挂 `inbox/new`+`broadcast`(+复合模式 `locks/`)+ 轮询 tick(默认 60s,兜 inotify 漏边沿 + orphan-guard + ambient beat)+ 超时。
  - **Redis 后端**:keyspace 通知(独立 pub/sub 连接订阅 `__keyspace@0__:<key>`,best-effort)+ **轮询兜底(恒开,才是正确性保证)** + 超时。
- **谓词与交接**:arm 时先预检(`preexisting`),武装后再复查(闭合 TOCTOU);谓词 = `hasUnread || waitsWouldWake`;条件真 → Promise resolve → 算出 `unread||woke` → `exit 2`。轮询兜底是正确性底线,inotify/keyspace 通知只是把延迟从「一个 tick」压到即时的优化。

### 7.2 asyncRewake ≠ task-notification

两条**互斥**唤醒通道,由 `IDLE_WAKE_MODE` 二选一:

- `agent`(旧版):会话以 `Bash(run_in_background)` 跑 `watcher-run.mjs` → 退出 → harness 注入 **`task-notification`**。
- `hook`(默认):Stop/SessionStart 声明 `asyncRewake:true` → CC 后台跑 idle-rewake → `exit 2` → **asyncRewake 唤醒**,呈现 rewakeMessage。

idle-rewake 脚本本身**不 spawn 任何后台任务**,它就是 CC 替它在后台跑的那个 asyncRewake 进程,`exit 2` 是唯一唤醒出口,**不会**产生 task-notification。

### 7.3 rewakeMessage 的性质

- 它是 hooks.json 里写死的**静态串**(`lock-reply-hook-unification.md` 记「asyncRewake 的 rewakeMessage 是静态的」),**不含**同伴消息正文;真内容由唤醒后下一个生命周期钩子(PostToolUse 或 Stop)经 `collectUnread` 注入。
- idle-rewake 是 **peek-only 不变量**(只叫醒、绝不 commit)——因为「投递内容」必然伴随「推进读状态(commit)」,而 commit 是生命周期钩子的独占职责(single-committer)。
- **是否字面保留在上下文/transcript**:CC 未文档化内部、仓库无实证记录,不做断言。但从正确性角度无所谓——rewakeMessage 是 disposable 铃声,设计上对「留不留」鲁棒。要确证可 idle 触发一次唤醒后看 transcript。

### 7.4 多钩子不会产生多 waiter

SessionStart 武装一次 + Stop 每轮重武装,看似会堆出多个 idle-rewake 进程,但被单例 pidfile 严格挡住:[idle-rewake.mjs:25](../../plugins/intercom/scripts/idle-rewake.mjs#L25) `if (!claimWatchPid(sid)) process.exit(0)`。`claimWatchPid` 用 `O_EXCL` 原子认领 `.watch/<sid>.pid`,本机已有存活持有者 → 新进程立即 `exit 0` 认输。任何时刻恰好一个在阻塞。这是修过的真 bug([watch.mjs:40](../../plugins/intercom/lib/watch.mjs#L40) 注释:「闭合 check-then-act 竞态,曾致同会话重复 ambient watcher」)。agent 模式 `watcher-run.mjs` 共用同一把锁。机器作用域单例(pidfile 带 `machineId`)。

> 注:transient 等待(lock/reply 的 `.waits`)不走 ambient pidfile 单例,而是另算 `MAX_TRANSIENT_WATCHERS`(默认 4)——那是另一类配额,与 ambient 单例两套,别混。

### 7.5 「channel 从不 commit」的根由

这是**项目自我设限,但被 channel 机制固有属性逼出的唯一正确选择**。CC 的 `claude/channel` 机制本身不禁止 commit(channel server 持有存储句柄),但推送是 fire-and-forget、**无送达回执**——若 channel commit 而推送被丢,消息标记已读却从未显示 = 静默丢失。single-committer 原则:只有能保证送达的实体才有资格推进读状态;钩子能(直接写 hook 输出、CC 必渲染),channel 不能,故必须弃权。两套独立游标(`cursor.mjs` vs `chancursor.mjs`)是这个原则的结构化落地。

## 8. 用户质询与回应(对话实录摘要)

- **Q:channel 推送虽无 ack,但若推送后总会触发某 hook,能否借此产生 ack?**
  A:前提不成立。实测确认接收侧**无任何 hook 在 agent 消费 `<channel>` 时触发**。会触发的是「会话活动」(PostToolUse/Stop),归因不了某次 push,且丢弃路径压根不产生任何信号(不唤醒→无回合→无 hook),拿不到有界负判定。唯一有救的变体是「下个 hook 读 transcript 核验 `<channel>` 块是否落地、缺了补投」(verify-and-repair),但依赖 channel 事件进 transcript(未证)+ 解析未文档化格式,比「断言落地」或「纯唤醒」都重。

- **Q:asyncRewake 不能在唤醒瞬间传消息,必须等 PostToolUse,是这样吗?**
  A:基本对,两处校准:① 是「下一个**生命周期钩子**(PostToolUse **或** Stop)」而非专指 PostToolUse;② 这是 peek-only + single-committer 的有意设计,且 Stop 的 block-续跑保证内容仍在同一唤醒周期内必达。

- **Q:从 asyncRewake 到第一个钩子之间,模型可能执行其他任务吗?**
  A:会。窗口 = 唤醒到「第一个工具调用完成」或「回合结束」,期间模型在无内容下行动(可含无关任务)。最坏被自己的第一个长工具调用拖到其完成;但绝不丢、Stop block 保证同周期必达。这就是 §4 的盲动窗口。

## 9. 待验证 / 开放问题

1. **asyncRewake 在目标 CC 版本的可靠性**——它退役后是承重唯一路径(本就是默认基线、有 E2E 测试,但失去 channel 兜底)。建议保留 `IDLE_WAKE_MODE=agent` 作显式回退。
2. **盲动窗口的现实概率**——你的协调场景里「醒来第一步就盲动冲突」多频繁?低则 asyncRewake 足够,高则该考虑保留 channel(见方向 B)。

## 10. 取舍结论

- 若「盲动窗口」**不重要** → 本方向(纯 asyncRewake)收获大简化、消除不安全边、甩掉补丁依赖,**推荐**。
- 若「盲动窗口」**重要** → 退役 channel 会失去 content-at-wake 这层硬保证;此时不应退役 channel,转看 [方向 B](wake-direction-keep-channel.md)。

一句话:**asyncRewake-only 本就是项目支持、已测、在无补丁环境天天在跑的退化路径,扶正为唯一模式是收敛到更简、更安全、更可移植的形态,而非削功能——代价仅是 content-at-wake 的盲动窗口由硬保证退为软约束。**
