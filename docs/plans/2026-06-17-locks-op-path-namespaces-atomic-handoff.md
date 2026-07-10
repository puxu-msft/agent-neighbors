# 增强 neighbors 锁:op/path 双命名空间 + 订阅通知 + 原子交接(对抗复审已加固)

## Context(为什么做)

锁能力**保留在 neighbors 主插件内**(放弃此前"拆 neighbors-lock"方向),在现有 advisory 锁([common/lib/locks.mjs](common/lib/locks.mjs) + `lock`/`lock_list` 工具)上加两项功能:

1. **锁目标分 `op`/`path` 两独立命名空间**:`op` 扁平按精确名冲突;`path` 按前缀级联冲突(沿用 `conflict()`);**跨域永不冲突**;输入二选一。
2. **订阅 + 释放通知**:会话可订阅锁;持有者释放选 `notify:'all'`(全体唤醒重抢)/`notify:'one'`(**原子交接所有权**,被交接者唤醒时已持锁)。

> 本计划已经两轮独立对抗复审加固,所有 CRITICAL/HIGH 修法已并入正文,见末尾"复审加固记录"。

## 关键设计决策(含复审加固)

### A. op/path 命名空间 + 向后兼容(加固 F2/B1)
- **`action` 改名**:现 `op`(acquire/release)选择器**改名 `action`**(acquire/release/subscribe/unsubscribe);新增目标参 `op`(扁平名,**禁 `/` 与 `:`**)/`path`(路径),恰填其一。
- **lockId 非对称(消除迁移双授/孤儿)**:`path` 锁 `lockId = sha256(canonical).slice(0,16)`(**与旧版字节相同** → 既有 path 锁 id 不变、零孤儿);`op` 锁 `lockId = sha256('op:'+name).slice(0,16)`。因 path canonical 不含 `:`、op 名禁 `:`,两空间 id 永不撞。
- **`conflict` ns 感知 + undefined 默认 path**([lockoverlap.mjs](common/lib/lockoverlap.mjs)):`const nsA = a.ns ?? 'path'`、`nsB = b.ns ?? 'path'`;`nsA!==nsB → false`;`'op' → 精确相等`;`'path' → 前缀重叠`。**旧锁无 ns 字段 → 默认 path → 与新 path 锁正常冲突**(消除双授窗口)。
- **ns 全程透传(加固 C1)**:锁记录加 `ns` 字段;**所有读 ns 的站点统一 `?? 'path'` 默认**(`isLockRec`/`overlapsCanon`/`lockFree`/`lockHolder`/`reclaimable`/`lockList` + Redis Lua 镜像的 `isLockRec`/`conflict`),漏一处即再生分歧(用户原则:修全部比较点)。

### B. wait/lockFree 链全程带 ns(加固 C1 — 命脉,原计划整片缺失)
- **wait 记录加 `ns` 字段**:[waits.mjs](common/lib/waits.mjs) 的 lock-free wait 记录从 `{kind,resource,...}` → `{kind,ns,resource,...}`。`waitMet` 的 lock-free 分支调 `deps.lockFree(wait.ns ?? 'path', wait.resource)`。
- **签名全改带 ns**:`lockFree(ns,resource,now?)`、`lockHolder(ns,resource,now?)`;[watcher-run.mjs](plugins/neighbors/scripts/watcher-run.mjs) `--lock-free` 收 `{ns,resource}`;[idle-rewake.mjs](plugins/neighbors/scripts/idle-rewake.mjs) `waitDeps` 透传;`armLockWait` 的 wait-id 改 `lock-${lockId(ns,canonical)}`。
- **旧 wait 迁移**:在途旧 wait 无 ns → 读时默认 `'path'`;旧 wait-id(旧 lockId)在升级后靠 `deadline` 过期清理(`pruneWaits`),最坏一个 `lockWaitTimeout` 周期 hang(可接受,风险表标注 B2)。

### C. 唤醒谓词:新增 `holder===me`(加固 F1 — show-stopper)
- **原计划错误**:notify=one 交接给 idle 订阅者,锁未变空(被交接者持有)→ `lockFree` 恒 false → 靠 `.resolved` marker 唤醒不可能(marker 只在 PostToolUse drain,idle 不触发)→ 抱锁睡死到超时 + 反语义文案。
- **修法**:新增 watcher 谓词 `lockHeldByMe(ns,resource,alias)` = **读精确锁记录 `read(lockId(ns,canonical)).holder_alias===alias`(不走 overlap)**。订阅者 lock-wait 的命中条件扩展为 `lockFree(ns,res) ∨ lockHeldByMe(ns,res,me)`。watcher 已监听 `locksDir`(handoff 改写锁记录触发 fs.watch 边沿),predicate 须容忍中间态(读不到锁≠放弃,继续等)。**marker 仅作呈现,绝不作唤醒判据**。

### D. 释放通知 + 原子交接
新编排 `lockReleaseNotify(target, holder, {notify:'all'|'one', to?})`:
- **DEAD 过滤(加固 H3,补到 all+one)**:通知前 `listSubscribers` 滤 `aliveState!==DEAD`。
- **notify='all'**:`lockRelease`(删锁)→ 给每个**活**订阅者写 `.resolved`(`outcome:'freed'`)→ 其 watcher 经 `lockFree` 醒重抢。
- **notify='one'**:选目标(`to` 优先,缺省 FIFO 最早订阅者;若选中者 DEAD → 跳下一 FIFO,无活订阅者 → 退化 all)→ `handoff` → 成功则写目标 `.resolved`(`outcome:'handed'`)+ `unsubscribe` 目标 + 余者留订阅;**handoff 失败(FS 窄缝被抢)→ 退化 notify=all,不写"已持有"marker**(加固 M2)。
- **`handoff(id, lease, newHolder, newLease, newTs)` 端口方法**:
  - **Redis**:`HANDOFF_LUA` 单段原子(校验 lease → HSET/SET holder+lease+acquired_ts;连带 `ZREM locksub` 目标)。
  - **FS(加固 F3 — 改实现)**:**不用 captureUnlink+O_EXCL**(会丢锁)。改为在 `withKeyLock('acquire:'+id)` 内:`read` 验 `lease===myLease` → 写 tmp(holder=B、newLease、acquired_ts=newTs)→ `renameSync(tmp, lockPath(id))` **原子替换,锁文件全程存在**(并发 acquirer 的 O_EXCL 恒 EEXIST,无空窗)。read-then-rename 的微 TOCTOU 仅影响"我是否仍持有",advisory 可接受(且 reclaim 要求 holder DEAD,而 handoff 时 holder 活,二者互斥)。
  - **handoff 语义(加固 M1)**:重置 `acquired_ts=newTs`、换 `lease`、`ttl_s` 继承原值、`note` 清空(新持有者的认领)。返回 `{handed:bool}`。

### E. 订阅存储 + 生命周期(加固 H3)
- LockStore 加 `subscribe(id,{alias,sid,ts})`/`unsubscribe(id,alias)`/`listSubscribers(id)→[{alias,sid,ts}]`(**订阅记录存 alias**,供 DEAD 校验)。FS:`<neighborsDir>/locksub/<id>/<sid>.json`(paths.mjs `lockSubDir`);Redis:`<ns>:locksub:<id>` ZSET(score=ts,member=sid)+ alias 存 member-side。
- **新增 `gcLockSubs(now)`**(挂 SessionStart,与 gcLocks 并列):扫 `locksub/*`,(i) `<id>` 无对应活锁记录 → 整目录删(孤儿);(ii) `<sid>.json` 的 alias `aliveState===DEAD` → 删;FS 空 `locksub/<id>/` 目录顺带清;Redis 对应 ZSET 残留清。
- **subscribe 必须连带武装成功(加固 F7)**:`subscribe` = 写订阅记录 + `armLockWait`;若 `armLockWait` 因 `maxTransientWatchers` cap 满返回 `{armed:false}` → **subscribe 一并拒绝并明确告知**(不留"能被交接但醒不来"的悬空订阅)。`acquire wait:true` 冲突时自动 subscribe+arm,同样校验。

### F. marker 分类按 outcome(加固 H5 — 误注入)
- **原 bug**:[on-post-tool-use.mjs:42](plugins/neighbors/scripts/on-post-tool-use.mjs) 按 `r.resource` 存在性分类,handoff marker(也有 resource)会被错分成 lock-free → 注入 `lockProgressInjection`("你仍未持有,必须再 acquire")— 与交接语义相反。
- **修**:`.resolved` marker 加显式 `outcome` 字段(`'freed'`|`'handed'`|reply 的 `reqId`);drain 分流改**按 outcome/kind**,不按 resource 存在性。文案 messages.mjs 新增 `lockHandedToYou`(你已持有)/`lockFreedRecontend`(去重抢),双语,变体不并。`.resolved` 孤儿 marker(死会话)加 TTL/drain 顺带清超龄(加固 F5 卫生)。

### G. 工具 schema(neighbors-server)
- `lock`:`{ action: acquire|release|subscribe|unsubscribe, op?, path?, wait?, ttl_s?, note?, notify?:'one'|'all', to? }`。
- **zod superRefine(加固 H2)**:`Boolean(op)!==Boolean(path)`(恰一,挡空串/双填/全空);`op` 加 `.min(1)` + 禁 `/``:`;notify/to 仅 release 有效;所有 action 都需目标。`unknownLockOp`→`unknownLockAction`。
- `lock_list`:输出加 ns 标识(`op:`/`path:`)+ 活订阅者列表;`LOCK_LIST_TPL`/`lockListRow`(messages.mjs)签名加 ns/subscribers。

## 分阶段实施(每阶段独立 commit + 绿;fine-grained staging)

**Phase 1 — op/path 双命名空间 + ns 全程透传(纯结构)**
- `canonicalizeTarget({op,path})→{ns,canonical}`(paths.mjs);lockId 非对称;conflict ns 感知 + `?? 'path'`(lockoverlap.mjs);锁记录加 ns;**全部 ns 读取点统一默认 path**(locks.mjs 各比较点 + Redis Lua 镜像)。
- **wait 链带 ns**:wait 记录加 ns;`lockFree`/`lockHolder` 签名加 ns;watcher-run/idle-rewake/armLockWait 透传。
- neighbors-server:`action` 改名 + op/path superRefine。
- 测试:`lockprims`(ns conflict + undefined→path)、`locks`(op 精确/path 级联/跨域不冲突/旧锁兼容)、`contract/*lock*`(ns 字段)、**JS↔Lua conflict 语料对拍 oracle**(加固 F4:ns×{undefined,op,path,跨域,空段,相等,父子}逐条 assertEqual)、`lock-tools`/`mcp-server`/**server-outputs(7处)/hook-post-tool-use**(action 改名,加固 H1)。去 `/未知 op/` 等模板文案钉死,改测分支可辨(用户原则:测行为不测文案)。
- 验证:`npm test`(冲突矩阵 + 旧锁兼容 + parity 对拍)、`npm run build`。

**Phase 2 — 订阅存储 + subscribe/unsubscribe + gcLockSubs**
- LockStore `subscribe`/`unsubscribe`/`listSubscribers`(FS+Redis);paths.mjs `lockSubDir`;`gcLockSubs`(SessionStart)。
- locks.mjs `lockSubscribe`/`lockUnsubscribe`(arm 失败即拒,加固 F7);neighbors-server `subscribe`/`unsubscribe`;`acquire wait:true` 自动订阅。
- `lock_list` 显示活订阅者。
- 测试:`lock-contract` 加订阅契约(FS+Redis 同测);新 `lock-subscribe.test.mjs`;gcLockSubs(DEAD 会话/孤儿目录/Redis ZSET 残留)。
- 验证:订阅可见性 + 跨会话 + GC 真清。

**Phase 3 — 释放通知 + 原子交接 + holder===me 唤醒(最高风险)**
- LockStore `handoff`(FS 原子 renameSync 替换 / Redis HANDOFF_LUA);**契约用真并发进程(FS 窄缝)+ 真 redis-server(Lua),非 in-process await**(加固 M4:in-process 单线程测不出窄缝)。
- locks.mjs `lockReleaseNotify`(all/one + DEAD 滤 + handoff 失败退化 all);新谓词 `lockHeldByMe`(加固 F1)。
- waits.mjs lock-wait 命中 `lockFree ∨ lockHeldByMe`;on-post-tool-use `.resolved` 按 `outcome` 分流(加固 H5);messages `lockHandedToYou`/`lockFreedRecontend`(变体不并)。
- neighbors-server `release` 加 notify/to。
- 测试:`lock-handoff.test.mjs`(原子交接、FS 窄缝退化 all、Redis Lua 原子、lease 守护:旧 lease 失效)、`lock-notify.test.mjs`(all=herd/one=定向)、**回归 `idle-rewake`/`watcher-transient-pidfile`/`request-reply`**(唤醒/等待零回归)。
- 验证:活体 — A 持锁、B/C 订阅;A release notify=one to=B → **B(即便 idle)经 holder===me 谓词唤醒、已持锁**、C 仍订阅;A release notify=all → B/C 皆醒重抢;杀 B → 锁 ≤reclaim 窗回收。

**Phase 4 — 文案/skill/文档/迁移说明**
- messages.mjs:`descLock`/`descLockList` 更新(action/op/path/notify/to/订阅);新增订阅/交接文案,双语,变体不并;`messages-bilingual.test.mjs` 断言改测键存在/行为、不钉描述文案(加固 H4)。
- [SKILL.md](plugins/neighbors/skills/neighbors-coordination/SKILL.md):锁工具说明更新;`plugin-assets.test.mjs` 一致性。
- README/ARCHITECTURE/CHANGELOG:记录双命名空间 + 订阅交接 + 向后兼容策略。

## 关键文件
- `common/lib/lockoverlap.mjs`(ns conflict + ??path)、`common/lib/paths.mjs`(`canonicalizeTarget`/`lockSubDir`、lockId 非对称)
- `common/lib/locks.mjs`(ns 全程 + `lockSubscribe`/`lockReleaseNotify`/`lockHeldByMe`/`gcLockSubs`)
- `common/lib/storage/{fs,redis}/lock.mjs`(`subscribe`/`unsubscribe`/`listSubscribers`/`handoff` + Redis `ACQUIRE_LUA` ns + `HANDOFF_LUA`)
- `common/lib/storage/index.mjs`(LockStore 端口新方法)
- `common/lib/waits.mjs`(wait 加 ns + 命中 `lockFree∨lockHeldByMe`)、`plugins/neighbors/scripts/{on-post-tool-use,idle-rewake,watcher-run,on-session-start}.mjs`(ns 透传 / outcome 分流 / gcLockSubs)
- `plugins/neighbors/mcp/neighbors-server.mjs`(schema:action/op/path/notify/to superRefine)
- `common/lib/messages.mjs`(订阅/交接/双命名空间文案 + `unknownLockAction`)
- 测试:`tests/{lock-subscribe,lock-handoff,lock-notify}.test.mjs` 新增;`tests/{lockprims,locks,lock-tools,mcp-server,server-outputs,hook-post-tool-use,contract/*lock*,plugin-assets,messages-bilingual,idle-rewake,watcher-transient-pidfile}.test.mjs` 更新
- 构建后 `npm run build` 同步 `scripts/lib` 镜像 + bundle

## 端到端验证
- **结构**:op 精确 / path 级联 / 跨域永不冲突 + **旧锁(无 ns)兼容当 path**(冲突矩阵)。
- **parity**:JS↔Lua conflict 语料逐条对拍(独立 oracle 非自洽);**CI 必起 Redis**(否则 parity/handoff 假绿)。
- **订阅**:subscribe → lock_list 见;gcLockSubs 真清 DEAD/孤儿/ZSET 残留。
- **交接原子性**:真并发进程契约 — 并发 handoff 恒单赢、旧 lease 失效;FS renameSync 锁全程不消失;FS 窄缝被抢 → 退化 all 且不误发"已持有"。
- **唤醒**:notify=one to=B → **B idle 也经 holder===me 醒、已持锁**;notify=all herd 全醒重抢;`.resolved` 按 outcome 分流不误注入。
- **回归**:`npm test` 全绿,重点 idle-rewake/watcher-transient-pidfile/request-reply、Redis `*lock*` parity。

## 复审加固记录(两轮独立对抗)
- **F1/C1(CRITICAL)**:notify=one idle 唤醒不可能靠 marker → 新增 `lockHeldByMe` watcher 谓词,marker 仅呈现。
- **C1(CRITICAL)**:ns 必须贯穿 wait/lockFree 整链(wait 记录加 ns、`lockFree`/`lockHolder`/watcher/armLockWait 全带 ns)。
- **F2/B1(CRITICAL)**:旧锁无 ns → `?? 'path'` 默认(防双授);lockId 非对称保 path 旧 id 不变(防孤儿);无需清库。
- **F3(CRITICAL)**:FS handoff 改 `renameSync` 原子替换(锁不消失),弃 captureUnlink+O_EXCL(可丢锁)。
- **H5(HIGH)**:`.resolved` 按 `outcome` 分流(防把交接 marker 误注入成"去重抢")。
- **H1(HIGH)**:`action` 改名破坏面补全(server-outputs 7 处/hook-post-tool-use/文案+其断言),并去模板文案钉死。
- **H3(HIGH)**:新增 `gcLockSubs`(孤儿订阅/DEAD/空目录/ZSET 残留);DEAD 滤补到 notify=all。
- **F4/M4(HIGH)**:parity 用真 Redis + 语料对拍;handoff 窄缝用真并发进程(in-process await 测不出);CI 强制 Redis。
- **H2(HIGH)**:zod superRefine 四态(空串/双填/全空/合法)。
- **M1**:handoff 重置 acquired_ts/换 lease/继承 ttl/清 note,语义钉死。
- **M2**:handoff 失败回滚 → 退化 notify=all,不发"已持有"marker。
- **F7**:subscribe 武装失败即拒,不留悬空订阅。
- **F6/B2**:handoff-to-eventually-dead 接受 advisory 边界(≤reclaim 窗回收,不声称保证活目标);旧 wait-id 升级后 ≤一超时周期 hang(可接受)。

## 实施装配清单(第三轮确认复审补 — 非设计改动,是易漏接缝)
1. **idle-rewake `waitDeps` 必须补 `lockHeldByMe`**(闭合 F1 的装配点):[idle-rewake.mjs:19](plugins/neighbors/scripts/idle-rewake.mjs) 的 `waitDeps={lockFree,hasReply,hasFromAfter}` 漏补 → `deps.lockHeldByMe` undefined 抛错被 catch 吞 → 该 wait 永不命中 → **F1 在 idle 路径精确复发**。watcher-run 同理。
2. **Redis Lua `conflict` 必须读 ns 且 `or 'path'` 默认**:[redis/lock.mjs:75-86](common/lib/storage/redis/lock.mjs) 现 conflict **完全不读 ns**,须加 `nsA=rec.ns or 'path'` 与 JS `?? 'path'` **逐字对齐**(全计划最易漏、漏即跨域双授;靠 Phase 1 的 JS↔Lua 语料对拍兜底)。
3. **FS handoff `read` 验 lease 必须 null-safe + tmp 命名规约 + 单持有者不变量**:锁若被 steal,`read` 返回 null → 走失败退化 all,**不得复活幽灵锁塞给 B**;tmp 文件名须含 sid/nonce 防并发 handoff 撞;跨进程并发同 id handoff 的唯一双授排除靠 **"仅当前 holder 可发起 handoff"** 不变量,**写入契约钉死**(`withKeyLock` 只串进程内、lease 救不了两进程读同一合法 lease)。
4. **settleWaits 回传"命中谓词种类"**(闭合 H5 的接缝):[waits.mjs:117-121](common/lib/waits.mjs) 写 `.resolved` 时须从 `waitMet` 得知命中的是 `lockHeldByMe`(→`outcome:'handed'`)还是 `lockFree`(→`'freed'`);漏画此回传 → handed 永被当 freed → 注入"去重抢" → **H5 部分复发**。
5. **gcLockSubs 加宽限窗**(类比 alias-claim 的 `CLAIM_GRACE_MS`):防"锁刚释放/交接、marker 未 drain"窗口内误删定向交接目标的订阅记录。

## 残留未决点(实施中确认)
1. FS handoff 的 read-then-rename TOCTOU 在 advisory 下可接受,但契约须钉"单次转移 + 旧 lease 失效",不声称强原子(强原子仅 Redis)。
2. `note` 交接后清空 vs 保留——暂定清空,实施时若用户要保留再调。
3. CI 起 Redis 是流程改动(非纯代码),需确认 CI 环境可加 redis service。
