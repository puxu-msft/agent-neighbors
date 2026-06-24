# 别名接管（takeover）设计

> **状态：设计稿 · 未实现（待施工）。** 本文是一次设计研讨的定稿,记录「让一个活会话接管一个离线同伴的别名、使未来投递重路由」的目标模型与接口决策,供后续施工。**与已实现行为冲突时以 [`ARCHITECTURE.md`](../../ARCHITECTURE.md) 为准**;实现落地后本文转为时点快照(加现状注解)。

## 1. 动机

worker 会话崩溃/离线后:① 发往它别名的**未来**消息变成黑洞(我已实现「离线也入队」→ 消息积在死会话 sid 信箱,永不被读、最终 GC);② 没有办法让另一个活会话「顶上」那个名字继续接活。**takeover** 补这个洞:把一个**离线持有**的别名重指到一个活会话,未来投递即路由到它。

典型用途:工作队列恢复(主管把死 worker 的名指给活 worker)、角色连续性(让某个名字始终落在一个在场会话上)。

## 2. 核心模型

- **1 sid : N alias(追加式)**:一个会话可持有 **多个**别名。takeover 给目标会话**追加**一个别名,不替换其原名。每个活跃会话恒持 ≥1 别名(见 §5 不变量)。
- **仅重路由、零迁移**:takeover **只改别名认领的指向**(`aliases` map 中 name→sid),使未来 `send(to=alias)` 解析到新持有者。**不搬任何历史数据**——过去消息留在老 sid 的信箱,靠 `query(as=old_sid)` 读。
- **别名 = 可被指定接管的入站地址**;内部一切仍按 **sid** 键控(信箱/游标/状态/锁不变),`from_sid` 仍是真实会话身份。

> 设计取舍:本模型刻意**不**重新启用「按别名键控信箱」(那是被根除的正确性洞,见 ARCHITECTURE §5.3)。零迁移使得迁移原子性、death-GC 竞态、房间游标碰撞、死信、丢上下文等问题**全部不出现**。

## 3. 接口

### 3.1 `takeover(alias, to)`

把 `alias` 的认领重指到会话 `to`。

- **参数**:`alias`=要接管的别名;`to`=目标会话(sid;或在线同伴别名/`@`前缀,经 `resolveIdentity` 归一到 sid)。`to` 可以是**调用者自己,也可以是第三方**会话。
- **前置**:`alias` 当前持有者 **offline**(`aliveStateBySid(holder)===DEAD`)。**takeover 专属谓词,不套 60s `CLAIM_GRACE_MS`**(宽限只为「默认分配新名」的 claim→writeSelf 活性空窗准备,见 §5;主动接管是显式定向操作,只需 offline)。在线持有者 → 拒绝。
- **效果**:原子 `preempt`——`aliases` map 里 `alias` 的认领改指 `to`,`version++`,并 append `{version, sid:to, ts}` 进该别名的 holders 族谱(§3.3)。**仅此**:今后 `send(to=alias)` 解析到 `to`、进 `to` 的信箱。`to` 保留自己原有别名,追加持有 `alias`。
- **授权**:任意同伴可发起(同仓库可信模型);全程由族谱审计(谁/何时/把谁的名指给谁)。
- **caveat(已接受)**:bypass 宽限后,理论上能抢到一个「刚 claim <60s、bootstrap 中、beat 未写所以显 DEAD」的健康会话的名(窗口 ≤60s 且需同名撞上,极窄);由 resume 改名+通知兜底。

### 3.2 `send` 新增可选 `from`

发送方可指定**以自己持有的哪个别名**发送。

- **校验**:`from` 必须 ∈ 调用者 sid 持有的别名集(`aliases` map 中 sid==调用者 的字段)。非自有 → 报错。**不破坏「不信任模型自填 from」**:只能在已验证自有的身份里挑,无法冒充他人。
- **默认值**:
  - `reply_to` 在场且 `from` 未给 → 默认 **X**,X = 被回复消息的 `.to`(它当初投给的那个别名)。→ 接管者回 X 的信即**以 X 回**,原发送者无缝。
  - 否则(非 reply 或显式不指定)→ **主名**(self 记录的 primary alias)。
- **不变**:`from` 仅作**展示发送名**;内部 `from_sid` 恒为真实 sid → self-skip 完整(选 `from=X` 不会漏跳自己的消息)。

### 3.3 历史 / 审计 = alias map 的版本族谱

别名记录从「只存当前 `{version, sid, claimed_ts}`」扩为**记录每个 version 对应的 sid**(append-only holders 链):`name → { version, sid, claimed_ts, holders:[{version, sid, ts}, …] }`(或并列 history 键;具体 shape 见 §7 待定)。

- **历史 = 审计,合一**:不再单列审计子系统。`query(as=old_sid)` 要的老 sid,从族谱链查得。
- 支撑「按 alias 查历史 owner(时段/sid)」与接管后定位老 sid 读旧消息。

## 4. 过去消息

takeover **不搬**。老持有者的待处理消息留其 sid 信箱,`query(as=old_sid)` 读(老 sid 的 self 记录被 death-GC 前都可解析;窗口有界)。old_sid 从 §3.3 族谱查得。

## 5. 身份不变量与 resume

**不变量:活跃会话任一时刻持有 ≥1 别名。** 因 takeover 要求丢名者离线,**永不会有在线会话被弄成无名**——补名总在 resume 时。

老持有者 **resume(同 sid)** 时,在 `registerSession` 的「名被占→改名」分支上按 1:N 改为:

1. 先 **re-claim 自己族谱里仍属于自己的名**(`aliases` map 中 sid==我 的字段)。
2. 若**还剩 ≥1**(只是部分名被夺)→ 保留,**不补新名**(仍可寻址)。
3. 若**一个都不剩**(最后一个名也被转走)→ **分配一个新别名** + **通知**(告知哪些名被夺、被谁夺、可讨回)。

**讨回**:被夺者(已改新名)可发起 `request-return`,持有者同意则 `release` 还名(回到原主当前 sid)。还名也是一次普通 `takeover` 语义(指回原主 sid)。

## 6. 代码面映射(施工导引)

- ✅ **入站路由近乎免费**:`aliases` HASH 结构本就支持 N 名→1 sid;`sidForAlias` / `send` 解析照走。
- ✅ **抢占内核已在**:`alias-claim.mjs::claimAlias` 的「DEAD+过宽限→`preempt`」即接管内核;新增 **takeover 专属谓词**(offline-only,无宽限)与「指定具体名 + 运行中追加」入口。
- 🔧 **主重构点 = 呈现层**:`sessions.mjs::onlineAliases()` / `list` 现从 **self 记录**(一 sid 一名)派生在线名 → 追加的第二名不显示。改成**也枚举 `aliases` map**(name→sid,join 存活),使接管的名可见/可寻址呈现。
- 🔧 **新接口**:`takeover(alias,to)`;`send` 加 `from`;`request-return`/`release`(讨回)。
- 🔧 **resume**:`identity.mjs::registerSession` 改 1:N(re-claim 幸存名 / 归零补新名)+ 区分「被 takeover(可讨回)」vs「正常回收」→ 通知 + 落族谱。
- 🔧 **存储**:`AliasStore` 别名记录加 holders 族谱(append-only);takeover 谓词。
- ✅ **不受影响**:`<online>/<count>`(按 sid 计数,一 sid N 名仍是一成员)、self-skip(from_sid)、death-GC(按 sid 清,死会话其全部名由 `gcAliasClaims` 各自回收)。

## 7. 待定小项(施工时定,不影响整体形态)

1. **`to` 在线门**:`to` 是否强制解析到**在线**会话?(指给离线 sid = 又造黑洞 → 倾向强制在线。)
2. **三方重指确认**:任意 C 把「A 的离线名」指给「B」(三方都非 C)—— 按「任意发起+审计」允许,确认这是预期(而非仅「给自己抢」)。
3. **讨回兜底**:原主讨名时持有者已离线 → 超时/自动释放策略。
4. **持名上限**:一个 sid 可累积多少接管名?无界 vs 设帽。
5. **多名 persona 提示**:接管者 SessionStart/persona 是否告知「你还持有 X」,免得收到发给 X 的消息困惑。
6. **族谱存储 shape**:嵌入别名记录 vs 并列 history 键;有界/retention。

## 8. 非目标

- **不**做消息迁移、**不**做按别名键控信箱、**不**做并发竞争消费队列(exactly-once)——这些在研讨中被显式排除(见 §2 取舍)。
- **不**改 `from_sid`/self-skip/房间计数的 sid 基础语义。

## 9. 协调约束

因**零迁移**,takeover 不碰 inbox/房间游标/投递,与 crimson-bear 的「统一房间投递游标 + `collectPending`」重构**几乎不重叠**。仅 `intercom-server.impl.mjs`(工具注册)与 `sessions.mjs`/呈现层需轻协调。**不必硬等其落地**,但施工时 `list` 协调这两处共享文件。

## 10. 与现有特性的衔接

- **「离线也入队」(已实现)**:发往离线名的消息现入老 sid 信箱;takeover 后**未来**消息改路由到新持有者,**旧**的仍在老 sid(`query(as=old_sid)` 读)。两者正交互补。
- **`query(as=<sid>)`**:已支持按 sid 视角读任意会话信箱(机密性边界本就在 query,不是 takeover 新引入)。
