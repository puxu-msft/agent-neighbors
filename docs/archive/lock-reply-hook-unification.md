# Lock/Reply 等待 → asyncRewake 钩子统一(设计 spec)

> ⚠️ **已归档·时点快照(仅供溯源)。** 本文定了「把 lock-free / reply 的 transient 等待统一收口到 `asyncRewake` 钩子 + `.waits` 记录 + 复合谓词」。
> **现状:已实现、其后被 channel-centric 架构整体取代**——本文描述的 `asyncRewake`/idle-rewake、`.waits`/`settleWaits`/复合谓词、reply-wait、lock 异步武装**现已全部删除**。当前模型:唤醒收口到 **`channel` 推送 + MCP-beat**;`lock(wait)` 改为**同步阻塞 MCP handler**(超时/被 CC 砍即返 ❌ 重试,不再写 `.waits`);`send(expects_reply)` **消解为纯线程化标记**(无等待机械,放弃超时主动告知)。当前实现以 [`ARCHITECTURE.md`](../ARCHITECTURE.md) §10 为准,演进史见 [CHANGELOG](../../CHANGELOG.md)。
> 本文含的已被取代命名/机制:`asyncRewake`/`idle-rewake.mjs`/`watcher-run.mjs`、`.waits`/`waits.mjs`/`settleWaits`、`IDLE_WAKE_MODE`(hook/agent 双模式)、`REQUEST_DEFAULT_TIMEOUT`、`common/lib/`+`scripts/lib/` 镜像(现 `plugins/intercom/lib/`、无镜像)。

> 状态(时点):**已实现并验证**(storage 抽象合回后在新 async 结构上实施;commit 16070d7→8b0e9bf,全量 352/352 绿)。归属:golden-puma。**——但此「已实现」仅指本特性当时落地;整套 asyncRewake/wait 机制其后被 channel-centric 删除,见上方 banner。**
> 经独立架构 subagent 设计 + cobalt-raven 多轮对抗审计 + **实现后独立对抗复审**(发现并修复 reply-超时 hang-forever)强化。本文与**当时**实现一致,可核验。

## 1. 问题(根因,非文案)

~~默认 `hook` 模式下,transient reply/lock 等待**根本不自动武装**:~~（现:`hook`/`agent` 双模式、idle-rewake、`watcher-run` 整套均已删除——见顶部 banner;以下为当时问题陈述)
- `idle-rewake.mjs` 只武装 **ambient 未读**(`runWatcher` 谓词 = `hasUnread`),**没有任何 reply-to / lock-free 路径**。
- 那两条 transient 等待只活在 `watcher-run.mjs`,而 `watcher-run` 在 hook 模式下**从不被自动调用**(其指令只在 agent 模式 SessionStart 注入)。
- 于是 `send(expects_reply=true)` / `lock(wait=true)` 在 hook 模式返回的"等待"指令引用 `watcher-run` Bash 命令,是**悬空引用**;且文案处拿不到 sid/插件根,硬拼路径只吐占位符。

结论:**#3 不是文案问题,是功能缺失**——hook 模式没有 reply/lock 的自动唤醒路径。改串治标不治本。

## 2. 设计:`.waits` 记录 + 复合谓词

**(a) wait 记录** `.waits/<sid>/<id>.json`(新 `common/lib/waits.mjs` + `scripts/lib` 镜像;路径加 `waitsDir/waitsSessionDir/waitFile` 含穿越守卫):
- lock:`{ id:'lock-<lockId(res)>', kind:'lock-free', resource, deadline, from }`
- reply:`{ id:'reply-<reqId>', kind:'reply', reqId, responder, sinceId, deadline }`
- **id 确定性**(同资源/同 reqId → 覆盖,幂等重武装);**deadline = 绝对 epoch ms**,由 handler(有 env)算好写入,hook **不重算**(hook 可能拿不到 timeout 配置)。

**(b) handler 分支**(MCP server `intercom-server.mjs::lockAcquireText` / `send-core.mjs::sendMessage`;两进程均有 `CLAUDE_CODE_SESSION_ID` env → sid,已实测确认):
- `idleWakeMode()==='hook'`(默认):写 wait 记录 + 返回「结束本回合即可,满足时自动唤醒;醒后再 re-check/re-acquire」——**不引用任何 Bash/watcher-run**。sid 不可得 → 回退 agent 文案(不写错址 wait)。cap 超 `maxTransientWatchers()` → 回退 agent 文案。
- `agent` 模式:**byte-unchanged**(现 watcher-run 指令,已 live 验证,绝不回归;snapshot 测试钉死)。

**(c) 复合 asyncRewake 谓词**(扩 `idle-rewake.mjs`,经 `runWatcher` 的 `waitDeps` 参数接入;agent 路径不传 → byte-identical):
- 唤醒谓词 `waitsWouldWake` = `hasUnread(sid,alias) || (任一未过期 wait 满足) || (任一 wait 过期)`;lock 满足=`lockFree(res)`,reply 满足=`hasReply(alias,reqId) || (responder ? hasFromAfter(alias,responder,sinceId) : false)`(**复用 cobalt-raven e21131a 已归一到 shortRef 的 hasReply**)。
- `watchDirs += locksDir()`(为 lock-free)。
- `onTick`:`beat(sid,'waiting')`(租约续) + orphan-guard;wait GC 由退出收尾 + SessionStart prune 兜底。
- 退出码:`exit 2` iff(有未读 OR 任一 wait 满足 OR **任一 wait 过期**);否则 `exit 0`。退出前 `settleWaits` 收尾:对满足/过期的 wait 写 resolved 标记(lock-free 满足/过期、reply 过期)→ 删 wait → 定 woke。**先写 resolved 标记再删 wait**(崩溃则重触发=安全双发,绝不丢)。

**(d) 唤醒原因呈现**(asyncRewake 的 rewakeMessage 是静态的):
- reply 满足 → 回复是真未读消息,由 PostToolUse **正常注入**(无需额外标记)。
- lock-free 满足/过期、**reply 过期** → `settleWaits` 写 `.waits/<sid>/.resolved/<id>.json`;`on-post-tool-use.mjs` 排空(读后删)按 `resource` 有无区分注入:lock-free → re-acquire 指引(**复用 watcher-run live 文案**)、reply 超时 → 「⏳应答超时,自行决定重问/继续/放弃」。仅注入一次。
- **reply 超时也唤醒**(实现后对抗复审修正):此前设计让 reply 过期静默,但 agent 模式 `watcher-run` 超时同样 task-notification 唤醒+提示——hook 静默会与 agent 不一致且留下 `expects_reply` 发起方 hang-forever(正是本功能要消灭的缺陷)。故 reply 过期对称 lock-free 唤醒。

**(e) channel 让位 × lock-wait 优先级**:`standDown = deliveryMode()!=='hooks' && channelLive(sid)`,但 **`standDown && !hasLockWait` 才 exit 0**——有 lock-wait 待定时即使 channel 活也保持武装(channel 永不投递 lock-free,无消息可推)。

**(f) A4 准确性修复**:删掉 `deliver.mjs::formatMessages` 给收件方的「发起方会超时自决」**不恒真**承诺,收敛为已核实事实「⏳期待回应(无相关信息可不回)」(只陈述 `expects_reply` 意图 + 可不回 norm,不替发起方承诺其行为状态)。

## 3. 验收项(已全部满足并经独立复审确认)

- [x] **#1** reply_to 粒度:`hasReply` 按 shortRef 命中(cobalt-raven `e21131a` 复用);`request-reply.test` 钉死短-vs-全 ULID。
- [x] **#3 功能**:hook 模式 `lock(wait=true)`/`send(expects_reply)` 写 `.waits`(`d8c0348`);`idle-rewake` 复合谓词在 lock-free/reply-arrived/超时 `exit 2`(`3d7636d`/`8b0e9bf`);**无 watcher-run 悬空引用**;「(SessionStart/提醒里给过)」假断言**作用域收窄到 agent 回退分支**(那里 SessionStart 确已注入 → 为真),hook 文案不含。
- [x] **#4**:`send` 回执用 shortRef(`fcde826`);反馈串 hook 模式无 Bash(`d8c0348`)。
- [x] **A4**:删收件方「发起方会超时自决」假承诺,收敛为「⏳期待回应(无相关信息可不回)」(`9f33be9`)。
- [x] **无回归**:agent watcher-run 指令后缀 byte-identical;`runWatcher` waitDeps=null 退化为原 ambient(watchDirs/predicate 一致);`watcher-run.mjs` 零 waits 依赖;agent 文案由 agent-模式测试覆盖。
- [x] **无丢失**:wait 满足/过期恰唤醒一次并移除;过期不永久(settle 删);多 wait OR;心跳续租;先写 resolved 再删 wait。
- [x] **sid 守卫**:sid 不可得 → 回退 agent 文案(不写错址 wait);handler 级测试覆盖(`lock-tools.test`)。
- [x] **reply 超时唤醒**(实现后对抗复审新增):reply 过期对称 lock-free 唤醒 + 写 resolved(timeout),消灭 hang-forever、对齐 agent(`8b0e9bf`)。
- [x] **idle-rewake E2E**(复审补):子进程武装真 `.waits` → 验复合谓词真接线(非 mock) + settle 端到端 + `hasLockWait` override。
- [ ] **by-design 残留**(仍可选,未做):回复方完全不线程化的 broadcast 回复无 responder 兜底;`hasFromAfter` 对 responder 任意新 DM 都满足(过宽,与 agent watcher-run 同款容错,spec 认可)。

> 实现后经独立对抗 subagent 复审(源码级,非仅 commit message):CRITICAL(reply-超时 hang-forever)/ HIGH(idle-rewake E2E 盲区)/ MEDIUM(sid 守卫测试)全部解决,测试为行为级非 mock 级,tool-description 与 LOW 判断确认 sound。**结论:可宣告完成。全量 352/352 绿。**

## 4. 风险(架构师已排序)

1. sid 在 MCP/send-core 进程可得(已实测 `CLAUDE_CODE_SESSION_ID` 在 chat server env)→ 否则硬回退 agent。
2. lock-free 唤醒无消息 → 靠 `.resolved` 标记 + PostToolUse 注入(写标记→再删 wait 的顺序保证不丢)。
3. 双唤醒/唤醒循环 → 满足即移除 + 过期只提示一次。
4. wait 记录 GC → 每次 hook 运行 prune + SessionStart 兜底。
5. agent 路径回归 → snapshot 测试。
6. `scripts/lib` 镜像漂移 → 新 `waits.mjs` 双份字节一致,freshness 测试覆盖。

## 5. 后续增量

从 scarlet-heron 的配置作用域审查交接(通用三层分层原则见记忆 `config-scope-request-vs-session-vs-plugin`,此处为 intercom 项目落地项):

- **REQUEST_DEFAULT_TIMEOUT → 请求级 `reply_timeout`**（未实现）:「等应答多久」是每次 expects_reply 的属性(发起方知急/缓)。现 `armReplyWait` 用全局 `requestDefaultTimeout()` 算 deadline(已留接口);增量 = `send`/`reply` 加 `reply_timeout` 参数覆盖、全局值兜底。
- **IDLE_WATCH → 会话级**（未实现）:「本会话是否接受被唤醒」是接收方 do-not-disturb,与发送方 `wake`(请求级 `m.wake`)正交;可 SessionStart 播种为 `.self` 属性。
- **channel pump 不遵守 `m.wake` → 广播惊群**（本会话发现并 **✅ 已修复**,2026-06-16):此前 `channel-server.mjs::pump` 推广播不检查 `m.wake`,channel 模式下所有广播(含 advisory)唤醒所有 idle 会话——防惊群在 channel 路径失效(已亲历:被一条 advisory 广播从 idle 唤醒)。私信经 channel **能**正确唤醒 idle(让位对私信安全,已验证),问题仅在广播绕过 `m.wake`。**修复**(经 Plan subagent 对抗设计 + scarlet-heron/crimson-fox 两 owner 确认 + 对抗复审):抽 `broadcastShouldWake(m)=!!(m && m._order!=null && m.wake)` 共享谓词(`hasUnread` + pump 复用、单点防漂移);pump 仅推 `wake:true` 广播,**maxB 水位与 wake 解耦**(命门:无条件越过 wake:false 广播,否则游标卡死);`channelPushed` 对 `wake:false` 广播恒返 false,化解单值游标"稀疏跳过"丢消息。见 [ARCHITECTURE.md §6.1](../ARCHITECTURE.md)。
