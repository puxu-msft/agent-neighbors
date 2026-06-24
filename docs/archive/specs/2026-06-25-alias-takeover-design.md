# 别名接管（takeover）设计

> **状态：设计稿 · 未实现（待施工）。** 经一次设计研讨 + 三路对抗审查(2026-06-25)硬化的定稿。**与已实现行为冲突时以 [`ARCHITECTURE.md`](../../ARCHITECTURE.md) 为准**;实现落地后本文转为时点快照(加现状注解)。审查改了哪些见 §11。

## 1. 动机

worker 会话崩溃/离线后:① 发往它别名的**未来**消息变黑洞(「离线也入队」→ 消息积在死会话 sid 信箱,永不被读、最终 GC);② 没法让另一个活会话「顶上」那名字继续接活。**takeover** 补这洞:把一个**离线持有**的别名重指到一个活会话,使未来投递路由到它。典型用途:工作队列恢复、角色连续性。

## 2. 核心模型

- **1 sid : N alias(追加式,self 存名集)**:会话的 self 记录持有一个**名集 `names[]`**(审查决定:存储迁移,self 即权威名集);takeover 给目标会话**追加**一个名,不替换其原名。每个活跃会话恒持 ≥1 名(§5 不变量)。`names[]` 同时充当 **sid→names 反向索引**(`send(from=)` 校验、resume 重申均 O(1) 读自己 self,无需全表扫描)。
- **仅重路由、零迁移**:takeover **只改别名认领指向**(`aliases` map 中 name→sid)使未来 `send(to=alias)` 解析到新持有者。**不搬任何历史数据**——过去消息留老 sid 信箱,靠 `query(as=old_sid)` 读(§4)。
- **两个真值源、各司其职**:① `aliases` HASH(name→{sid,version}) = **路由 + 当前归属**的权威(`sidForAlias` 解析、takeover 据此判当前持有者);② self `names[]` = **活会话自己的名册**(presence 展示、from 校验、resume 重申)。一致性:活会话在每次 beat/活动时**从 `aliases` HASH 把 sid==自己 的名同步进自己 `names[]`**(self 记录单会话所有权,第三方 takeover 只改 HASH,目标会话自行收编 X)。**presence 只枚举在线会话的 `names[]`**——离线会话不显示,故离线 A 名册里残留的已被夺名不影响 presence;短暂窗口内 X 已路由到 B 但 B 的 presence 尚未收编 X(可接受:路由即时生效,presence 随后追平)。
- 内部一切仍按 **sid** 键控(信箱/游标/状态/锁不变);`from_sid` 恒真实 sid。

> **取舍**:刻意**不**重新启用「按别名键控信箱」(被根除的正确性洞,ARCHITECTURE §5.3)。零迁移使迁移原子性、房间游标碰撞、死信、丢上下文等问题不出现。

## 3. 接口

### 3.1 `takeover(alias, to, force=false)`

把 `alias` 的认领重指到会话 `to`。

- **参数**:`alias`=要接管的别名;`to`=目标会话(身份,归一到 sid);`force`=是否越过启动宽限。`to` 可以是自己或第三方。
- **前置(两道硬门)**:
  1. `alias` 当前持有者 **offline**(`aliveStateBySid(holder)===DEAD`)。默认还须**过 60s `CLAIM_GRACE_MS`**(审查决定:与默认分配同口径,挡掉夺一个 beat 暂陈旧的健康/bootstrap 会话);**`force=true` 越过宽限**(操作者显式断言「确已死」),仍要求 DEAD。
  2. `to` 必须解析到**在线**会话(`aliveStateBySid(to)===ONLINE`)——审查决定:硬前置,否则把名指给死 sid = 又造黑洞(`resolveIdentity` 会解析死 sid 而不报错)。
- **效果(原子)**:`preempt`——`aliases` 里 `alias` 认领改指 `to`、`version++`,**并在同一 EVAL 内 append `{version, sid:to, ts}` 进该别名的族谱**(§3.3,审查决定:必须与 preempt 同原子,否则丢条目)。`to` 会话随后从 HASH 收编 X 进自己 `names[]`(§2)。
- **单发、不循环**(审查决定,防 ping-pong):CAS miss 时**重读 + 重判前置**,若新持有者已在线则**报错**(不像 `claimAlias` 那样 loop-until-win);若字段已被 GC 清掉(absent)则退化为 `claimIfAbsent`(不误报失败)。
- **授权**:任意同伴可发起、`to` 任意(信任仓库模型);**全程审计**(族谱记 version→sid + 发起者)。
- **caveat(已接受)**:`force` 越过宽限后,理论上能夺一个「刚 claim<60s、bootstrap 中、beat 未写所以显 DEAD」的健康会话的名——这是 `force` 的显式操作者责任;非 force 路径由宽限挡住。脑裂由 §5 的 CAS 重申根除(非靠改名兜底)。

### 3.2 `send` 新增可选 `from`

发送方指定**以自己持有的哪个名**发送。

- **校验 O(1)**:`from` 必须 ∈ 调用者 self `names[]`(读自己 self,无全表扫描)。非自有 → 报错。**不破坏「不信任模型自填 from」**:只能在已验证自有的身份里挑,无法冒充他人。
- **默认值**:
  - `reply_to` 在场且 `from` 未给 → 默认 **X** = 被回复消息的 `.to`。**查找与回退(审查补全)**:在 caller 当前可读的流里定位被回复消息读其 `.to`;**若定位不到、或 X 不在 caller `names[]`**(如旧信在 old_sid 信箱经 `as=` 读、或 X 已被讨回)→ **回退主名**(不报错、不产出外来 from)。
  - 否则 → **主名**。
- **不变**:`from` 仅作展示发送名;`from_sid` 恒真实 sid → self-skip 完整。`from` 是**发送时快照**(可能与事后归属漂移,可接受:`from_sid` 始终诚实)。

### 3.3 历史 / 审计 = 别名族谱（独立 append-only)

别名的 version→sid 历史**不嵌进 HASH 字段**(否则 preempt 变 O(history)、字段无界增长),而是**独立 per-alias 历史键**(append-only,如 `aliases:hist:<name>`),**在 preempt/claim 的同一 EVAL 内 `RPUSH` 追加**`{version, sid, ts, by}`(原子,审查决定)。有界(LTRIM 或 retention 上限,§7)。

- **历史 = 审计,合一**:`query(as=old_sid)` 要的老 sid 从族谱查;发起者(`by`)可追责。

## 4. 过去消息（含 30 天断崖）

takeover **不搬**。老持有者待处理消息留其 sid 信箱,`query(as=old_sid)` 读;old_sid 从 §3.3 族谱查。**审查决定:接受 30 天硬断崖**——`gcDeadSessions` 逾保留期清老 sid 的 self+inbox 后,`query(as=old_sid)` 解析为 null、旧消息消失、族谱条目成悬空指针(不加 refcount/pin)。读旧消息须在保留窗口内完成。

## 5. 身份不变量与 resume（CAS 重申，防脑裂）

**不变量:活跃会话任一时刻持 ≥1 名。** 因 takeover 要求丢名者离线,永不会有在线会话被弄成无名——补名总在 resume 时。

老持有者 **resume(同 sid)** 时,`registerSession` 改为:

1. **逐个 version-CAS 重申** self `names[]` 里的名(审查 CRITICAL 修复:**不能用现 `claimAlias` 同-sid 快路径**——它是「读」非 CAS,与并发 takeover 交错会让 B 和 C 都自认持 X = 脑裂。须 `preempt(name, expectedVersion, {sid:self})` 式重申,且 `writeSelf` **仅在 CAS 确认仍属自己时**才落该名)。
2. CAS 确认仍属自己的名 → 保留;CAS 失败(已被 takeover)→ 从 `names[]` 剔除、记入「被夺」。
3. 若**还剩 ≥1** → 保留,不补新名;若**归零** → 分配新别名 + **通知**(哪些名被夺、被谁夺、可讨回)。

**与 GC 的竞态(已接受)**:GC 可能在 resume 重申前刚释放某名;重申 CAS 失败/字段缺失 → 落入「被夺/补新名」分支,不脏写。

**讨回**:被夺者(已改新名)发起 `request-return`,持有者同意则 `release` 还名(指回原主当前 sid,亦经 takeover 语义)。持有者离线时的兜底见 §7。

## 6. 代码面映射（审查校正：远不止 presence）

审查否掉了原稿「presence 是唯一主重构点」。实际触及**至少六个面**:

- 🔧 **self 记录形态**:`session.mjs` self 记录加 `names[]` 字段;`register`/`readSelf`/`listFresh`/`writeSelf` 随之改(单 `alias` → 名集)。**这是根层迁移、不是分支微调。**
- 🔧 **presence**:`sessions.mjs::onlineAliases()` 改为枚举在线会话 `names[]`(每名一条),`list` **按 sid 折叠**(同会话 N 名归一行/标注「同会话」,审查:否则 peer 把一个会话当 N 个 worker)。
- 🔧 **别名键控存活函数(审查 CRITICAL)**:`heartbeat.mjs::aliveState(alias)`/`lastBeatMs(alias)` 现按别名聚合 self 记录 → 接管名(不在任何 self 主 `alias`)永远查成 DEAD,**重蹈已被 sid 化修掉的旧 bug**。须改走 `sidForAlias(alias)→sid→aliveStateBySid`(或基于 `names[]` 成员判定)。
- 🔧 **`alias-claim` / `AliasStore`**:新增 takeover 谓词(offline + 可选越宽限)、单发不循环、`to` 在线门;`preempt` Lua 重写为**与族谱 append 同 EVAL 原子**(否原「抢占内核已在/near free」之说)。
- 🔧 **resume**:`identity.mjs::registerSession` 改 CAS 重申(§5)+ 区分「被 takeover(可讨回)」vs 正常回收 → 通知。
- 🔧 **新接口**:`takeover(alias,to,force)`、`send` 加 `from`、`request-return`/`release`。
- ✅ **确不受影响**:`<online>/<count>`(按 sid 计数,一 sid N 名仍一成员);self-skip(`from_sid`);death-GC 按 sid 清(死会话其全部名由 `gcAliasClaims` 逐字段独立回收)。
- ⚠️ **房间成员展示**:`list_room_members` 经 `aliasForSession`(sid→单名)→ 接管名不会在房间成员里显示,只显主名(presence-可见性目标在房间面**部分未达**,记为已知 gap)。

## 7. 待定小项（施工时定）

1. **讨回兜底**:原主讨名时持有者已离线 → 超时/自动释放策略。
2. **持名上限**:一个 sid 可累积多少接管名?无界 vs 设帽(self 存名集后全表扫描成本已消,但 `names[]` 仍可能膨胀)。
3. **多名 persona 提示**:接管者 SessionStart/persona 是否告知「你还持有 X」,免得收到发给 X 的消息困惑。
4. **族谱有界策略**:LTRIM 固定条数 vs 时间 retention。
5. **对端通知(审查 MEDIUM)**:是否给**原主的通信对象**发 presence「X 已易手 / A 现名 new-name」——否则 resumed-A 改名后,只知它为 X 的人都够不到它(寻址孤儿)。

## 8. 非目标

- **不**做消息迁移、**不**做按别名键控信箱、**不**做并发竞争消费队列。
- **不**改 `from_sid`/self-skip/房间计数的 sid 基础语义。

## 9. 协调约束

零迁移使 takeover 不碰 inbox/房间游标/投递,与 crimson-bear「统一房间投递游标 + `collectPending`」重构几乎不重叠。但根层动 `session.mjs`(self 名集)/`sessions.mjs`(presence)/`identity.mjs`(resume)/`alias-claim`+`AliasStore`(谓词+族谱 Lua)/`heartbeat.mjs`(别名存活)/`intercom-server.impl.mjs`(工具注册)。施工时 `list` 协调 `intercom-server.impl.mjs`、presence 两处共享文件。

## 10. 安全性（如实声明，审查校正）

**takeover 授予发起者(或其指定 `to`)对该别名所有未来 p2p 私信的重路由+截获能力**——任意同伴可把离线 A 的名指向自己,A 的通信对象今后发给该名的私信**直接进接管者信箱、从不进 A 的信箱**。这与「`query(as=)` 读已落库旧信」是**两种不同权力**:read-past(已有)vs intercept-future(本特性新增的 MITM)。**审查决定:在信任仓库模型下接受,仅以族谱审计(发起者 `by` + version→sid)兜底问责。** 不加同意/限 to=self 等门。

## 11. 对抗审查改了什么（2026-06-25 溯源）

三路对抗审查(架构契合 / 并发原子 / 语义安全)相对初稿的硬化:① self 形态由「单主名」改「存名集」(连带消解反向索引);② takeover 谓词由「纯 offline」改「默认宽限 + `force` 越限」;③ resume 由「读式重申」改「version-CAS 重申」(根除脑裂);④ 族谱 append 由 JS RMW 改「与 preempt 同 EVAL 原子」+ 独立有界历史键;⑤ `to` 在线门由 §7 脚注升为硬前置;⑥ 补 `heartbeat.mjs` 别名存活函数须 sid 化、`list` 按 sid 折叠、reply-default-X 的查找流与回退、takeover 单发不循环;⑦ 安全性如实声明 intercept-future(不再用「query 本就能读」搪塞);⑧ 接受 `query(as=old_sid)` 30 天硬断崖。
