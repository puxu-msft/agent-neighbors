# find-session-on-Redis —— 调试 CLI 后端无关化(含工作区隔离/跨 namespace 设计)

## Context(为什么)

`scripts/find-session.mjs` 是查询「项目内会话详情」的调试 CLI(导出 `describeSessions()` 数据层 + 渲染/CLI 层)。
它当前**纯 FS 直读**:`.self` 记录、Claude PID 注册表、转录、信箱计数全部 readdir/readJson。在 **Redis 存储后端下它显示空**
——self 记录落在 Redis `kv:self:*`、不在 FS。这是 Plan 2「存储后端抽象」收尾时已记入 roadmap 的 ⏳ follow-up。

用户进一步指出 Redis 上工作区隔离可由 **key prefix** 实现——这正是本项目现行设计(`neighbors:{<repoKey>}:`),并解开了
本 CLI `global` 跨项目模式在 Redis 下的设计点。用户要求**在其允许下全面设计这一部分**,故本计划覆盖:非 global 与
global 两条路径的端口化、liveness 模型对齐运行时、跨 namespace 读取的隔离原则,经批准后再实施。

**不变量(硬约束):FS 行为保持不变**——除一处刻意的语义对齐(见 Decision A),FS 输出逐字节等同今天。

## 已确认的工作区隔离原则(设计基石)

- 每工作区 = Redis 键前缀 `neighbors:{<repoKey>}:`([conn.mjs:62-63](common/lib/storage/redis/conn.mjs#L62-L63))。
  repoKey = 显式 `CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE`(**不缓存**、每次现读)| git 根提交哈希(`_repoKey` 单例缓存)
  | `local`。用**根提交哈希而非本地路径** → 同仓库跨克隆/跨机共享前缀(跨机互通)、不同仓库隔离。隔离与跨机同一把钥匙。
- 每个 redis 适配器都**每方法现读 `redisPrefix()`**、不在构造期捕获前缀 → 中途改 namespace 输入即重定向后续读,
  无需改适配器、无需 `__resetStores()`(stores 对前缀无状态;`__resetStores` 只为切**后端**)。
- **隔离即设计约束**:global 跨项目读**绝不能**盲扫 `SCAN neighbors:*:self:*`——那会捞出共享同一 Redis 的**无关工作区**
  (别的仓库/团队),破坏隔离、泄漏跨租户。正确做法:只枚举本机注册表**合法知道**的前缀(每条 cwd→其 repoKey→该 namespace)。
- caveat:这是**约定式逻辑隔离,非安全隔离**(共享 DB 上任何客户端能读任意前缀);真多租户安全靠 Redis ACL/独立 DB/实例。
  对 neighbors 威胁模型(同信任、可信邻居)足够。破坏性操作(FLUSHDB)在共享 DB 必须前缀化(生产 gc 经端口、已满足)。

## Decision A —— liveness 模型:对齐运行时(混合式,推荐)

find-session 现有 `livenessOf`([find-session.mjs:84-91](scripts/find-session.mjs#L84-L91))是**自有模型**:pid 门控 +
`Date.parse(beatTs)`(仅 ISO,对 Redis 数值 beat_ts 返 NaN)+ 注入 now。与运行时模型([sessions.mjs:59-75](common/lib/sessions.mjs#L59-L75))分叉。

**采用混合式**:复用运行时 `aliveStateFromRec(rec, aliveSids, deadLocalSids)` + `localPidLiveness()`,但 ageMs 由
**注入 now − 格式感知 beat 解析**算出(而非 `listFresh` 的纯 server-clock):
- 解析:`parseBeat(bt) = typeof bt==='number' ? bt : (Date.parse(bt)||NaN→null)`,兼容 Redis 数值 / FS ISO。
- `ageMs = beat 有效 ? now - parseBeat(beat) : null`;`liveness = aliveStateFromRec({sid, ageMs}, aliveSids, deadLocalSids)`。

**为何混合优于纯 L1/L2**:既复用运行时**同一分类逻辑**(同阈值、同 ENGAGED/AMBIGUOUS/DEAD、同跨机宽窗)= 满足「对齐运行时
模型」;又保留**注入 now 的测试确定性**(纯 L1 用 listFresh 实时钟会废掉确定性、迫使重写全部 liveness 测试)。生产 CLI 中
`now=Date.now()` 同机≈server、跨机 NTP 级,对调试足够;Redis 数值 beat_ts 由 parseBeat 正确处理。

**唯一刻意的 FS 语义变化**:**无本机注册表记录 + beat 新鲜**的会话 由 `DEAD` → `AMBIGUOUS`(运行时语义:有新鲜
心跳但本机不可寻址 = 「活在别处/卡死存疑」)。这是跨机正确性所需、用户明确要的对齐。影响 find-session.test 中**仅 1 个**
用例(`DEAD：注册表完全无记录`)需改判 + 更名。其余 liveness 用例(pid 活/死、心跳新鲜/陈旧/缺失)判定不变。

## Decision B —— global-on-Redis:做,且隔离安全(Phase 2)

global 由**本机 PID 注册表**枚举(跨项目、但本机)。Redis 下每条会话的 self 在其项目的 namespace。做法:per 注册表 cwd →
repoKey → 临时设 `CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE`(uncached 分支、即时生效、无需 `__resetRepoKey`)→ 经端口读该
namespace 的 self → 复原 env。

**可行性 + 护栏**(已确认):一次性 CLI、env 进程级串行变更可接受;footgun 已识别——(a)per cwd 一次 `git rev-list` 子进程
→ 加 **cwd→repoKey 缓存 Map** 避免 N 次 fork;(b)循环后**必须复原** namespace env(try/finally);(c)用 uncached 显式-env
分支避开 `_repoKey` 单例纠缠;(d)Redis 连接单例跨 namespace 共享(一连接多前缀,OK)。**隔离安全**:只枚举本机注册表 cwd →
本机参与的工作区前缀,绝不盲扫。

**语义说明**:global 注册表驱动 → 本质**本机跨项目**视图(远程机会话不在本机注册表,故 global 不显示——正确、与 FS 一致)。
对比:非 global 经 `KVStore.list('self')` 读**当前 namespace 全部** self → Redis 下是**当前项目的跨机**视图(高价值)。
两者各自连贯,非 global 是高价值核心。

## 实施(分两阶段,均本轮完成,分阶段保绿)

### Phase 1 —— 非 global 核心(高价值、自包含)
改 [scripts/find-session.mjs](scripts/find-session.mjs):
1. **枚举端口化**:新增 `async function listSelves()` = `(await getKvStore().list('self')).map(e=>e.obj)` + 现有
   `session_id&&alias` 过滤 + `assertSid` 守门(替代 [readSelves](scripts/find-session.mjs#L55-L71) 在非 global 路径的调用)。
   `describeSessions` 非 global 段改 `const selves = await listSelves()`。
2. **信箱计数端口化**:`countInbox(alias)` → `async`,`(await getMessageStore().list({kind:'inbox',alias,box:'new'})).length`,
   try/catch 守畸形别名。因在 [session map(157-167)](scripts/find-session.mjs#L157-L167) 同步用 → **预解析**(仿
   [statusCache 152-155](scripts/find-session.mjs#L152-L155):`Promise.all` 建 `inboxCache`,map 内同步读)。
3. **liveness 对齐**(Decision A):`livenessOf` 重写为 `parseBeat` + `aliveStateFromRec`;`describeSessions` 取
   `const { aliveSids, deadLocalSids } = localPidLiveness()`,map 内 `aliveStateFromRec({sid, ageMs: ageFrom(self.beat_ts, now)}, ...)`。
4. **排序 beat 兼容**:`beatMs`([find-session.mjs:94](scripts/find-session.mjs#L94))改用 `parseBeat`(数值/ISO)。
5. imports:加 `getKvStore,getMessageStore` from storage/index、`localPidLiveness,aliveStateFromRec` from sessions;
   非 global 路径去 `inboxNew` 依赖(global 路径暂留 FS readJson,见 Phase 2)。

### Phase 2 —— global namespace-loop(跨项目、隔离安全)
1. [conn.mjs](common/lib/storage/redis/conn.mjs):导出 `repoKeyFor(cwd)` —— 把现私有 `repoKey()` 的 git 派生泛化为
   接受 cwd 参数 + **per-cwd Map 缓存**;现 `repoKey()` 改为 `repoKeyFor(NEIGHBORS_PROJECT_DIR||cwd)` 薄封装(行为不变)。
2. find-session global 段([103-122](scripts/find-session.mjs#L103-L122)):self 读改为后端感知——FS 后端走现 readJson(零变化);
   Redis 后端走 namespace-loop:`repoKeyFor(rec.cwd)` → try{ 设 namespace env → 经端口读 self }finally{ 复原 env }。
   仅对 Redis 后端启用循环(FS 不变),隔离安全(只本机注册表 cwd)。

## 测试策略
- **FS 回归**(契约:除 Decision A 那 1 例外逐字节不变):`tests/find-session.test.mjs` 现 40+ 用例须全绿;
  仅改 `DEAD：注册表完全无记录` → 断言 `AMBIGUOUS` + 更名(记录语义对齐理由)。
- **Redis 新测**:加 `tests/redis-find-session.test.mjs`,仿 [redis-*.test.mjs](tests/contract) 的
  **skip-if-unreachable + 独立 namespace + `__flushRedisNamespace`** 模式:经端口播种 self/inbox/status → 断言
  `describeSessions` 在 Redis 后端返回会话(非空)、liveness 三态(含跨机:无本机 pid+新鲜 beat→AMBIGUOUS)、信箱计数、数值 beat_ts。
- **repoKeyFor 测**:扩 [conn-repokey.test.mjs](tests/conn-repokey.test.mjs) 验 `repoKeyFor(cwd)` 缓存 + 多 cwd 派生 + 复原。
- **global Redis 测**:双 namespace 播种 + 注册表多 cwd → 断言 global 经 namespace-loop 富化各项目 self、env 复原、不盲扫无关前缀。

## 验证(端到端)
- `npm test`(无 Redis:Redis 用例 skip、FS 全绿;有 Redis:全跑)。
- 真 Redis 手验:`CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND=redis node scripts/find-session.mjs <alias> --json` 显示会话(非空)。
- bundle/freshness 不受影响(find-session 非打包入口、非 lib 镜像;若改 conn.mjs 触发 lib 镜像 → `npm run build` 重建 + 细粒度提交)。
- 全程经独立对抗 subagent 复审达成共识后实施;细粒度 pathspec 提交;FF main。

## 跟进(本计划之外)
- `claim new∩cur 对账`(崩溃窗口边缘)—— 独立 follow-up,find-session 完成后再议。
