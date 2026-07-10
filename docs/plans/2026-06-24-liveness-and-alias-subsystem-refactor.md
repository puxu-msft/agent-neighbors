# 存活 + 别名子系统重构（二态存活 · sid 身份 · 版本化别名注册表 · status/beat 重排）

## Context（为什么做）

合并 channel 推送泵进 chat 单一 MCP server 后，`online` 的语义本应是「合并 server（含推送泵）活着＝能及时收 `wake:true` 推送」。但当前存活模型是为「beat 可能稀疏」的旧世界设计的，留了一堆补丁式中间态，与合并后的现实不符：

- **AMBIGUOUS + 1800s 宽窗 + 本机 alive-PID 救活**：都是「beat 不可靠时保守视活」的拐杖。合并后 server 每 15s 必 beat，beat 陈旧 = server 死，没有「空闲所以 beat 稀疏」这回事——这些拐杖反而制造「server 死、CC 活」的假在线。
- **beat_ts 是 self 记录的字段**，逼出一条脆弱铁律「通用 kvbase RMW 绝不碰 beat_ts」，并迫使 status 单列一个 key 来躲开它。
- **别名分散成一别名一个 Redis 键**，复用消歧靠 sid-keying 打补丁，但锁 holder 仍用裸别名当身份（有复用 bug），别名 GC 要逐键扫。

目标：一次到位的最佳方案（非打补丁）——

1. **存活二态**（删 AMBIGUOUS）：本机进程注册表 PID 死 → 即时离线；否则纯按 `beat` 新鲜度（单一窗口）判在线/离线。
2. **beat 拆独立子键** `session:self:<sid>:beat`（服务端 TIME Lua 专写）→ 消除「RMW 绝不碰 beat_ts」铁律。
3. **self 主记录耐久无 TTL**，并把 **status 并入 self**（beat 拆出后再无理由单列）。
4. **别名统一进一个带版本号的 map**（HASH），纯作展示名注册表 + 「同名一版本」不变量 + 复用追踪 + GC；**内部身份一律收口到 sid**（锁 holder、存活查询从别名改 sid）。
5. 配套（锁回收/GC/find-session/config/文档/测试）全部跟着改。

用户已拍板：内部身份用 sid（版本管注册表）；保留本机崩溃即时判死。

---

## 目标设计

### 1. Redis 键布局（新）

| 键 | 性质 | 内容 | 写者 |
|---|---|---|---|
| `session:self:<sid>` | 耐久、无 TTL | `{ alias, version, ts, status_text, status_ts }` | register（建）+ setStatus（RMW patch） |
| `session:self:<sid>:beat` | 无 TTL（靠 GC 物理清） | `beat_ts`（服务端 epoch-ms 数值） | startBeatLoop 的 beat（服务端 TIME Lua） |
| `session:cont:<sid>` | 不变 | 续跑链（atomic incr） | Stop 钩子 |
| `<prefix>aliases` | HASH，耐久 | field=别名名 → `{ version, sid, claimed_ts }` | claim（EVAL）/ GC（HDEL guard） |

- **删除** `session:status:<sid>` 键族（并入 self）；删除分散的 `alias:<别名>` 键族（并入 `aliases` HASH）。
- **SCAN 碰撞处理**：`listFresh` 仍 SCAN `session:self:*`，会同时命中 `:beat` 子键——复用**现有** `r.alias ~= nil` 形状过滤（self 记录有 alias 字段，beat 子键只是裸数值 → 自然被排除）；beat_ts 由 sid 派生键 `session:self:<sid>:beat` 单独 MGET 读。`session:status:` 键族消失后，原「status 带 alias 被误纳为幻影 self」的隐患一并蒸发。

### 2. 存活（二态）

`lib/sessions.mjs` `aliveStateFromRec` 收敛为：

```
aliveStateFromRec(rec, deadLocalSids):
  if deadLocalSids.has(rec.sid): return 'DEAD'          // 保留：本机进程崩溃即时离线
  return beatFresh(rec) ? 'ONLINE' : 'DEAD'             // 单一窗口，纯 beat 新鲜度
```

- 两态：`ONLINE`（alive）/ `DEAD`（offline）。**删 `AMBIGUOUS`、删 `aliveSids` 救活路径**（本机活 PID + 陈旧 beat 不再保守视活——server 死就是离线）。
- `scanRegistry` 保留，但只产 `deadLocalSids`（`aliveSids` 退役）。
- **存活查询全部按 sid**：新 `aliveStateBySid(sid)` / `lastBeatBySid(sid)` 取代 `heartbeat.aliveState(alias)` / `lastBeatMs(alias)`（不再按别名聚合 listFresh）。`onlineAliases` 仍返回 `{alias, sid}`，过滤 `!== 'DEAD'`（语义不变，`!== 'DEAD'` ≡ 在线）。
- **单一窗口**：新 `LIVENESS_TTL`（默认 **45s** ＝ 3 个 15s beat 的容差）取代 `HEARTBEAT_TTL` + `SESSION_DEAD_TTL`。

### 3. 别名注册表（map + version，纯注册表）

`lib/storage/redis/alias.mjs` 重写为 HASH 端口：

- `aliases` HASH，field=别名名 → `{ version, sid, claimed_ts }`，**一名一字段**＝天然「同名一活跃版本」不变量。
- **version 取代随机 lease 做 CAS 守卫**（best-solution：去掉 uuid lease）。claim 单 EVAL：HGET name → 缺失则 `version=1`；存在但 owner sid 离线（reclaimable）则 `version=cur.version+1` 抢占；存在且 owner 在线则失败（同 sid → resume 幂等）。HSET 落字段。
- **查找**：alias→sid＝`HGET aliases name`；sid→alias＝读 `self:<sid>.alias`（self 是 sid→alias 真源，无需反向索引）。
- self 记录与 map 字段都存 `version`（reader 知代次）。
- **GC** `gcAliasClaims`：HSCAN `aliases` → 每字段查 `aliveStateBySid(entry.sid)===DEAD` → `HDEL`（version guard：仅当字段 version 仍等于读到的值才删，防抢占后误删新版本）。比原「listClaims 逐键 release」简化一个数量级。

### 4. 内部身份收口到 sid

- **锁 holder**：`lock` 记录 holder 从**裸别名** → `{ holder_sid, holder_alias(展示快照) }`。acquire/release/handoff/reentrant 的相等判定改按 `holder_sid`；展示用 `holder_alias`。**根除别名复用导致的锁假活 bug**。
- **reclaimable**（`locks.mjs`）：判据合一为 `aliveStateBySid(holder_sid) === 'DEAD'`（含本机 PID 死即时 + beat 超窗）∨ 显式 `ttl_s` 过期。**`LOCK_HOLD_TTL` 废弃**（被存活窗口吸收：合并后 idle 会话仍每 15s beat → 在线 → 不回收；只有 server 真死才离线 → 回收，这正确）。
- **锁订阅清理** `listLockSubscribers`/`gcLockSubs`：原「只滤 DEAD」语义不变（二态下 DEAD＝离线）；idle-but-alive 等待者仍 beat → 在线 → 订阅保留（无回归）。
- **status 并入 self**：`setStatus` → RMW self 的 `status_text/status_ts`（beat 已拆出，RMW 安全）；`getStatus`/`listWithStatus` 读 self。`gcDeadSessions` 删除序去掉 `deleteStatus` 步（status 随 self 一并清）。

### 5. config 旋钮

- **新增** `LIVENESS_TTL`（默认 45s，env-only）。**删除** `HEARTBEAT_TTL`、`SESSION_DEAD_TTL`、`LOCK_HOLD_TTL`。
- `state`（active/waiting）字段：**死字段，删除**（只写 'active'、只被 find-session 展示读）。

---

## 实施阶段（每阶段落绿即 pathspec 提交）

> 多会话共享树：开工前 `list`/`status` 报区域、改前预告、落绿即提交。承重契约先定新语义再动测试。

1. **存活二态 + sid 化查询**：`sessions.mjs`（aliveStateFromRec 二态、删 aliveSids 路径、新 `aliveStateBySid`/`lastBeatBySid`）、`heartbeat.mjs`（聚合改 sid）、`config.mjs`（LIVENESS_TTL，删旧三旋钮）。连带 `locks.mjs` reclaimable 合一 + 废 LOCK_HOLD_TTL。先过 `heartbeat`/`sessions`/`locks`/`lockprims` 测试。
2. **beat 拆子键**：`storage/redis/session.mjs`（beatKey + 独立 BEAT/FRESHNESS Lua；REGISTER 不再含 beat_ts；`listFresh` 形状过滤 + 派生 beat 键 MGET；readSelf/listSelf/purgeSelf 删两键）。同步 `tests/helpers.mjs` 的 `registerActive` 与各契约的 `setSelfRaw/ageBeat/seedSelf/plant`（机械量最大）。
3. **status 并入 self**：`storage/redis/session.mjs`（self 加 status_text/status_ts，删 statusKv 族）、`lib/status.mjs`、`gc.mjs`（删 deleteStatus 步）。
4. **别名 map + version**：`storage/redis/alias.mjs`（HASH 重写 + claim EVAL + version CAS）、`alias-claim.mjs`（version 取代 lease、isClaimReclaimable 按 sid）、`identity.mjs`（self 带 version、resolveIdentity 走 HASH）、`gc.mjs` gcAliasClaims（HSCAN+HDEL guard）。
5. **锁 holder → sid**：`storage/redis/lock.mjs` + `locks.mjs`（holder_sid/holder_alias、相等判定按 sid）、`mcp/intercom-server.impl.mjs` 锁工具展示。
6. **展示层收尾**：`scripts/find-session.mjs`（GLYPH/RANK/LIVENESS_TINT/FILTERS 删 AMBIGUOUS、`--idle` 删/重定义、三组→两组、删 `state=` 展示、beat 从子键读）、`lib/messages.mjs`/`messages_zh.mjs`（锁行 state 值域二态）、list handler。
7. **文档回写**：`docs/ARCHITECTURE.md` §5.3 键表（加 `:beat`、alias HASH、删 status 键）、§6 改「二态存活」、§10.1 删 AMBIGUOUS 降级、§11 锁回收合一/废 LOCK_HOLD_TTL、§12 GC 删序、§13 旋钮表；`docs/README.md`、CHANGELOG 加条目。

---

## 关键文件

**承重端口/真源**：`lib/storage/redis/session.mjs`（beat 拆键 + status 并入）、`lib/storage/redis/alias.mjs`（HASH 重写）、`lib/storage/redis/lock.mjs`（holder sid）、`lib/sessions.mjs`（二态）、`lib/heartbeat.mjs`、`lib/identity.mjs`、`lib/alias-claim.mjs`、`lib/locks.mjs`、`lib/gc.mjs`、`lib/config.mjs`、`lib/status.mjs`。

**复用**：`storage/redis/kvbase.mjs`（self/cont RMW 原语；若 HASH 别名需新增 hash 原语或在 alias.mjs 内直接 EVAL）；服务端 TIME Lua 范式（搬到 beat 子键）。

**展示**：`scripts/find-session.mjs`、`lib/messages.mjs`/`messages_zh.mjs`、`mcp/intercom-server.impl.mjs`。

## 测试 blast radius

- **承重契约（先定新语义）**：`tests/contract/{redis-self-liveness,liveness-contract,redis-liveness,redis-gc,redis-find-session,redis-lock-domain,redis-xmachine}` —— beat 子键 fixture、二态、双阈值删、别名 HASH。
- **运行时单测**：`tests/{heartbeat,find-session,sessions,locks,lockprims,mcp-beat,alias-claim,identity,gc,lock-tools,lock-subscribe,lock-handoff}` —— AMBIGUOUS/三态/双阈值/beat-as-self-field/holder-alias/lease 断言全改；新增「同名一活跃版本」「本机活 PID + 陈旧 beat = 离线」不变量测试。
- **共享 fixture**：`tests/helpers.mjs::registerActive` + 各契约自带 `setSelfRaw/ageBeat/seedSelf/plant` 全部改写两键。
- **面向用户输出**：`tests/{server-outputs,messages-bilingual,mcp-server,integration-two-sessions}` —— 锁行 state 值域、在线路径。

## 验证

- 每阶段 `cd plugins/intercom && bun test tests/`（基线 526 绿）跑全绿才提交。
- 二态/复用不变量新增针对性断言：① 本机活 PID + beat 陈旧 → `DEAD`（旧为 AMBIGUOUS）；② 别名复用后 `aliases` HASH 同名只一字段、version 递增、旧 holder 锁不被新版本误判活；③ status 并入 self 后 setStatus 不动 beat、GC 随 self 清。
- 真机端到端：`list`（在线同伴 + 锁存活态二态）、`find-session`（两组展示）、跨机（beat_ts 服务端时钟仍可比）。
- 收尾派独立对抗 subagent 复审（语义正确性 + 无残留三态/旧键/LOCK_HOLD_TTL）。

## 已知取舍（已认账）

- 锁回收随存活窗口（~45s）而非 1800s——但 idle-but-alive 持有者仍 beat → 在线 → 不被回收；只有 server 真死才 ~45s 后回收，符合「能协调才配持锁」。
- 删 AMBIGUOUS 后 `--idle` 过滤失去对应态（find-session）——删除该 flag。
- 保留 PID 快路径＝保留对 `~/.claude/sessions` 未文档化格式的依赖（用户选定，换本机崩溃即时判死）。
