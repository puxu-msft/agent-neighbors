# Lock/Reply 等待 → asyncRewake 钩子统一(设计 spec)

> 状态:**设计就绪,实现暂缓**(等 scarlet-heron 的 storage 抽象重构合回后,在新结构上实施)。归属:golden-puma。
> 经独立架构 subagent 设计 + cobalt-raven 多轮对抗审计强化。本文是 post-merge 实施的可核验依据。

## 1. 问题(根因,非文案)

默认 `hook` 模式下,transient reply/lock 等待**根本不自动武装**:
- `idle-rewake.mjs` 只武装 **ambient 未读**(`runWatcher` 谓词 = `hasUnread`),**没有任何 reply-to / lock-free 路径**。
- 那两条 transient 等待只活在 `watcher-run.mjs`,而 `watcher-run` 在 hook 模式下**从不被自动调用**(其指令只在 agent 模式 SessionStart 注入)。
- 于是 `send(expects_reply=true)` / `lock(wait=true)` 在 hook 模式返回的"等待"指令引用 `watcher-run` Bash 命令,是**悬空引用**;且文案处拿不到 sid/插件根,硬拼路径只吐占位符。

结论:**#3 不是文案问题,是功能缺失**——hook 模式没有 reply/lock 的自动唤醒路径。改串治标不治本。

## 2. 设计:`.waits` 记录 + 复合谓词

**(a) wait 记录** `.waits/<sid>/<id>.json`(新 `common/lib/waits.mjs` + `scripts/lib` 镜像;路径加 `waitsDir/waitsSessionDir/waitFile` 含穿越守卫):
- lock:`{ id:'lock-<lockId(res)>', kind:'lock-free', resource, deadline, from }`
- reply:`{ id:'reply-<reqId>', kind:'reply', reqId, responder, sinceId, deadline }`
- **id 确定性**(同资源/同 reqId → 覆盖,幂等重武装);**deadline = 绝对 epoch ms**,由 handler(有 env)算好写入,hook **不重算**(hook 可能拿不到 timeout 配置)。

**(b) handler 分支**(MCP server `neighbors-server.mjs::lockAcquireText` / `send-core.mjs::sendMessage`;两进程均有 `CLAUDE_CODE_SESSION_ID` env → sid,已实测确认):
- `idleWakeMode()==='hook'`(默认):写 wait 记录 + 返回「结束本回合即可,满足时自动唤醒;醒后再 re-check/re-acquire」——**不引用任何 Bash/watcher-run**。sid 不可得 → 回退 agent 文案(不写错址 wait)。cap 超 `maxTransientWatchers()` → 回退 agent 文案。
- `agent` 模式:**byte-unchanged**(现 watcher-run 指令,已 live 验证,绝不回归;snapshot 测试钉死)。

**(c) 复合 asyncRewake 谓词**(扩 `idle-rewake.mjs`):
- 谓词 = `hasUnread(sid,alias) || anyWaitMet(sid,alias)`;lock 满足=`lockFree(res)`,reply 满足=`hasReply(alias,reqId) || (responder ? hasFromAfter(alias,responder,sinceId) : false)`(**复用 cobalt-raven e21131a 已归一到 shortRef 的 hasReply**)。
- `watchDirs += locksDir()`(为 lock-free)。
- `onTick`:有 wait 待定 → `beat(sid,'waiting')`(租约续);prune 过期;responder-DEAD → 静默解析移除。
- 退出码:`exit 2` iff(有未读 OR 任一 wait 当前满足 OR 任一 lock-wait 刚过期写了提示标记);否则 `exit 0`。退出前移除已满足/过期 wait。**先写 resolved 标记再删 wait**(崩溃则重触发=安全双发,绝不丢)。

**(d) 唤醒原因呈现**(asyncRewake 的 rewakeMessage 是静态的):
- reply 满足 → 回复是真未读消息,由 PostToolUse **正常注入**(无需额外)。
- lock-free 满足/过期 → hook 写 `.waits/<sid>/.resolved/<id>.json`(resource+outcome=maybe-free|timeout);`on-post-tool-use.mjs` 排空(读后删)并注入 re-acquire 指引(**复用 watcher-run 的 live 文案**),仅注入一次。
- `rewakeMessage` 改为通用复合提示(可能有消息/锁/应答进展,查看随后注入)。

**(e) channel 让位 × lock-wait 优先级**:`standDown = deliveryMode()!=='hooks' && channelLive(sid)`,但 **`standDown && !hasLockWait` 才 exit 0**——有 lock-wait 待定时即使 channel 活也保持武装(channel 永不投递 lock-free,无消息可推)。

**(f) A4 准确性修复**:删掉 `deliver.mjs` 给收件方的「发起方会超时自决」**不恒真**承诺(默认模式发起方根本武装不了 watcher),收敛为已核实事实(如「⏳发起方在等你回应」)。

## 3. 验收项(post-merge 可核验)

- [ ] **#1** reply_to 粒度:`hasReply` 按 shortRef 命中(cobalt-raven `e21131a` 已做,本设计复用,不重做)。
- [ ] **#3 功能**:hook 模式下 `lock(wait=true)`/`send(expects_reply)` 写 `.waits` 记录;`idle-rewake` 复合谓词在 lock-free/reply-arrived 时 `exit 2` 唤醒;**无 watcher-run 悬空引用**;删 `neighbors-server:27` 的「(SessionStart/提醒里给过)」**假断言**。
- [ ] **#4**:`send` 回执用 shortRef;`send-core:38` / `neighbors-server:27` 反馈串改为 `.waits` 语义(无 Bash)。
- [ ] **A4**:删 `deliver.mjs:73` 收件方「发起方会超时自决」假承诺,收敛为已核实事实。
- [ ] **无回归**:agent 模式文案 byte-unchanged(snapshot 钉死);ambient 未读唤醒不变。
- [ ] **无丢失**:wait 满足恰唤醒一次并移除;过期不永久唤醒(`anyWaitMet` 只认 `now<deadline`);多重 wait OR 复合;心跳续租;先写 resolved 标记再删 wait。
- [ ] **sid 守卫**:sid 不可得 → 回退 agent 文案(不写错址 wait)。
- [ ] **by-design 残留**:回复方**完全不线程化** reply_to 的 broadcast 回复仍不匹配(无 responder 兜底)——超出 shortRef 归一范围;若要兜需启发式(broadcast 带 responder 集合 / 基线后任意新消息),记为**可选**。

## 4. 风险(架构师已排序)

1. sid 在 MCP/send-core 进程可得(已实测 `CLAUDE_CODE_SESSION_ID` 在 chat server env)→ 否则硬回退 agent。
2. lock-free 唤醒无消息 → 靠 `.resolved` 标记 + PostToolUse 注入(写标记→再删 wait 的顺序保证不丢)。
3. 双唤醒/唤醒循环 → 满足即移除 + 过期只提示一次。
4. wait 记录 GC → 每次 hook 运行 prune + SessionStart 兜底。
5. agent 路径回归 → snapshot 测试。
6. `scripts/lib` 镜像漂移 → 新 `waits.mjs` 双份字节一致,freshness 测试覆盖。
