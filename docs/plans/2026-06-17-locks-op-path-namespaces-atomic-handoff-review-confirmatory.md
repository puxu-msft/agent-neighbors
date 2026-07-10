# 确认式对抗复审结论 — sharded-cooking-rabin.md

只读复审,不改任何源文件。逐条核对 6 修法是否真闭合 + 是否引入新洞。源码真值层 = common/lib/(scripts/lib 为构建镜像,locks.mjs 二者 byte-identical 已核)。

## 修法1 — lockHeldByMe 唤醒谓词(闭合 F1):闭合 ✅,但有 1 个 HIGH 实施缺口 ⚠️

- ambient watcher 已监听 locksDir():watch.mjs:99-103 `if(waitDeps) watchDirs.push(locksDir())`;runWatcher predicate = `hasUnread || waitsWouldWake(deps)`。handoff 原子 renameSync 替换锁文件 → locksDir 内 inotify 边沿触发 fsWatch check() → 复查谓词。✅ 边沿能触发。
- 中间态容忍:fs/watch.mjs:24 check() 谓词异常被 catch 继续等;且有 tickMs 兜底复查(默认 orphanCheckMs=60s)。renameSync 是原子替换、不存在"读不到锁"的真空窗(见修法4),故中间态读到的是旧holder或新holder,lockHeldByMe 返回 false 时继续等,不误放弃。✅
- notify=one(等 holder===me) 与 notify=all(等 lockFree) 共用一个 ambient watcher:二者是**不同 wait 记录**(各自 .waits/<sid>/<id>.json),waitsWouldWake 遍历全部 wait、逐条按 wait.kind 走 waitMet。只要 waitMet 的 lock-free 分支改成 `lockFree(ns,res) ∨ lockHeldByMe(ns,res,alias)`,则同一会话即便同时有"等释放"和"被交接"两类 wait 也各自正确判定。✅ 复合无歧义。

⚠️ **HIGH 实施缺口(计划自身可证,非杜撰)**:waitMet 当前签名 `waitMet(wait, alias, deps)` 中 lock-free 分支 = `!!(await deps.lockFree(wait.resource))`(waits.mjs:73)。要纳入 lockHeldByMe 必须:(a) deps 注入新增 `lockHeldByMe`;(b) waitMet 拿得到 `alias`(已有,第二参);(c) **idle-rewake.mjs:19 的 `waitDeps={lockFree,hasReply,hasFromAfter}` 必须补 `lockHeldByMe`**。计划 C 节只说"watcher 谓词新增 lockHeldByMe",**没点名 idle-rewake.mjs 的 waitDeps 装配点**;若漏补,idle 路径 waitMet 调 `deps.lockHeldByMe` 为 undefined → 抛 TypeError → fs/watch.mjs:24 catch 吞掉 → **该 wait 永不命中 → 退回原 F1 死锁**。这是 F1 的精确复发路径。修法方向正确但**装配清单缺 idle-rewake.waitDeps 一处**,须在 Phase 3 显式补入(与"修全部比较点"同理)。

- marker 仅呈现不作判据:on-post-tool-use 只在 PostToolUse drain(修法5),idle 不触发 → 计划判断正确。✅

## 修法2 — ns 全程透传(闭合 C1):闭合 ✅,调用点普查无遗漏

repo-wide(排除 scripts/lib 镜像 + bundle + worktrees)`lockFree(`/`lockHolder(` 实际调用点仅 3 处:
1. waits.mjs:73 waitMet lock-free 分支 → 计划 B 节明确改 `deps.lockFree(wait.ns ?? 'path', wait.resource)`。✅
2. watcher-run.mjs:39 `--lock-free` predicate(agent 路径) → 计划 §修法1/B 节列入(watcher-run 收 `{ns,resource}`)。✅
3. idle-rewake.mjs:19 waitDeps 装配 → 透传 lockFree(已是函数引用,签名变更后调用方在 waitMet 内补 ns)。✅
- find-session **无** lockFree/lockHolder 调用(grep 实证空),计划"find-session"列举是**冗余但不致命**(无害多列)。
- lockList 无 resource 入参(lockList(now)),不涉 ns 入参,仅输出加 ns 标识。✅
- 旧 wait 无 ns → `?? 'path'`:waitMet 一处读 `wait.ns ?? 'path'`,单点,不存在多站点漂移。✅
- armLockWait wait-id 由 `lock-${lockId(...)}` 构成(neighbors-server.mjs:35),计划改 `lockId(ns,canonical)`;但 wait 记录写入处(armLockWait)需同时存 ns 字段,计划 B 节已含。⚠️ 注意 neighbors-server.mjs:35 是**唯一** armLockWait 调用点,改 wait-id 与传 ns 须在此一处同步,计划"关键文件"已列 neighbors-server。✅

⚠️ **MEDIUM**:计划普查清单写"(neighbors-server、idle-rewake、watcher-run、waits、find-session)",其中 find-session 不存在该调用、neighbors-server 不直接调 lockFree(只调 armLockWait/lockAcquire/lockList)。清单**名实不符但偏保守**(列多于实),不构成遗漏洞;真正命脉 3 处都在。✅

## 修法3 — lockId 非对称 + ns??path(闭合 F2/B1):闭合 ✅,寄生键无冲突

- path 锁 `lockId=sha256(canonical).slice(0,16)`(locks.mjs:12 现签名,逐字保留)→ 既有 path 锁 id 不变,零孤儿。✅
- op 锁 `sha256('op:'+name).slice(0,16)`:op 名禁 `:` 与 `/`(canonicalizeResource 的 path canonical 也永不含 `:`,见 paths.mjs:22 白名单 `[A-Za-z0-9._/\\-]`,**不含冒号**)→ `'op:'+name` 的原像永不等于任何 path canonical 的原像 → sha256 原像不同 → id 几乎不可能撞(16-hex 截断仍有 2^-64 生日碰撞,但与现有 path-vs-path 同等风险,不是新洞)。✅
- alias-claim 寄生键 `alias-<alias>`(alias-claim.mjs:16):此键**不经 lockId**,直接作 store key(tryCreate(key,...))。alias 限 `[a-z0-9-]`(paths.mjs:9),故键形如 `alias-amber-fox`,**不是 16-hex**。op 锁键是 sha256 截断的 16-hex。两者键空间形态不同,**且 alias-claim 记录无 resource/holder_alias 字段** → isLockRec(locks.mjs:15)与 Lua guard(redis/lock.mjs:86)双重跳过 → op 锁扫描永不把 alias-claim 当冲突。✅ 无寄生键冲突。
- 旧锁 `?? 'path'` 默认须逐处覆盖。当前读 ns 的潜在站点(计划 §A 列举):isLockRec/overlapsCanon/lockFree/lockHolder/reclaimable/lockList + Redis Lua isLockRec/conflict。

⚠️ **HIGH 验证点(非缺陷,是落实风险)**:Redis Lua 的 conflict 镜像(redis/lock.mjs:75-78,86)目前**完全不读 ns**,只比 resource 段前缀。ns 感知后,Lua 必须新增 `nsA = rec.ns or 'path'`、`nsB = 'path'(当前 acquire 的 canonical 带 ns)`、`nsA~=nsB → 不冲突`、`op → 精确相等`。计划 §A 明列"Redis Lua 镜像的 isLockRec/conflict",F4 又要求 JS↔Lua 语料对拍 oracle。**只要对拍语料覆盖 ns×{undefined,op,path,跨域,相等,父子},漏处即被对拍捕获**。方向闭合 ✅,但这是全计划**最易漏、后果最重**(漏一处 = 跨域双授或同域漏冲突)的落实点,Lua 内 ns 默认 `or 'path'` 必须与 JS `?? 'path'` 逐字对齐。

## 修法4 — FS handoff 原子 renameSync 替换(闭合 F3):闭合 ✅,但 2 个真空窗/并发点需钉死

- 锁文件全程存在:renameSync(tmp,lockPath(id)) 是 POSIX 原子覆盖(store.mjs 已有 renameWithRetry 同模式),替换瞬间 target inode 始终可 open → 并发 acquireViaScan 的 tryCreate=createJsonExclusive(O_EXCL `wx`)恒 EEXIST(store.mjs:50-53),**无空窗**。✅ 对比原 captureUnlink 先 rename-away 再 unlink,确有真空窗,改对了。
- reclaim vs handoff 互斥论证:reclaimable 要求 holder DEAD(locks.mjs:21-28);handoff 时 holder(A,主动 release)活着 → 二者不同时成立。✅ 论证成立。但注意:**这依赖 A 在 handoff 全程保持 beat 新鲜**。若 A 在 release 编排途中恰好 DEAD(超 LOCK_HOLD_TTL),并发 gcLocks/acquireViaScan 可 steal 该锁 → handoff 的 read 验 lease 会失败(lease 已被 steal 删) → handoff 应检测 read 返回 null/lease 不符 → 失败退化 notify=all(修法 M2)。⚠️ **须确认 handoff 实现里 `read` 后验 `rec?.lease===myLease`,null 也走失败分支**,否则对已被 steal 的锁写 tmp+rename 会**复活一个 A 已不再持有的锁并塞给 B**(幽灵锁)。计划 §D 写"read 验 lease===myLease",只要 null-safe 即闭合;计划未显式写 null 分支,列为**实施必钉点**。

⚠️ **HIGH 新洞候选 — tmp 文件名碰撞**:计划说"写 tmp → renameSync(tmp,lockPath(id))"但**未指定 tmp 命名**。store.mjs 既有两种范式:atomicWriteJson 用 `${file}.tmp.${process.pid}`(仅 pid 区分),writeMessage 用 tmpDir+name。**跨进程并发 handoff 同一 id**:若两个进程(实践中罕见,但 advisory 下不能假设独占)同时 handoff 同锁,各写 `lock.tmp.<pidA>` / `lock.tmp.<pidB>` → pid 不同不撞 tmp,但两个 renameSync 都成功、**后者覆盖前者** → 最后赢的那个 holder 生效,另一个 handoff 自认成功却被覆盖 → B 和 C 都以为拿到锁(双授)。`withKeyLock('acquire:'+id)`(mutex.mjs)**只串本进程内**,跨进程不挡。**lease 守护能否救?** read 验 lease 时两进程读到的都是 A 的同一 lease(都合法)→ 都通过 → 都 rename。**lease 在此救不了跨进程并发 handoff**。

  → 但现实约束:handoff 由"持有者 A release notify=one"触发,**A 只有一个会话**,正常不会有两个进程同时对同一 A 持有的锁发起 handoff。真正的并发是 handoff(A→B) vs acquireViaScan(C 抢)。后者被 O_EXCL 挡(锁全程在)。故"两个并发 handoff 同 id"在 advisory 单持有者模型下**不可达**(只有 holder 能 handoff,holder 单会话)。⚠️ **此洞理论存在但被'唯一持有者'前提排除;须在契约中钉死"handoff 前置 = 调用者验明自己是当前 holder(lease 匹配)",否则前提一旦破(如误允许非持有者 handoff)即双授**。判定:前提下闭合 ✅,但前提须显式写入契约(计划残留点1 已提"单次转移+旧 lease 失效",建议补"仅当前 holder 可发起")。

- withKeyLock 跨进程问题:FS 后端 acquire 走 acquireViaScan 全程在 `withKeyLock('acquire:'+id)` 内(locks.mjs:49),但 **handoff 在 `withKeyLock('acquire:'+id)` 内**(计划 §D)与 acquireViaScan 共用同 key → **同进程内** handoff 与 acquire 互斥。跨进程则靠 O_EXCL + lease,如上分析在单持有者前提下安全。✅

## 修法5 — outcome 分流(闭合 H5):闭合 ✅

- 现 on-post-tool-use.mjs:38-48 分流靠 `r.resource` 存在性:locks=`resolved.filter(r=>r.resource)`、replies=`filter(r=>!r.resource&&r.reqId)`。handoff marker 也带 resource → 会被错分 locks → 注入 lockProgressInjection("去重抢")→ 与交接语义反。✅ 计划诊断准确。
- 修法:.resolved 加 outcome 字段,drain 按 outcome 分三类(freed/handed/reply-reqId)。settleWaits(waits.mjs:117-121)现已写 `outcome:'maybe-free'|'timeout'`(lock-free)与 reply 的 `outcome:'timeout'`,**字段已存在**,只需扩展取值域 + on-post 改判据。三类互斥可辨:handed(holder===me 命中,新 outcome)/ freed(lockFree 命中,现 maybe-free)/ reply(有 reqId)。✅
⚠️ **MEDIUM**:settleWaits 写 marker 的 outcome 目前是 lock-free 统一 `maybe-free/timeout`,**不区分 freed vs handed**——区分 handed 需 settleWaits 知道命中的是 lockFree 还是 lockHeldByMe。即 settleWaits→waitMet 需回传"哪个子谓词命中",否则 handed marker 无从打。计划 §F 说"outcome ∈ {freed,handed,reqId}"但**没说 settleWaits 如何得知 handed**。这是修法5 与修法1 的接缝:waitMet 须能区分并上报命中分支,settleWaits 据此写 outcome。**实施必钉点**(否则 handed 永远被当 freed,注入"去重抢"——H5 部分复发)。方向闭合,接缝未画全。

## 修法6 — gcLockSubs(闭合 H3):闭合 ✅,孤儿误删风险需窗口防护

- gcLockSubs vs gcLocks 顺序:on-session-start.mjs:34 现 `await gcLocks()`。gcLockSubs 的孤儿判定 = "无对应活锁记录"。**若 gcLocks 先跑删掉可回收锁,gcLockSubs 随后会把这些锁的订阅判为孤儿删掉**——但锁已被回收,订阅者本就该被唤醒重抢而非静默删订阅。⚠️ **HIGH 时序洞**:
  - gcLocks 删 DEAD-holder 锁 → 订阅者应经 lockFree 谓词唤醒(它们 .waits 里有 lock-free wait,watcher 会命中)。但 gcLockSubs 若**仅删 locksub/<id> 目录、不动 .waits 的 wait 记录**,则订阅者的 wait 仍在、仍会被 lockFree 唤醒 → 删 locksub 目录无害(locksub 与 .waits 是两套存储)。**需确认 gcLockSubs 不连带删 .waits**。若只清 locksub 目录,则安全。
  - **真正风险**:"锁刚被 handoff、订阅者还没 unsubscribe"的合法订阅被误删。handoff 成功后:新 holder=B 的锁记录**存在**(renameSync 后),故 gcLockSubs 判"有对应活锁记录"→ **不删**该 id 的 locksub 目录。✅ 只要孤儿判据是"locksDir 无此 id 的锁记录",handoff 后锁记录在 → 不误删。安全。
  - 但 notify=all 释放(lockRelease 删锁)后,订阅者还留在 locksub/<id>(notify=all 不 unsubscribe,只写 freed marker)→ 锁记录已删 → gcLockSubs 下次 SessionStart 判孤儿删之。此时订阅者**应该**已被 freed marker 唤醒重抢(可能已重新 acquire+新订阅或已释放)→ 删旧 locksub 目录正确。✅ 但若订阅者 idle 未及重抢,SessionStart 删其订阅 → 它仍有 .waits lock-free wait → 仍会被新锁的 lockFree 唤醒 → 不依赖 locksub。✅ locksub 仅用于 notify 定向投递,删除不影响 lockFree 自盯。
- **建议**:gcLockSubs 孤儿删加宽限(类似 alias-claim 的 CLAIM_GRACE_MS),避免删掉"锁刚释放、marker 尚未 drain"窗口内的订阅记录致定向交接目标丢失。计划未提宽限,列 MEDIUM 加固建议。

## 新洞排查(跨修法相互作用)

1. **lockHeldByMe 读精确记录 vs handoff 中间态**:lockHeldByMe = `read(lockId(ns,canonical)).holder_alias===alias`。handoff renameSync 原子替换 → read 要么旧(A)要么新(B),无半写。B 等待时 read 命中 holder===B → 唤醒。✅ 无新洞。
2. **lockHeldByMe vs reclaim**:B 被交接后若 B 自己 DEAD,锁记录 holder=B 可被 reclaim → lockHeldByMe 仍返回 true(只读 holder_alias 字段,不验 B 存活)→ B 若复活会以为持锁但锁可能已被 steal。⚠️ **LOW**:advisory 边界内可接受(B DEAD 则 B 不会复查谓词);计划 F6 已接受 advisory 边界。
3. **outcome 字段 vs settleWaits 现有 maybe-free/timeout**:已分析(修法5 MEDIUM 接缝)。
4. **ns 默认 vs alias-claim**:alias-claim 记录无 ns、无 resource → isLockRec 跳过 → 永不进 ns 比较路径。✅ 无交叉。
5. **gcLockSubs vs gcLocks vs handoff**:已分析(修法6),孤儿判据锚定"活锁记录存在性"则各路径安全。

## 总评

| 修法 | 判定 | 关键证据 |
|---|---|---|
| 1 lockHeldByMe | 闭合 ✅ + ⚠️HIGH 实施缺口 | watch.mjs:99-103 边沿OK;但 idle-rewake.mjs:19 waitDeps 须补 lockHeldByMe,计划未点名→漏则 F1 复发 |
| 2 ns 透传 | 闭合 ✅ | 命脉 3 调用点(waits:73/watcher-run:39/idle-rewake:19)全覆盖;find-session 列举冗余无害 |
| 3 lockId 非对称 | 闭合 ✅ + ⚠️HIGH 落实 | alias-claim:16 寄生键非 hex、无 resource 字段双重隔离;Redis Lua conflict 须加 ns(对拍语料兜底) |
| 4 FS handoff renameSync | 闭合 ✅ + ⚠️HIGH 钉点×2 | 原子替换无真空窗已验;tmp 命名跨进程并发 handoff 仅被"单持有者"前提排除,须写入契约;read 验 lease 须 null-safe |
| 5 outcome 分流 | 闭合 ✅ + ⚠️MEDIUM 接缝 | on-post:38-48 诊断准确;settleWaits 须从 waitMet 得知 handed 才能打 handed marker,接缝未画全 |
| 6 gcLockSubs | 闭合 ✅ + ⚠️MEDIUM 宽限 | 孤儿锚"活锁记录存在性"则 handoff 后不误删;建议加 grace 窗 |

**无任何修法引入致命新洞**(唯一理论双授=跨进程并发 handoff,被 advisory 单持有者前提排除,须契约钉死)。3 个 HIGH 全是**实施装配清单的缺项**(idle-rewake.waitDeps 补 lockHeldByMe / Redis Lua conflict 补 ns / handoff read 验 lease null-safe + tmp 命名),非设计错误。方向全部正确。

## 自我质疑

- 我判 idle-rewake waitDeps 漏补为 HIGH——但计划 C 节确说"订阅者 lock-wait 的命中条件扩展",若实施者把"命中条件"理解为含 deps 装配则不漏。仍保留为缺口:计划"关键文件"虽列 idle-rewake.mjs(ns 透传),**未在 C 节明写补 lockHeldByMe 到 waitDeps**,装配点与谓词定义分离,经验上这正是漏处。判定保留但承认依赖实施者理解。
- 跨进程并发 handoff 双授:我先判 HIGH 新洞,复核后被"holder 单会话"前提排除降级。但前提**未在计划契约显式写明**,故仍标"须钉死"。若用户认为单持有者是 neighbors 不变量(一别名一会话),则此项可降 LOW。
- 我未实跑测试(只读约束),所有时序结论基于静态读码 + 原子性语义(POSIX renameSync / O_EXCL / inotify 边沿),未经动态并发验证——计划 M4 要求真并发进程契约正是为补此,我无法替代。
