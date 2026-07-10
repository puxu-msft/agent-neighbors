# Plan: 房间存储 members HASH 化 + list_rooms 统一 + manage_room 行为收口

## Context

收尾「房间工具一致性」一轮设计讨论的全部定论。当前(commit `35de7cf` 后)房间面有三处不一致/欠缺:① `manage_room` 文档说「描述必填」但代码 `description ?? ''` 允许空描述,且合并后「成员-only 调用自动建空房」是 typo footgun;② 在线/总成员在 `send`(`M/N 在线`)、`list_rooms`(只 `成员 N`)、`query_room`(逐成员)三处口径不一;③ 写已并入 `manage_room`,读仍 `list_rooms`+`query_room` 分裂、且 `members` SET 无法承载 per-成员属性(join_ts 等)。

根因是存储:`room:<rid>:members` 是**纯 SET**,只能存「在不在」,长不出 per-成员 payload。审计确认该 SET 只用 5 个非集合代数操作(`SADD`/`SREM`/`SMEMBERS`/`SCARD`/`SISMEMBER`,与 online 的交集在 JS 做),**HASH 是其严格超集**——升级为 `field=sid → JSON{join_ts,...}` 后同复杂度、且 `HGETALL` 一次拿全员+payload。投递游标 `room:cur:<sid>:<rid>`(每条消息原子 CAS 的热路径)**刻意保持独立、绝不并入成员 HASH**(冷属性 vs 热游标,访问模式相反;并入会把整条 JSON 的 parse+serialize 压上最热路径)。

并发约束:多会话共享一个 git 工作树。开工前 `send` 预告要碰的文件并确认零重叠;每阶段落绿即提交。

## 已确认的全部定论

- **① 强制描述**:`manage_room` 建房时 description 缺/空 → 抛错。连带堵死「成员-only 调用 typo 自动建空房」(无描述建房会被拒)。
- **② 成员 M/N 在线**:`list_rooms` / `list` 我的房间行改 `成员 3/5 在线`(在线/总),复用 `roomPresence`。
- **③ 统一到 list_rooms**:撤 `query_room` 工具,折进 `list_rooms({ as?, search?, room?, members? })`;`members: 'none'(默认) | 'online' | 'all'`;`room` 可 scope 到单房(= 旧 query_room)。工具 8→7。
- **④.1 查询提速**:`HGETALL` 一次拿成员+join_ts、一次 `listFresh` 算 presence、JS 排序、跨房间 `Promise.all` 让客户端连接层批处理。
- **④.2 join_ts + 在线优先排序**:join_ts 进成员 HASH record;成员名册在线优先、次按 join_ts;每成员显示加入时间(迁移来的旧成员 join_ts 未知 → 显示「—」)。
- **④.3 add 已存在区分**:不报错,但结果区分 `加入 X;Y 已在房中`。
- **members SET → HASH 重构**(地基):`room:<rid>:members` field=sid → JSON。反向 `room:member:<sid>` 保持 SET;watermark 保持独立。

## 实现(分阶段,每阶段绿即提交)

### Phase 1 — 存储地基:members SET → HASH(+ join_ts record + 迁移)

**P1.0(必须最先做,C1 blocker)— 补 shim 的 `hKeys`/`hLen`。** 默认 runtime 是 bun,走 [lib/bun-redis-compat/index.mjs](plugins/intercom/lib/bun-redis-compat/index.mjs)。现 shim 有 `hGet/hSet/hSetNX/hGetAll/hmGet/hDel/hExists` 但**缺 `hKeys`、`hLen`**(全仓 grep 零命中)。下面的 op 映射在 bun 上会 `not a function`。先加:`async hKeys(k){ return client.send('HKEYS',[k]) }`、`async hLen(k){ return client.send('HLEN',[k]) }`,并补到 shim 契约测试。或 `members()` 用 `Object.keys(await c.hGetAll(...))` 避开 `hKeys`,但 `hLen` 仍须补。

锁定 [lib/storage/redis/room.mjs](plugins/intercom/lib/storage/redis/room.mjs):
- **Lua `ADD_MEMBER_BASELINE_LUA`**([room.mjs:58](plugins/intercom/lib/storage/redis/room.mjs#L58)):`SADD KEYS[2] ARGV[1]` → `HSETNX KEYS[2] ARGV[1] ARGV[3]`,`ARGV[3]` = 成员 record JSON `{"join_ts":<ms>}`。`HSETNX` 返 1=真新增,**语义与 SADD-returns-1 完全一致**且不覆盖已有成员 record(保其 join_ts)。baseline 写 + 反向 SADD(KEYS[4])逻辑不动,单 EVAL 原子性保持。**join_ts 不变量(M3)**:`Date.now()` 在 `addMemberWithBaseline` **内部**取作 ARGV[3](单一来源),故创建者自动加入(impl.mjs:375)、SessionStart `__project__` auto-join(room.mjs:116)等所有经 `addMember` 的路径**自动**带真 join_ts——**绝不**把 join_ts 当 handler 级参数从各调用方穿入(否则 auto-join 路径漏传)。
- **成员 op 1:1 换**:`members()` `SMEMBERS`→`HKEYS`(或 `Object.keys(hGetAll)`);`memberCount()` `SCARD`→`HLEN`;`isMember()` `SISMEMBER`→`HEXISTS`;`removeMember()` 正向 `SREM`→`HDEL`(反向 `SREM memberRoomsKey` 不变)。
- **新增 `memberRecords(rid)`**:`HGETALL` → `[{ sid, join_ts }]`(供 list_rooms 成员展开,一次拿全员+join_ts)。
- **gcDeadSessions 反向清理**([room.mjs:193-195](plugins/intercom/lib/storage/redis/room.mjs#L193)):`c.sRem(membersKey(rid), s)` → `c.hDel(membersKey(rid), s)`。
- **删房** `c.del([... membersKey ...])`([room.mjs:143](plugins/intercom/lib/storage/redis/room.mjs#L143)):`DEL` 对任意类型有效,不动。

**迁移(H1,重新规范——SET→HASH 是类型变更,非 readWatermark 那种值迁移,WRONGTYPE 会抛)**:
- 单房迁移做成**一条 TYPE-guarded 原子 Lua**:`if redis.call('TYPE', members).ok != 'set' then return 0 end; smembers→hset 各成员 {"join_ts":0}→del→hset 重建`(全在一个 EVAL 内,幂等;非 set(已迁移/不存在)→早返,天然挡「另一会话已迁」竞态)。
- **触发时机是正确性闸,不是「GG 旁」**:`addMemberWithBaseline` 的 `HSETNX` 撞未迁移 SET 会 WRONGTYPE 抛;而 `__project__` 每个 SessionStart 都 auto-join。故迁移必须在**本会话首个 HASH-op 之前**跑完——在 SessionStart 路径里**置于 `joinProjectRoom` 之前**(遍历 `listRooms()` 逐房跑上面的 Lua)。房间数通常个位数、每房一次 TYPE 检查,成本可忽略;真正约束是 before-first-use 顺序。
- 与既有手动 [scripts/migrate-redis-format.mjs](plugins/intercom/scripts/migrate-redis-format.mjs) 约定并存:可同时在该脚本加一次性条目供 operator 跑,但**inline-before-first-use 仍是必须**(HSETNX 不容忍 pre-migration SET)。
- 旧成员 `join_ts:0` → 展示层「—」(`Date.now()` 恒非 0,0 作 unknown 哨兵安全,L2;代码注明)。
- 测试:存储层(members/count/isMember/removeMember 行为不变 + `memberRecords` 返 join_ts)+ 迁移(种旧 SET 键→迁移 Lua→HASH 且成员保全、join_ts=0;重跑幂等;非 set 早返)+ **shim 契约加 `hKeys`/`hLen`**。

### Phase 2 — manage_room 行为:① 强制描述 + ④.3 已存在区分
- **① 强制描述** [lib/room.mjs:27 `manageRoom`](plugins/intercom/lib/room.mjs#L27):`isNew && (description 为空/未给)` → 抛错(新文案 `roomNeedsDescription`)。这同时使「成员-only 调用对不存在房间」从「自动建空房」变为「报错要先带描述建房」——footgun 关闭、文档「须带描述」成真。
- **④.3 已存在区分** [mcp/intercom-server.impl.mjs `manage_room` handler](plugins/intercom/mcp/intercom-server.impl.mjs):add 循环里 resolve 成功但 `addMember` 返 false 的 → 收进 `alreadyMembers[]`;传给 `roomManaged`。
- **`roomManaged`** [lib/messages.mjs](plugins/intercom/lib/messages.mjs):新增 `alreadyMembers` 子句 `Y 已在房中`(与 `加入 X` 区分)。
- 测试:翻 Phase-2 前的「成员-only 自动建房」测试 → 改断言报错;新增「无描述建房被拒」「add 已在房者 → 结果含『已在房中』、不报错、不重发 presence」。docs(rooms.md/README「须带描述」由谎变真,补一句强制)。

### Phase 3 — list_rooms 统一(撤 query_room + 成员选项 + ②④.1④.2)
- **撤 `query_room`**:删 handler key、`registerTool('query_room')`、`descQueryRoom`、SKILL allowed-tools 条目、`roomMembersBlock`/`roomMemberRow` 若仅其用则并入 list_rooms 渲染。功能移入 list_rooms。
- **`list_rooms({ as?, search?, room?, members? })`** [impl.mjs `list_rooms`](plugins/intercom/mcp/intercom-server.impl.mjs):
  - schema 加 `room: roomField.optional()`、`members: z.enum(['none','online','all']).optional()`(默认 none)。
  - `none`:每房 `成员 M/N 在线`(**②**,复用 `roomPresence`)。
  - `online`/`all`:展开成员——`memberRecords(rid)`(sids+join_ts)+ 一次 `listFresh`/`onlineAliases` 得 onlineSids → JS 过滤(online 只留在线)/标注 + **在线优先排序、次 join_ts**(**④.2**),每成员显示加入时间(join_ts=0→「—」)。
  - `room` 给定 → 只该房(= 旧 query_room;`members` 默认对单房视作 `all`)。**参数优先级(M2,实现时校验 + 测试)**:给 `room` ⇒ **忽略 `as`/`search`**(单房视角自洽);`room` 不存在/校验失败照常报错。冗余组合(`room`+`search`、`room`+`as`)取 `room` 胜、不报错。
  - **④.1**:跨房间 `Promise.all`(客户端连接层批处理);presence 一次 `listFresh`;成员+join_ts 一次 `HGETALL`。
  - **成员展开的成本闸(M1)**:`members != 'none'` 且**未收窄**(`as=__project__` 全量目录)时,展开全部房间全部成员会很长。规则:无 `room` 时,仅当结果房间数 ≤ 阈值(如 8)才展开,超出则只给 `M/N 在线` 计数 + 一行提示「房间过多,传 room=<名> 或 search 看成员」;给 `room` 不受此限。这把成本+噪声结构化封顶,而非仅靠文档劝阻。
- **`roomPresence` 提取共享**:现私有于 [send-core.mjs:19](plugins/intercom/lib/send-core.mjs#L19),提到 `lib/room.mjs`(或 store)导出,send-core 与 list_rooms 共用,口径单一来源。
- **descListRooms** [messages.mjs](plugins/intercom/lib/messages.mjs):补 `room`/`members` 参数 + summary 述「可展开成员(none/online/all)、在线优先、显示加入时间」。
- 测试:`list_rooms` 三档 members、`room` scope=旧 query_room 行为、`成员 M/N 在线`、在线优先排序 + join_ts 显示、tool-list 7 工具。删/迁 query_room 测试。

### Phase 4 — 文档 + CHANGELOG + 全仓 sweep + 复审
- **repo-wide sweep**(用 repo-wide-sweep skill):`query_room` 全仓 grep(仅剩 archive 历史);**工具数 grep `房间工具` 逐处对账,不只改「3→2」**——`docs/README.md:44` 现在就**已经写错**成「4 房间工具」(独立于本轮的陈旧 bug),sweep 须把每一处计数都核对到 2,别只盯匹配旧值的那处。allowed-tools、mcp-server tool-list、CHANGELOG 新增条目(members HASH 化 + list_rooms 统一 + ①④ 行为)。
- 活文档:README 工具表;ARCHITECTURE 房间存储表(members SET→HASH,行 62/86)、收据计数描述(118「members SET ∩ onlineAliases」)、tool 行(122 `list_rooms`/`query_room`→ 统一);rooms.md、SKILL.md。archive 不动。

## 复用的现成件
- `roomPresence(rs, rid)` [send-core.mjs:19](plugins/intercom/lib/send-core.mjs#L19) — online/count,②与 list_rooms none 档复用(提取共享)。
- `onlineAliases()` / `listFresh()`(经 SessionStore)— 一次取在线 sid 集,避免 per-成员存活 N+1(同 `roomPresence`/`gc.mjs:34` 模式)。
- `ADD_MEMBER_BASELINE_LUA` [redis/room.mjs:58](plugins/intercom/lib/storage/redis/room.mjs#L58) — 仅 `SADD`→`HSETNX`+ARGV[3]。
- `roomManaged` [messages.mjs] — 扩 `alreadyMembers` 子句。
- `timefmt` 渲染 join_ts。

## 关键不变量(实现时守住)
- **shim 先补 `hKeys`/`hLen`**(bun 默认 runtime;C1):没有它们,HASH op 在 bun 上 `not a function`——P1 第一步。
- **迁移在首个 HASH-op 之前**(H1):SET→HASH 是类型变更,`HSETNX`/`HKEYS` 撞未迁移 SET 会 WRONGTYPE;SessionStart 须先迁移再 `joinProjectRoom`。
- **join_ts 单一来源**(M3):在 `addMemberWithBaseline` 内部取 `Date.now()`,不从各 handler 调用方穿入。
- **watermark 永不并入成员 HASH**:`room:cur:<sid>:<rid>` 独立、`advanceWatermark` 单键 CAS 不变(热路径)。
- **反向 `room:member:<sid>` 保持 SET**(纯索引、无 payload;pump fan-out 只读它+`rs.list`,不读正向 members HASH,故 SET→HASH 不影响投递泵)。
- **`HSETNX` 探新增语义 == 旧 `SADD`-returns-1**:already-member 不覆盖其 record。
- **addMemberWithBaseline 仍单 EVAL 原子**(§2.7 C1:基线写先于反向可见性标记)。
- 测试钉结构骨架(`成员 \d+/\d+ 在线`、`(在线)/(离线)`、`已在房中`、`## 标题`、tool-list 集合)非 byte 模板(test-discipline skill)。

## 阶段独立性(复审确认)
P1(存储,含 C1/H1 修复)→ P3(list_rooms,消费 P1 的 `memberRecords`)有依赖序;P2(manage_room 行为,纯 handler/文案)**不依赖** P1 的 HASH,可独立先落。每阶段绿即提交、不阻塞同伴。

## 验证
1. `cd plugins/intercom && bun test`(全套;`bun test` 非 `node --test`)——重点 room/server-outputs/messages-bilingual/plugin-assets/mcp-server 绿。
2. **迁移真机验**:设测试 namespace(`CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE=test-mig`,事后清),手种一个旧 SET `room:test:members` → 跑 migrateRoomMembers → 验成 HASH、成员保全、join_ts=0。
3. **dogfood**(重载后):`manage_room({room, description, add})` 建房+拉人 → join_ts 记入;`list_rooms({room, members:'all'})` 看在线优先+加入时间;`list_rooms({members:'none'})` 看 `M/N 在线`;无描述建房被拒;add 已在房者见「已在房中」。
4. 全仓 `grep query_room`(仅 archive);工具数处处一致(7)。
5. 完成前**独立对抗 subagent 复审**:Lua 原子性是否保持、HSETNX 语义、迁移幂等+并发安全、watermark 未被并入、presence 口径单一、N+1 是否真消、测试未退化成 byte-pin。

## 提交(fine-grained pathspec,绝不 `git add -A`)
- P1 `feat(intercom): room members SET→HASH(join_ts record)+ 幂等迁移`
- P2 `feat(intercom): manage_room 强制描述 + add 已存在区分`
- P3 `feat(intercom): query_room 折入 list_rooms(成员选项/在线优先/加入时间/M-N 在线)`
- P4 `docs(intercom): 回写 members HASH + list_rooms 统一 + 工具数 7`
