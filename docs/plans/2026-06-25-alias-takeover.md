# 别名接管（takeover）实施计划

## Context

设计已定稿于 [docs/archive/specs/2026-06-25-alias-takeover-design.md](../../src/neighbors/docs/archive/specs/2026-06-25-alias-takeover-design.md)（经一次研讨 + 两轮三路对抗审查 + 一致性审计 + 逐条裁决，无未决项）。**本文件是把该 spec 落成可执行的分阶段 TDD 计划**——spec 是「为什么/语义」，本计划是「按什么顺序、改哪些函数、怎么测」。前置已清：crimson-bear 的统一投递游标重构已落地（`3e4868f`，562 绿），经其核准 §4 query 恢复不受 at-most-once 影响、`gc.mjs`/`intercom-server.impl.mjs` 稳定可叠加、`members()` 零改动（spec §9）。

**目标能力**：一个活会话能 `takeover(alias, to, force)` 一个**离线持有**的别名，使**未来**投递重路由到 `to`（零迁移；过去消息留老 sid、`query(as=old_sid)` 读）。底层模型：1 sid:N alias（self 另立 names HASH）、主名概念、version→sid 持久族谱（=审计）。

**关键事实（来自代码勘探）**：
- AliasStore 是单 HASH `${prefix}aliases`，field=名→`{version,sid,claimed_ts}`；`preempt`/`releaseIfVersion` 是单键 EVAL（[alias.mjs:23-46](../../src/neighbors/plugins/intercom/lib/storage/redis/alias.mjs)）。族谱历史键、reaffirm-no-bump 均**净新增**。
- self 主记录是单 `alias`+`version`；`session:self:<sid>:names` 子键会被 `selfSidFromKey` 的 `:` 规则**自动排除**出 `listFresh` SCAN（与 `:beat` 同待遇，[session.mjs:43-46](../../src/neighbors/plugins/intercom/lib/storage/redis/session.mjs)）——免费的结构隔离。
- 一对一假设站点：`aliasForSession`、`registerSession` 单 alias 线、`resolveIdentity`②、`onlineAliases`、`heartbeat.aliveState(alias)`/`lastBeatMs(alias)`。已 sid 化/容忍 N 名的：`aliveStateBySid`、`isClaimReclaimable`（逐 field）、`gcAliasClaims`、`gcDeadSessions`。
- Redis **恒单节点**（用户确认）→ 多键原子 EVAL（aliases + hist 键）直接可行。

## 前置：协调（动手前必做）

共享工作树、多会话并发。本实施动核心身份文件（`session.mjs`/`sessions.mjs`/`identity.mjs`/`alias-claim.mjs`/`AliasStore`/`heartbeat.mjs`/`intercom-server.impl.mjs`）。开工前 `status` 设任务区域 + `send` broadcast 预告将碰这些文件、确认零重叠（crimson-bear 已完工、那两个共享文件可叠加，但仍预告）。每阶段落绿即按 pathspec 提交（conventional commits）。

## 分阶段（每阶段独立落绿 + 可提交；顺序即依赖）

### Phase 1 — 存储原语（AliasStore 族谱 + reaffirm；SessionStore names HASH）。无行为变更
- **AliasStore**（[alias.mjs](../../src/neighbors/plugins/intercom/lib/storage/redis/alias.mjs)）：
  - `histKey(name)=${prefix}aliases:hist:<name>`。
  - 重写 `PREEMPT_LUA` 为**多键**（`KEYS=[aliases, hist]`）：HSET 后 `RPUSH hist {version:nv,sid,ts,by}` + `LTRIM hist -200 -1`，同 EVAL 原子。新方法 `preemptWithHistory(name, expectedVersion, {sid, claimed_ts, by})`。
  - 扩 `claimIfAbsent` → 成功时同 EVAL `RPUSH hist {version:1,sid,ts,by}`（族谱根）。
  - 新 `REAFFIRM_LUA` + `reaffirm(name, expectedVersion, {sid, claimed_ts})`：`HGET，若存在∧version==expected∧sid==自己→仅改 claimed_ts、不 version++、不 RPUSH，返回 version；否则 -1→null`。
  - `listHistory(name)`→`LRANGE hist 0 -1` 解析（供审计/query）。
- **SessionStore**（[session.mjs](../../src/neighbors/plugins/intercom/lib/storage/redis/session.mjs)）：`namesKey(sid)=${prefix}session:self:<sid>:names`；`setName(sid,name,meta)`=HSET、`delName`=HDEL、`getNames(sid)`=HGETALL 解析、`hasName(sid,name)`=HEXISTS。`purgeSelf` 加 `del(namesKey)`。
- **测试**：新 `tests/contract/redis-alias-history.test.mjs`（仿 [redis-self-liveness.test.mjs](../../src/neighbors/plugins/intercom/tests/contract/redis-self-liveness.test.mjs) + [redis-lock-atomic.test.mjs](../../src/neighbors/plugins/intercom/tests/contract/redis-lock-atomic.test.mjs) 的 `Promise.all` 单赢家）：preempt+history 同 EVAL 原子、reaffirm 不涨版且 CAS 守卫、LTRIM 200 封顶、并发恰一成功。SessionStore names 方法单测、purgeSelf 删 names 键。

### Phase 2 — claim 写 names + 族谱根（每会话主名进自己 names HASH）。仍 1:1
- [alias-claim.mjs](../../src/neighbors/plugins/intercom/lib/alias-claim.mjs) `claimAlias` / [identity.mjs](../../src/neighbors/plugins/intercom/lib/identity.mjs) `registerSession`：新 claim 成功 → 已含族谱根（Phase 1），再 `setName(sid, alias, {acquired_ts, source:'system', by:sid, version})`。
- **测试**（仿 [identity.test.mjs](../../src/neighbors/plugins/intercom/tests/identity.test.mjs)）：register/resume 后 `getNames(sid)` 含主名且 `source:system`；族谱根存在。

### Phase 3 — takeover 核心（谓词 + 工具 + 路由）。MVP
- 新 `lib/takeover.mjs`（或并入 alias-claim）：`takeoverAlias(alias, toSid, {force, by})`——读 holder；谓词 `aliveStateBySid(holder)==='DEAD'`（默认还须过 `CLAIM_GRACE_MS`，`force` 越宽限）；`to` 在线门（`aliveStateBySid(toSid)==='ONLINE'`）；**self-takeover no-op**（`to`==holder）；**单发不循环**：`preemptWithHistory(alias, curVersion, {sid:toSid, by})`，CAS miss→重读+重判，新 holder 在线则报错，absent→`claimIfAbsent`；成功后 `setName(toSid, alias, {acquired_ts, source: by===toSid?'taken':'transferred', by, version:nv})`。
- [intercom-server.impl.mjs](../../src/neighbors/plugins/intercom/mcp/intercom-server.impl.mjs)：加 `handlers.takeover`（键=工具真值源，[:184-186](../../src/neighbors/plugins/intercom/mcp/intercom-server.impl.mjs)）+ `registerTool('takeover', {alias:identityField, to:identityField, force:z.boolean().optional()}, wrapper)`（仿 send/lock 注册块 :424-445）。`by`=`sessionId()`（服务器注入，绝不信模型）。
- wake-on-takeover：best-effort `sendMessage({from, fromSid:sid, to:toAlias, body:takeoverNotice(...), wake:true})`（精确复用 lock release/handoff 先例 [:133/:152](../../src/neighbors/plugins/intercom/mcp/intercom-server.impl.mjs)，try/catch 吞）。
- [messages.mjs](../../src/neighbors/plugins/intercom/lib/messages.mjs)：`descTakeover()` + 回执 + 报错（holder 在线/不存在、to 离线、超上限）。
- **测试**（仿 [mcp-server.test.mjs](../../src/neighbors/plugins/intercom/tests/mcp-server.test.mjs) 用 `registerActive`+`seedSelfWithBeat` 造在线/DEAD）：takeover 离线 holder→aliases 改指 toSid、target names HASH 得该名（taken/transferred）、族谱追加；holder 在线→拒；to 离线→拒；self no-op；并发单赢家；`send(to=被接管名)` 现路由到 toSid。

### Phase 4 — resume 1:N（CAS 重申 + 主名转正 + 通知）
- `registerSession` resume 分支：`getNames(sid)` 逐名 `reaffirm(name, meta.version, {sid})`；失败→`delName` + 收「被夺(by)」；主名(self.alias)在失败集→从幸存名择一 `writeSelf` 转正；幸存归零→`pickAndClaimAlias` 补新名（写 names system + 族谱根 + 更新主名）+ **通知 A 本人**（被夺名 + 发起者，经 resume 注入/`send`）。
- **测试**：被夺名 resume 后从 names `HDEL`、幸存保留；主名被夺→幸存转正；全失→新名 + 通知。

### Phase 5 — presence / heartbeat / list 1:N
- [sessions.mjs](../../src/neighbors/plugins/intercom/lib/sessions.mjs) `onlineAliases`：每在线 `listFresh` 行(sid)→`getNames(sid)` 展开**每名一条** `{alias, sid}`（含接管名）。
- [heartbeat.mjs](../../src/neighbors/plugins/intercom/lib/heartbeat.mjs) `aliveState(alias)`/`lastBeatMs(alias)`：改走 `sidForAlias(alias)→sid→aliveStateBySid/lastBeatBySid`（消除别名聚合旧 bug）。
- list handler：**按 sid 折叠**（同会话 N 名归一行/标注副名），否则 peer 当 N 个 worker。
- **测试**（仿 [sessions.test.mjs](../../src/neighbors/plugins/intercom/tests/sessions.test.mjs)/[heartbeat.test.mjs](../../src/neighbors/plugins/intercom/tests/heartbeat.test.mjs)）：一 sid 两名都现于 onlineAliases；`aliveState(接管名)` ONLINE；list 折叠。

### Phase 6 — send.from + status.primary + request-return + 上限 + 审计
- **send.from**：[send-core.mjs](../../src/neighbors/plugins/intercom/lib/send-core.mjs) 或 `handlers.send`（[:187-192](../../src/neighbors/plugins/intercom/mcp/intercom-server.impl.mjs)，`...a` 后覆盖 `from` 处）：若给 `a.from` → `hasName(sid, a.from)` 校验（非自有报错）；reply 未给则默认被回复消息 `.to`、定位不到/非自有→回退主名。`from_sid` 恒 sid 不变。
- **status.primary**：`status` schema 加 `primary`；handler 校验 `hasName(sid, primary)` → `writeSelf`/`setPrimary` 设 self.alias=primary（与 status_text 同写 self 主记录）。
- **request-return / release**：holder DEAD→等价 `takeover(X, to=A)`（复用 Phase 3）；holder ONLINE→新 `handlers.release(alias)`（持有者 `delName`+`releaseIfVersion` 主动送出，同意门）。单发不循环。
- **持名上限**：takeover 若 `!force && getNames(toSid) 大小 >= 4` → 拒（spec §7：无 force=4/force 无上限）。可加 userConfig 旋钮 `TAKEOVER_NAME_CAP`（[plugin.json](../../src/neighbors/plugins/intercom/.claude-plugin/plugin.json) userConfig + [.mcp.json](../../src/neighbors/plugins/intercom/.mcp.json) env + [config.mjs](../../src/neighbors/plugins/intercom/lib/config.mjs) `intOption`），默认 4。
- **审计 query**：`query(as=old_sid)` 已读旧消息（不变）；按需暴露 `listHistory(name)`（谁何时持过）。
- **测试**：from 非自有报错 + reply 默认/回退；primary 设/校验；release 同意门 + 死者抢回；超上限拒 + force 越限。

### Phase 7 — 端到端 + 文档回写
- 全链路集成测试：A 离线→B `takeover`→`send(to=X)` 进 B→A `resume` 改名+通知+讨回→族谱可查。
- **回写活文档**（CLAUDE.md 纪律）：[ARCHITECTURE.md](../../src/neighbors/docs/ARCHITECTURE.md) §5/§6/§11 增 1:N alias/names HASH/takeover/族谱；CHANGELOG；把 spec 头 banner 由「未实现」改「已实现（见 ARCHITECTURE §X）」并按归档流程注解。

## 复用（不要新造）
- 原子单赢家证明：`Promise.all([...]).filter(ok).length===1`（[alias-claim.test.mjs:107-150](../../src/neighbors/plugins/intercom/tests/alias-claim.test.mjs)）。
- 在线/DEAD 造法：`registerActive` / `seedSelfWithBeat` / `seedBeatKey(sid, Date.now()-3600_000)` / `registerRaw(sid,_,deadPid)`（[helpers.mjs](../../src/neighbors/plugins/intercom/tests/helpers.mjs)）。
- wake 先例：lock release/handoff 的 `sendMessage(...,wake:true)` try/catch（impl :133/:152）。
- 谓词：`aliveStateBySid`（[heartbeat.mjs:42](../../src/neighbors/plugins/intercom/lib/heartbeat.mjs)）、`isClaimReclaimable`（[alias-claim.mjs:25](../../src/neighbors/plugins/intercom/lib/alias-claim.mjs)，takeover 走 force-aware 变体）。
- 多键 EVAL 形：`c.eval(SCRIPT, {keys:[...], arguments:[...所有 String]})`（alias.mjs / session.mjs REGISTER_LUA 双键先例）。

## 验证
- 单测/契约/handler：`cd plugins/intercom && bun test`（无 Redis 时整套 SKIP 仍绿；契约测试需 Redis）。逐 phase 跑相关文件。
- 手动 MCP 烟测：双会话（设不同 `CLAUDE_CODE_SESSION_ID`）→ 造一离线 → `takeover` → `list`/`query` 看路由与族谱。**写 Redis 的手动探测设独立测试 namespace 并事后清**（`CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE=test-…`），勿污染真 ns。
- MCP 工具改完同会话不生效（server 启动时载码）——dogfood 须重载会话。

## 风险/备注
- **无数据迁移**：names HASH / hist 键均净新增；既有会话下次 claim/register 自然填充，无回填。
- **族谱持久**：gc 不碰 hist 键（spec §3.3）；仅 `purgeSelf` 随死会话删其 names HASH 键。
- §7 仍开放小项（讨回超时、persona 提示文案、对端通知措辞）施工时定，不阻塞主链。
- 每阶段对抗复审（项目纪律）：实现自己在主线做，随时拉 subagent 核验 Lua 原子性/CAS/并发。
