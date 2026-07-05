# 唤醒方向 B:保留 channel、退役 asyncRewake(channel 中心混合架构)

> **状态:已被取代。** 本方向已被选定并推到干净尽头——完整目标设计见 [channel-centric-architecture-design.md](channel-centric-architecture-design.md)(那里把 send-resolve=commit、广播双水位、删除整个 idle-rewake/wait/去重子系统全部定稿)。本文保留作**决策过程记录**(五点裁决、结构性死结、patch 依赖账的推演来源),与当前实现 [ARCHITECTURE.md](../ARCHITECTURE.md) 冲突处以后者为准,演进史见 [CHANGELOG](../../CHANGELOG.md)。
> **注:本文 §2 Point 5 / §5 把「CC 工具调用执行超时多长」列为「上线前必须实测的命门」——该未知其后被「决策 4:失败即重试」消解**(`lock(wait)` 同步 handler 超时/被 CC 砍即返 ❌、模型自行重发,故超时不再是设计威胁;`send(expects_reply)` 则消解为纯线程化标记)。本文描述的是「以 channel 为 idle 唤醒与 content-at-wake 主路径、退役 asyncRewake、并把 idle-rewake 的等待职责迁走」的方向。它的根本动机是消除方向 A 里那个**盲动窗口**(模型被唤醒后、消息内容到达前可能先行动)——这是 channel 的 content-at-wake 唯一独有、asyncRewake 无法提供的价值。

本方向经历了一次重要演进:从「天真的 channel-only(删所有钩子)」——会灾难性崩塌——收敛到一个**连贯的 patched-only 混合架构**。下面先记录为什么纯 channel-only 不成立(否决理由),再展开精炼后的混合架构。

## 1. 为什么纯「channel-only、删所有 hooks」不成立(已否决)

**hooks 与 channel 根本不对称**:hooks 是整个系统的骨架(承载身份/存活/提交/GC/普通广播投递/锁应答等待/onboarding 七项),channel 只是叠在骨架上、只会「推送=唤醒」一件事的加速器。删 channel 损失小,删所有 hooks 是抽脊椎。

最辛辣的一点:**channel 离了 SessionStart 钩子,连自己是谁都不知道。** `.self`(sid→别名)只由 on-session-start 钩子写([on-session-start.mjs:33](../../plugins/intercom/scripts/on-session-start.mjs#L33) `writeSelf`),两个 MCP server 都不写。channel server 启动时要 `resolveAlias(sid)` 拿**自己的**别名,拿不到就 `if (!alias) return`——pump 空转、一条都不推。所以「删所有 hooks、只留 channel」自我拆台。

删所有 hooks 会崩塌的(致命级):

| 能力 | 唯一提供方 | 删 hooks 后果 |
|---|---|---|
| 身份/别名 | SessionStart `writeSelf`/`claimAlias` | 无人写 `.self` → `resolveAlias` 永远超时 → send 发不出、channel 认不出自己、寻址层死亡 |
| 心跳/存活 | hooks/watcher 的 `beat()`(MCP server **不 beat**) | 无 beat → 判 DEAD → 同伴 send 在线门拒写 P2P → 不可寻址(storage spec 早已点名) |
| wake:false 广播投递 | 仅 `collectUnread`(钩子) | channel 故意跳过 wake:false → 所有普通广播无人投递、静默消失 |
| commit/读状态 | 仅钩子(channel 铁律从不 commit) | 游标永不推进、`new`永不→`cur` → 消息永远未读堆积、GC 无法回收、存储无界增长 |
| lock(wait)/expects_reply 等待 | idle-rewake 复合谓词 + settleWaits | channel 做不了「无消息可推」的等待 → 整个 §11 同步协调层失效 |
| GC | SessionStart `gc`/`gcLocks`/`gcLockSubs` | 死会话残留、陈旧锁、孤儿别名认领永远累积 |
| onboarding/身份注入 | SessionStart | agent 不知自己是同伴、无别名、无协调纪律 |

**正是这次否决,催生了下面保留部分钩子的混合架构。**

## 2. 精炼后的混合架构(用户五点 + 裁决)

用户逐条回应上述否决,收敛出一个连贯方案。逐点记录主张与裁决:

### Point 1 — 保留 SessionStart 钩子 ✅

直接解决身份/别名、GC、onboarding 注入、游标基线。「channel 认不出自己」「GC 全死」两个灾难消失。无异议。

### Point 2 — MCP server 当心跳源(更可靠)✅ 且是「必需」

主张:心跳改由 stdio MCP server 周期 beat,而非钩子。

裁决:好改进,且**对本方向承重**——要删 idle-rewake,而 idle-rewake 的 `onTick` 正是纯空闲会话的 beat 源([watch.mjs:106](../../plugins/intercom/lib/watch.mjs#L106));删了它又没别的 beat,空闲会话判 DEAD → 拒写 → 不可寻址。MCP-beat 必须补这个缺口。落地要点:

- **由 chat server beat,不是 channel**——chat 恒在(无需补丁),channel 是 patch-only;承重的 liveness 源要落在恒在的进程上。
- MCP 进程 = stdio client-owned,寿命≈会话寿命([_exit-on-disconnect](../../plugins/intercom/mcp/_exit-on-disconnect.mjs) 保证断开即退),「MCP 活」是比 pid 更准的存活信号。它**取代** storage spec 当年的「三态 + pid 兜底」权宜。天花板一致(进程活≠循环在推进),但比 pid 细。**采纳。**

### Point 3 — 保留一个投递钩子处理 wake:false 广播 ✅ 且顺手解决 Point 4

保留的投递钩子(PostToolUse/Stop 里的 `collectUnread`)**本身就 commit**,而且是 **receipt-independent 的 commit**——这恰好是 Point 4 的答案。

### Point 4 — channel 投递即 commit?还是读 `<channel>` 块的钩子?——真正的岔路

先说当前精妙处:**今天 commit 完全不依赖 channel 落地**。钩子按自己的 `collectUnread` 无条件 commit([on-post-tool-use.mjs:34](../../plugins/intercom/scripts/on-post-tool-use.mjs#L34):「有未读就必须 commit,含 channel 已推送的」),channel 只抑制重复显示。commit 正确性与「推没推到」解耦——这正是无回执下的安全姿势。

两个子方案各有问题:

- **(4a) channel 投递即 commit** —— 重新引入静默丢失。channel 推送无回执;若 commit-on-push 而推送被丢(无补丁/抖动),消息标记已读却从未显示 → 丢。**失败模式恶化**:当前去重断言失败 = 重复显示(良性);channel-commit 断言失败 = 丢消息(恶性)。把「插件启用即断言落地」从去重延伸到 commit,赌注质变,正确性绑死补丁。
- **(4b) 读上下文 `<channel>` 块的钩子** —— 两轮前的 transcript 校验思路。钩子有 `transcript_path`,理论上能读 transcript、grep `source="channel"` 当真·回执,据此安全 commit、不赌补丁。但悬在:① channel 事件**到底进不进 transcript**(未证、可测);② 解析未文档化格式。比 4a 稳(验证 vs 假设),但更复杂。

**关键裁决**:既然 Point 3 已保留投递钩子,**根本不需要 4a 或 4b**——让那个钩子 commit 一切(当前解耦模型),commit 就 receipt-independent、任何 CC 都安全。代价只是保留去重防双显。真岔路:

| | 谁 commit | 去重 | 安全性 |
|---|---|---|---|
| **(X) 钩子 commit 一切** | 投递钩子 | 需要(防 channel 双显) | receipt-independent,**stock CC 也安全** |
| **(Y) 分区投递** | channel commit 私信+wake:true;钩子只 commit wake:false | 不需要(无重叠) | channel 那半 **patch-only,掉补丁即静默丢** |

(Y) 更简(删整个去重面),靠「按消息类型分区、零重叠」;但把私信/惊群广播正确性绑死补丁(掉补丁 → 那半被 commit-as-read 却没显示 → 丢,且钩子按分区不会补)。**(X) 用「保留去重」换「全 CC 安全」;(Y) 用「绑死补丁」换「删去重」。** 推荐 (X)——丢消息是恶性失败,不该为省一个去重模块去赌。

### Point 5 — 同步 MCP 等待替代异步 idle-rewake 等待

**先纠正事实**:当前 send/lock **并不**同步等待——[send-core.mjs:41-44](../../plugins/intercom/lib/send-core.mjs#L41) 是「写 `.waits` 异步记录 + 立即返回」,lock 同理([intercom-server.impl.mjs:26](../../plugins/intercom/mcp/intercom-server.impl.mjs#L26) `armLockWait`)。所以「同步等待」是真正的替代方案,不是现状。

主张:`send`/`lock` 是 MCP 工具调用,handler 可同步阻塞到 reply/lock-free/超时再返回;「异步本来也不是真正的等待」。

裁决:**可行,但有两道真墙。** 技术上 handler 是 async 函数,可直接 `await getWatchPort().waitForChange(...)`(idle-rewake 用的同一阻塞原语)等到再返回,复用现成 WatchPort。对「短、有界、且 agent 本就想阻塞」的等待(典型 `lock(wait)`:拿不到锁没法往下走),同步更贴语义、更省心——省掉 `.waits`/`settleWaits`/复合谓词/「lock-maybe-free 要重抢」那套异步舞蹈。两道墙:

1. **占住整个回合**。`lock` 默认 `LOCK_WAIT_TIMEOUT=120s`、reply `REQUEST_DEFAULT_TIMEOUT=300s`——同步阻塞 = 工具调用挂 2~5 分钟,期间 agent 干不了别的、用户也插不进话。
2. **CC 几乎肯定有工具调用执行超时**(确切值未知,但 bootstrap 的 ~30s MCP 连接硬上限是警告)。若 CC 在比如 60s 砍掉工具调用,300s 同步等待跑不完就被杀。**上线前必须实测。**

关于「异步本来也不是真正的等待」——对一半。异步是「结束回合、稍后被唤醒」,对 agent 推理负担更重,但价值不是「假等待」,而是**非阻塞 + 扛得住长/无限等待 + 全局保持响应**(同伴要几分钟才回时,同步会把 agent 和用户都扣作人质)。所以:

- **`lock(wait)`**:waits 通常短、agent 本就想阻塞 → **同步是更好的拟合**(前提:超时压到 CC 容忍的工具调用时长内)。
- **`send(expects_reply)`**:同伴/人类延迟可达分钟级 → 同步阻塞满超时是糟糕 UX、最易撞墙 2。要么压短超时让 agent 自己重发(那其实是手工异步),要么保留异步。

## 3. 结构性死结(即便迁移也做不到的四条)

Point 2、Point 5 证明「身份/存活/部分等待」可迁出 idle-rewake/钩子。但有四件事 channel **结构上做不到**,是本方向不可逾越的边界:

1. **投递 = 唤醒,不可分。** channel 唯一投递原语是 push,push 必然唤醒。钩子能投递而不唤醒(在已活跃回合里注入)。`wake:false` 普通广播要义就是「送达但不惊群」——channel 要么丢掉、要么推成惊群。**故 wake:false 广播必须留给钩子**(Point 3 已认)。
2. **无回执 → 不能安全 commit**(§Point 4)。channel-commit 只在补丁保证落地下安全。
3. **无法在「什么都没发生」时触发。** `expects_reply` 超时、`lock` 等待超时,需在截止时无任何消息到达时唤醒;channel 没东西可推 → 永不 fire。这类「无消息等待」在 channel 上不可表达 → 必须靠同步 MCP(Point 5)或保留异步。
4. **永远需要补丁。** asyncRewake/hooks 在原版 CC 就能跑;channel 必须 `--dangerously-load-development-channels`。本方向 = ambient 唤醒变 patch-only,**stock CC 上空闲会话不再被唤醒**(删了 asyncRewake,保留的投递钩子只在活动时触发、不唤醒 idle)。这是可移植性回退,须明确认账。

## 4. 净架构与 patch 依赖账

本方向净效果 =「**承认 patched-only,SessionStart + 一个投递钩子 + chat-server-beat 作脊椎;channel 负责唤醒 + content-at-wake(消除盲动窗口);短等待走同步 MCP**」。

| 职责 | 提供方 | patch 依赖 |
|---|---|---|
| 身份/别名/GC/onboarding | SessionStart 钩子 | 否 |
| 心跳/存活 | chat MCP server beat | 否 |
| idle 唤醒(私信 + wake:true 广播)+ content-at-wake | **channel** | **是**(stock CC 上无 ambient 唤醒) |
| wake:false 广播投递 + commit | 保留的投递钩子 `collectUnread`(方案 X) | 否 |
| lock/reply 短等待 | 同步 MCP handler(`waitForChange`) | 否 |

比方向 A / 现状简化的是**等待机械**(可删 idle-rewake + `.waits`/`settleWaits`/复合谓词)。代价:

- **ambient 唤醒变 patch-only**(删 asyncRewake);
- 若选 (Y) 分区,**commit 也变 patch-only**(恶性失败);选 (X) 则安全但留去重。

**核心收益**:channel 的 content-at-wake 把方向 A 那个「盲动窗口」从软约束变回**硬保证**——被唤醒的 agent 动第一步之前就已看到消息正文。这是本方向存在的全部理由。

## 5. 两个必须实测的经验未知

本方向的可行边界由两个尚未确证的事实决定,上线前必须钉死:

1. **CC 工具调用执行超时多长**——Point 5 命门:决定同步等待能挂多久、`lock(wait)` 能否纯同步。实验:一个 MCP 工具故意 `await` 不同时长,测 CC 在几秒砍调用。
2.(仅当走 4b)**channel 事件进不进 transcript**——决定 transcript 回执是否可行,顺带回答「rewakeMessage/channel 块是否持久」的旧疑问。实验:触发一次 channel 推送 → dump transcript → grep `source="channel"`。

## 6. 用户质询与回应(对话实录摘要)

- **Q:只保留 channel、删 asyncRewake 和所有 hooks,有什么问题?**
  A:灾难——channel 连自己别名都靠 SessionStart 写,更别提身份/存活/commit/GC/普通广播投递/无消息等待七项骨架职责全崩;且永远依赖补丁。详见 §1。

- **Q:保留 SessionStart;心跳用 stdio MCP server 更可靠;静默广播保留 hook;channel 投递即 commit 或保留读 `<channel>` 的钩子;send/lock 可同步等待,异步本就不是真等待?**
  A:逐条见 §2。要点:Point 1/2/3 采纳(2 是承重必需);Point 4 选 (X) 钩子 commit 一切(别让 channel 碰 commit,丢消息是恶性失败);Point 5 仅对 `lock(wait)` 改同步(超时压短、先实测 CC 上限),`expects_reply` 长尾保留异步或改「短同步 + 自行重发」。

## 7. 取舍结论

本方向是连贯且可实施的,但其价值与代价都集中在一点:

- **买到**:content-at-wake 硬保证,消除盲动窗口(方向 A 唯一损失的那项)。
- **付出**:ambient 唤醒(及可选的 commit)绑死补丁、可移植性回退;并把命运压在两个待实测的 CC 内部行为上(工具调用超时、transcript 持久)。

**何时选本方向**:你的协调场景里「醒来第一步就盲动冲突」概率高、且环境恒打补丁、且接受「正确性/可用性依赖补丁」。否则,[方向 A](wake-direction-keep-asyncrewake.md) 的纯 asyncRewake 更简、更安全、更可移植,而那个盲动窗口退为靠 rewakeMessage 引导的软约束通常已够。

一句话:**本方向用「绑死补丁 + 两个待验证的 CC 内部行为」换「content-at-wake 硬保证」;只有当盲动窗口的现实风险高到值得这笔交易、且你接受 patched-only 部署时,才选它。**
