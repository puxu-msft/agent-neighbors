# 别名接管（takeover）设计

> **状态：已实现（见 [`ARCHITECTURE.md` §6a](../../ARCHITECTURE.md)）。** 经一次设计研讨 + 两轮三路对抗审查 + 一致性审计定稿,并按 7 阶段 TDD 实施落地（`bde024d`…，全程对抗复审）。**与已实现行为冲突时以 ARCHITECTURE 为准**;本文保留为设计溯源（当时的取舍/审查决策）。审查改了哪些见 §11。

## 1. 动机

worker 会话崩溃/离线后:① 发往它别名的**未来**消息变黑洞(「离线也入队」→ 消息积在死会话 sid 信箱,永不被读、最终 GC);② 没法让另一个活会话「顶上」那名字继续接活。**takeover** 补这洞:把一个**离线持有**的别名重指到一个活会话,使未来投递路由到它。典型用途:工作队列恢复、角色连续性。

## 2. 核心模型

- **1 sid : N alias(追加式)**:takeover 给目标会话**追加**一个名、不替换其原名。每个活跃会话恒持 ≥1 名(§5 不变量)。
- **`names` = 独立 per-sid HASH `session:self:<sid>:names`**:field=别名 → `{acquired_ts, source, by, version}`。`version`=获取该名时 `aliases` 中该名的版本(供 §5 CAS 重申读「expected」);`source` 见下「自见名带来源」。`names` 充当 **sid→names 反向索引**(`send(from=)` 校验、resume 重申 O(1) `HEXISTS`/`HGETALL`)。
- **主名**:self 主记录保留单 `alias` 字段 = **主名**(路由展示 + `from` 默认锚点;初值=`system` 系统分配名)。**会话可经 `status` 主动设主名为自己持有的任一名(§3.4)**;takeover 获取的名为**副名**、不自动转正,但可经 status 转正。resume 归零补新名 / 主名被夺则更新主名(择一转正,§5)。names HASH 是**含主名在内**的全量名集。
- **两个真值源、各司其职**:① `aliases` HASH(name→{sid,version}) = **路由 + 当前归属 + 版本**的权威(`sidForAlias` 解析、takeover/重申 CAS 据 version 判);② self `names` HASH = **活会话自己的名册 + 每名元数据**(presence 展示、from 校验、resume 重申快照、自见来源)。
- **收编同步、无推迟(审查 C1 修复)**:names HASH 与单会话所有权的 self 主记录是分开的键,故可被 takeover 原子 `HSET` 单字段写、不与 B 的 status/beat RMW 抢。`takeover(X, to=B)` 在 **MCP 调用内同步** `HSET` `X → {acquired_ts:now, source, by, version}` 到 `to` 的 names HASH + 改 aliases HASH(原子,无论 to=自己/第三方)→ B 的 presence/路由**即时**见 X。丢名者(离线 A)HASH 里残留的 X 字段在其 **resume 时由 A 自己 `HDEL`**(CAS 重申失败即移除);A 离线期不入 presence,残留不可见。`presence`/from 校验/resume 均读此 HASH。
- **自见名带来源(用户要求)**:会话查看自己的名时,每个名附 `acquired_ts`(获取时刻)+ `source` 三态——`system`(SessionStart/resume 系统分配,`by`=自己、`source` 由 claim 路径写)/ `taken`(自己 `takeover(to=自己)` 主动获取,`by`==自己)/ `transferred`(他人 `takeover(to=我)` 主动转移,`by`=发起者 sid)。与族谱(§3.3)一致——族谱是全量历史,names HASH 是当前持有者的自见快照。
- **仅重路由、零迁移**:takeover 只改别名认领指向。过去消息留老 sid 信箱、`query(as=old_sid)` 读(§4)。内部一切仍按 **sid** 键控;`from_sid` 恒真实 sid。

> **取舍**:刻意不重启「按别名键控信箱」(被根除的正确性洞,ARCHITECTURE §5.3)。零迁移使迁移原子性、房间游标碰撞、死信、丢上下文不出现。

## 3. 接口

### 3.1 `takeover(alias, to, force=false)`

把 `alias` 认领重指到会话 `to`。

- **参数**:`alias`、`to`(身份归一到 sid,可自己/第三方)、`force`(越过启动宽限)。
- **前置(两道硬门)**:
  1. `alias` 持有者 **offline**(`aliveStateBySid===DEAD`)。默认须**过 60s `CLAIM_GRACE_MS`**;**`force=true` 越宽限**(force 亦越 §7 持名上限)。**裁定:抖动即死亡信号、死亡即允许抢占——这是被接受的正常语义**,force 无额外门、无冷却;唯一约束=族谱审计(§3.3 `by`)。
  2. `to` 必须解析到**在线**会话(否则把名指向死 sid = 又造黑洞)。TOCTOU(`to` 在 resolve 后即死)容忍,由下次 GC/takeover 自愈。
- **效果(原子,单 EVAL)**:`preempt`——`aliases` 里 `alias` 改指 `to`、`version++`,**同 EVAL 内 RPUSH 族谱** `{version, sid:to, ts, by}`(§3.3);并同步 `HSET` `to` 的 names HASH `alias → {acquired_ts:ts, source, by, version}`(source:自己发起→`taken` / 他人发起→`transferred`;`system` 由 claim 路径写、非此处)。
- **单发不循环**:CAS miss → 重读 + 重判前置,新持有者已在线则**报错**(不 loop-until-win,防 ping-pong);字段已被 GC 清(absent)→ 退化 `claimIfAbsent`。
- **self-takeover no-op**:`to`==当前持有者 → 直接返回,不 preempt、不写族谱(防 version/审计噪声)。
- **授权**:任意同伴发起、`to` 任意;全程族谱审计。

### 3.2 `send` 新增可选 `from`

- **校验 O(1)**:`from` 必须 ∈ 调用者 `names`(`HEXISTS`)。非自有 → 报错(只能在已验证自有的身份里挑,无法冒充)。
- **默认值**:`reply_to` 在场且未给 → **X** = 被回复消息 `.to`;**定位不到、或 X 不在 caller `names`(旧信在 old_sid 信箱经 `as=` 读 / X 已讨回)→ 回退主名**(§2,不报错、不产外来 from)。否则 → 主名。
- `from` 仅展示;`from_sid` 恒真实 sid → self-skip 完整。

### 3.3 族谱 / 审计（= 历史记录，强制）

别名 version→sid 历史存**独立 per-alias 历史键**(`aliases:hist:<name>`,append-only),**在 preempt(takeover)/claim(系统分配)同一 EVAL 内 RPUSH** `{version, sid, ts, by}`(原子,审查决定)。**claim 路径**(`registerSession`/`pickAndClaimAlias`,SessionStart 或 resume 补名)既写族谱根 `{version:1, sid:自己, ts, by:自己}`,也 `HSET` names HASH 字段(`source:system`);**takeover 路径**走 preempt 写 `taken`/`transferred`。

- **`by` = 服务器注入的发起者 `from_sid`(G1,强制;现 `PREEMPT_LUA` 未含 `by`,是必补的真值)**——这就是「审计」=用户要求的「历史记录」,§10 据此问责。
- **持久(用户裁定)**:族谱**独立于别名/会话生命周期**——别名被 GC 为「无人持有」后**族谱仍保留**(作持久 provenance,占空间小、值得)。**唯一硬上限 = LTRIM 200**(防单名刷顶);**不随别名/会话 GC 删**,时间 GC 可调(默认保留)。注:族谱只记「谁何时持过该名」;实际旧**消息**可读性另受 §4 的 30 天会话断崖约束——**二者解耦**。
- **拓扑**:多键(单例 `aliases` + per-name 历史键)原子 EVAL **直接可行**——用户确认部署**恒单节点 Redis**,无 Cluster CROSSSLOT 顾虑(无需 hash-tag)。

### 3.4 `status` 新增可选 `primary`（设主名）

会话可在 `status` 调用里**设主名**:`primary` = 调用者 `names` 中的某个名(`HEXISTS` 校验,非自有→报错)→ 把 self 主记录 `alias` 设为它。改路由展示 + `from` 默认锚点;**不动 names 元数据**(`source`=获取来源,与是否主名正交——把 `taken`/`transferred` 的名设为主名,其 source 不变)。与 `status_text` 同写 self 主记录(原子)。省略 `primary` 则只更新状态文本、主名不变。

## 4. 过去消息（30 天断崖）

takeover 不搬。`query(as=old_sid)` 读旧**消息**,old_sid 从 §3.3 族谱查得(族谱持久)。**消息有 30 天硬断崖**(与族谱解耦):`gcDeadSessions` 逾保留期清老 sid 的 self+inbox 后,`query(as=old_sid)` 返 null、旧消息消失(族谱条目仍在、但指向已空)。读旧**消息**须在窗口内;查「谁持过该名」不受此限。

## 5. 身份不变量、resume、讨回（CAS-不涨版，防脑裂）

**不变量:活跃会话恒持 ≥1 名。** 丢名者必离线 → 永不会有在线会话被弄成无名,补名总在 resume。

**resume(同 sid)** `registerSession` 改为(读自己 `names` HASH 逐名处理):

1. **逐名「重申不涨版」CAS**(审查 C2 修复;与 §3.1 preempt 的 `version++` 刻意相反):新 Lua = `若 aliases 字段存在 ∧ version==expected ∧ sid==自己 → 仅刷 claimed_ts、不 version++、不写族谱;否则失败`。**`expected` 取自自己 `names` HASH 该名的 `version` 字段(§2)、绝不现读 aliases**(现读 + preempt 之间被夺会让你 CAS 命中偷回 = 脑裂)。**绝不用现 `claimAlias` 同-sid 快路径**(那是「读」非 CAS)。
2. CAS 成功 → 保留;失败(已被夺)→ 从自己 `names` HASH `HDEL`、记「被谁夺」。
3. 剩 ≥1 → 保留(主名若被夺,从幸存名里择一转正);归零 → 经 claim 路径**分配新名**(写 names `source:system` + 族谱根、更新主名)+ **通知 A 本人**(哪些名被夺、被谁夺)。

**讨回 `request-return`**:**持有者 DEAD → A 一定能抢回**(定义上即 `takeover(X, to=A)`,复用谓词,零新机制、无死锁);**持有者 ONLINE → 必须持有者主动 `release` 送出**(同意门)。单发不循环。

## 6. 代码面映射（触及至少六面）

- 🔧 **self 形态**:self 主记录保留单 `alias` 字段(=主名,§2);**另立** `names` HASH 键 `session:self:<sid>:names`(field=名 → `{acquired_ts, source, by, version}`)。`register`/`readSelf`/`writeSelf` 随改(读写主名 + 初次 claim 写 names/族谱);`listFresh` 返回主名 + 存活,presence 另读各在线 sid 的 names HASH。
- 🔧 **names HASH 写者**:claim(SessionStart/resume 补名,`source:system`)、takeover(`HSET`,任何 to,`taken`/`transferred`)、resume(`HDEL` 失效名);**无 beat 收编、无推迟**。
- 🔧 **presence**:`onlineAliases()` 枚举在线会话 `names`(每名一条);`list` **按 sid 折叠**(同会话 N 名归一行/标注,否则 peer 当 N 个 worker)。
- 🔧 **别名键控存活(审查)**:`heartbeat.mjs::aliveState(alias)`/`lastBeatMs(alias)` 现按别名聚合 self 记录 → 接管名永查成 DEAD(重蹈已修旧 bug)→ 改走 `sidForAlias→sid→aliveStateBySid`。
- 🔧 **`alias-claim`/`AliasStore`**:takeover 谓词(offline + force 越宽限)、单发不循环、`to` 在线门、self-takeover no-op;**`preempt` 重写为「与族谱 RPUSH + names `HSET` 同 EVAL 原子 + 写 `by`」**;**claim 路径亦写族谱根 + names(system)**;**新增「重申不涨版」Lua**(§5)。
- 🔧 **resume**:`identity.mjs::registerSession` 改 CAS-不涨版重申 + 区分被夺/正常回收 → 通知 A + 主名转正/补名。
- 🔧 **新接口/改接口**:`takeover`、`send.from`、`status.primary`(设主名)、`request-return`/`release`。
- ✅ **不受影响**:`<online>/<count>`(按 sid 计数);self-skip(`from_sid`);death-GC 按 sid 清(死会话 N 名由 `gcAliasClaims` 逐字段独立回收)。
- ⚠️ **房间成员展示 gap**:`list_room_members` 经 `aliasForSession`(sid→主名)→ 接管名不在房间成员里显示,只显主名(presence-可见性在房间面部分未达,已知 gap)。

## 7. 已定细则（裁决）

- **持名上限**:**不用 force 时帽 4**、超则拒绝(「先释放一个 / 或用 force」);**用 force 无上限**(force 既越宽限亦越名集上限——大规模主管显式 force、自担 resume 的 O(names) CAS 扇出成本)。**绝不驱逐**(会重造黑洞)。
- **persona 提示**:names HASH 已在 call 内同步更新(§2),故 wake **仅为认知**——接管时经独立已验证的 `send(wake:true)` 告诉 B「你现持有 X(接管自 A)」,免其收到发给 X 的信困惑;`personaBlock`/自见视图枚举全 `names`(每名附 `acquired_ts` + `source`,§2)。注:新投递契约 at-most-once 下该 wake 注入可能偶尔少一次,但**无碍**——names HASH 已同步生效、通知消息仍留 B inbox 可 query,wake 本就只作认知。
- **族谱有界**:见 §3.3(**LTRIM 200;持久,与消息 30 天断崖解耦**)。
- **对端通知**:**只通知 A 本人**(resume 时告知被夺名 + 发起者),**不向项目室/任何其他人广播**;A 可主动 `query`/查族谱后自行重联其通信对象。
- **讨回**:见 §5(死则可抢回 / 活则需主动送出)。

**无悬而未决项**:Redis 恒单节点(用户确认),§3.3 多键原子 EVAL 直接可行。

## 8. 非目标

不做消息迁移、不做按别名键控信箱、不做并发竞争消费队列;不改 `from_sid`/self-skip/房间计数的 sid 基础语义;不做对端广播通知、不做地址层别名转发(resumed-A 自行重联)。

## 9. 协调约束

**前置已清(2026-06-25,经 crimson-bear 核准)**:统一投递游标重构已全部落地(`3e4868f` claim-then-emit,至 `6a00075`、562 测试绿)。三点确认:① **§4 的 `query(as=old_sid)` 离线消息恢复不受 at-most-once 翻转影响**——离线会话无投递面在跑 → 消息恒留 `inbox:new`、永不 claim;即便 claim-then-emit-fail 也只少注入一次活上下文、存储层不丢(new∪cur / room 流仍 query 得到);② `gc.mjs`(其改单游标 read/write/delete)与 `intercom-server.impl.mjs`(其加 list 待处理块)已稳定,takeover 的 `gcAliasClaims` 族谱回收 + 工具注册与之**不碰、可叠加**;③ `members()`/`memberCount()` 签名零改动。

零迁移使 takeover 不碰 inbox/房间游标/投递。根层动 `session.mjs`(主名 + 另立 names HASH)/`sessions.mjs`(presence)/`identity.mjs`(resume + claim 写 names/族谱)/`alias-claim`+`AliasStore`(谓词+族谱+重申 Lua)/`heartbeat.mjs`(别名存活)/`intercom-server.impl.mjs`(工具注册,与 list 区块不碰、叠加)。

## 10. 安全性（如实声明）

**takeover 授予发起者(或其 `to`)对该别名所有未来 p2p 私信的重路由+截获**——任意同伴可把离线 A 的名指向自己,A 的通信对象今后发给该名的私信**直接进接管者信箱、从不进 A 的信箱**。这是 intercept-future(新增 MITM),区别于「`query(as=)` 读已落库旧信」的 read-past。**裁定:信任仓库模型下接受,以族谱审计(`by` + version→sid)问责。** 通知面:**仅 A 本人在 resume 时被告知(被夺名 + 发起者)**;对端不被广播(用户裁定),A 自行重联。抖动即死亡即可抢占,亦为接受语义。

## 11. 对抗审查改了什么（两轮 + 一致性审计，溯源）

**第一轮**(架构/并发/语义):self 由「单主名」→「主名 + 名集」(消解反向索引);谓词「纯 offline」→「默认宽限 + force」;resume「读式」→「CAS 重申」;族谱 append → 与 preempt 同 EVAL 原子 + 独立有界历史键;`to` 在线门升硬前置;补 heartbeat 别名存活 sid 化、list 按 sid 折叠、reply-default-X 回退、takeover 单发;安全性如实声明 intercept-future;接受 30 天断崖。

**第二轮**(硬化自身的回归):① `names` 收编「无处跑」→ **独立 per-sid HASH(field=名→`{acquired_ts,source,by,version}`)、takeover call 内同步 `HSET`**(无 beat 收编、无推迟;丢名者仅在自己 resume 时 `HDEL` 失效名);② CAS 重申每次涨版污染审计 → **「重申不涨版」Lua + `expected` 取自己 names HASH 的 `version`(防 TOCTOU 偷回)**;③ force 是戏法 → **裁定接受「抖动=死亡=可抢占」、无冷却,唯靠族谱**;④ B 被指派名 → 接管 call 内同步 `HSET` 已更新其 names HASH,`wake` 仅作认知通知 + persona 枚举 names;⑤ **`by` 审计字段是空气 → G1 强制补**(server 注入 `from_sid`,§10 据此问责);⑥ 持名上限:**无 force=4 / force 无上限**;⑦ 讨回:死可抢回/活需主动送出;⑧ 对端仅通知 A 本人、不广播;⑨ self-takeover no-op;⑩ 族谱**持久**(独立别名/会话生命周期、别名 GC 后仍留)、LTRIM 200 硬顶、**与消息 30 天断崖解耦**;⑪ 多键 EVAL 须单节点/hash-tag。

**一致性审计**:names 全量改 HASH(扫清 `names[]`/`SADD`/`SET`/`BEAT_LUA` 残留);**names 元数据加 `version`**(补 §5 CAS 重申的 `expected` 来源);**定义「主名」**=self 主记录单 `alias` 字段(路由/展示/`from` 默认,takeover 副名不转正,resume 归零补名/被夺则择一转正);**明确 `system` source 由 claim 路径写**(非 takeover)、claim 亦写族谱根 + names HASH;**§7 族谱界**改「LTRIM 200 持久、与 30 天解耦」(原误写「30 天」)。
