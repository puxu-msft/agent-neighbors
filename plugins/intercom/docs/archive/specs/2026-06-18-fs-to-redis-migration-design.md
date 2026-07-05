> ⚠️ **已废弃(SUPERSEDED,2026-06-22)**:本 spec 描述的 `migrate-fs-to-redis.mjs`(fs→redis 迁移器)已随项目转**纯 Redis 架构**被蓄意删除(提交 `913eea3`,见 [docs/archive/channel-centric-architecture-design.md](../../channel-centric-architecture-design.md))。原因:纯 redis 删了 FS 适配器,且内部键改 alias→sid(`6355362`),旧 fs 数据来自已死会话、无法有意义迁回 redis。**替代**:残留旧 fs 数据改用只读导出工具 `plugins/intercom/scripts/export-fs-archive.mjs` 存为可读归档(JSON+MD),不进 redis。本文仅留作设计/对抗复审的历史记录。当前实现以 [`ARCHITECTURE.md`](../../ARCHITECTURE.md) §5 为准(Redis 单后端、无迁移工具常驻),演进史见 [CHANGELOG](../../../CHANGELOG.md)。路径/命名 `plugins/neighbors/`、`NEIGHBORS_*`、`.claude/neighbors/` 均已迁(现 `plugins/intercom/`、`INTERCOM_*`、概念「同伴」)。

# 设计:FS → Redis 数据迁移脚本

> 时点 spec(2026-06-18)。落地后受影响的常驻活文档(ARCHITECTURE/README)须回写,本 spec 仅作溯源。

## 1. 目标与范围

neighbors 插件的存储层有 FS / Redis 两套后端(ARCHITECTURE §5)。~~Redis 现为默认/主路径;此前用 FS 后端积累了数据的部署,切到 Redis 时需要一个迁移脚本把**持久用户数据**带过去,不丢消息历史。~~(现:FS 后端已整体删除、Redis 为唯一后端,本迁移脚本随之删除——残留 fs 数据改用只读导出工具归档,见顶部废弃横幅)

**搬运范围(只搬持久用户数据):**

- 广播历史 `broadcast/*.json`
- 信箱 `inbox/<别名>/new`(未读)与 `cur`(已读,保留 `claimed_ts`)
- `status/<别名>.json` 任务简述(含 `ts`)

**显式不搬(瞬态,SessionStart 自动重建):** `cursor`(广播已读水位)、`chan`(channel 推送游标)、`cont`(续跑链)、`self`(会话身份+心跳)、liveness 心跳、locks/locksub(带租约的协作锁)、`.waits`/`.watch`(瞬态等待/watcher pid)。

**显式不搬(经论证安全):** `alias` 别名认领(`lib/alias-claim.mjs`)。它是**持久**跨机互斥键、非瞬态;但本迁移**强制 quiescent**(见 §4 预检),停机时所有持有者已 DEAD、claim 全部可回收(`isClaimReclaimable`),不搬 == 等于回收,下次 SessionStart 各会话重新 claim。故跳过安全。**注意:此结论依赖 quiescent 前提;非停机迁移会让活会话别名被并发 claim、身份冲突。**

**方向:** 仅 fs → redis(单向)。core 端口无关(见 §3),反向/同构迁移是免费的可能性,但不为它建 CLI(YAGNI)。

## 2. 关键约束:跨后端语义不对等

| 维度 | FS | Redis | 迁移处置 |
|---|---|---|---|
| 消息 `_order` | `= msg.id`(ULID 串) | `= 全局 INCR seq`(数值) | **必须重铸**:ULID 串无法作 Redis 数值 score。按 ULID 升序重 `publish` → seq 按序递增 → **保相对序、不保字面值**。这是正确的,不是妥协 |
| liveness 时间 | ISO 串 | 服务端 epoch-ms 数值 | 不搬(陈旧心跳无意义,且 Lua 算术不容 ISO 串) |
| 锁/waits | 带租约文件 | 带租约键 | 不搬(瞬态,重建) |

`_order` 重铸的安全性论证:迁移后**所有游标被丢弃、从头重建**(不搬 cursor/chan),`gcInboxCur` 按 `claimed_ts` 而非 `_order` 回收(`lib/gc.mjs:38-49`),`maxInboxId`(`lib/deliver.mjs:101-107`)取 new∪cur 最大 `_order` 作 reply 基线、迁移后一次性抬高但新消息 seq 更大故不坏。因此没有任何持久状态引用 `_order` 的字面值,重铸无害。

## 3. 架构:core/CLI 单文件,core 纯且端口无关

单文件 `plugins/neighbors/scripts/migrate-fs-to-redis.mjs`:

- **导出纯函数 `migrateFsToRedis({ source, target, dryRun, log })`** —— **core 自身不 import 任何 storage**(只操作注入的 `source`/`target` 句柄,各含 `message`、`kv` 端口;core 不需 liveness,quiescent 预检在 `main()` 里独立做),返回结构化 report。后端无关 ⇒ 用内存 fake stores 即可完整单测,无需真 Redis。
- **`main()`(由 argv 守卫触发)** —— 解析 flag → 设 env → 动态 import 真适配器 → 预检 → 调 core → 打印 report。

**为何单文件、不放 `lib/`:** `lib/` 被钩子/MCP import 图触达且整目录 install-by-copy;迁移是一次性管理工具,不该进运行时分发面,也不该污染 `index.mjs` 苦心维护的「FS 路径零依赖」契约。`scripts/lib/` 镜像已被 ARCHITECTURE §3 删除、不可复活。新建的 `scripts/migrate-*.mjs` 不在 `hooks.json` 的 import 图内(`hooks.json` 只触达 `on-session-start`/`on-post-tool-use`/`on-stop` 及 `ensure-deps`/`idle-rewake`,均不 import migrate),测试从 `scripts/` import 导出函数即可。

**为何 core 只用注入句柄、绝不调单例 getter:** `lib/storage/index.mjs:45-54` 的 `getMessageStore()/getKvStore()` 是全局单例,后端由唯一一个 `CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND` 决定、同进程只有一个后端。core 若间接触达任何走单例的域函数(`send-core`/`gc`/`deliver`),源会被写进目标后端。故 core 不 import 这些域函数,只操作注入的两个句柄。

### 3.1 加载顺序(命门)

conn.mjs 缓存 `repoKey` 与 redis client,且 `redisUrl()`/`repoKeyFor()` 在模块方法**首次运行时**读 env(非模块加载时)。因此真正的不变量是 **env 必须在适配器的第一次方法调用之前设好**。实现:`main()` 顶部从 argv 设 env,然后才**动态 `await import()`** 适配器构造器(`createFs*Store`/`createRedis*Store`)并调用其方法——belt-and-suspenders。
**注意一处间接静态 import:** CLI 顶部为 `liveSessionsFrom` 静态 import 了 `lib/sessions.mjs` 的 `aliveStateFromRec`,而 sessions.mjs 顶层静态 import `storage/index.mjs`(再静态 import 全部适配器与 conn)。这条链**已核实顶层全惰性**——conn/index/适配器/config 顶层均不读 env、不建连、不固化 `repoKey`(只在函数体内、被调用时才读)。故脚本加载时该静态链零副作用,`main()` 设 env 后首次调用方法时 env 已就位,命门不破。

## 4. CLI

```
node plugins/neighbors/scripts/migrate-fs-to-redis.mjs --to <redis-url> [选项]
```

| flag | 作用 | 落到的 env |
|---|---|---|
| `--to <url>` | 目标 Redis(必填) | `CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND`(单旋钮吃 scheme:`redis://…`/`rediss://…`) |
| `--namespace <ns>` | 覆盖目标键前缀 | `CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE`(否则按 git 根 `rev-list --max-parents=0` 派生) |
| `--from <dir>` | 覆盖源 FS neighbors 目录 | `NEIGHBORS_DIR`(默认 `<锚>/.claude/neighbors`) |
| `--dry-run` | 只报不写 | —— |
| `--force` | 越过 quiescent 预检(危险,带显式告警) | —— |

源 FS 锚(`NEIGHBORS_DIR`)与目标 Redis namespace(git 根派生)**相互独立**:同仓库运行时,源读本地 `.claude/neighbors`、目标写按 git 根派生的 namespace,身份天然对齐。

**预检(两道,任一不过即非零退出 + 清晰错误):**

1. **Redis 连通** —— 调一次 `getRedisClient()`(`assertBackendReady` 同源),不可达即报「Redis 不可达(url)」退出。
2. **源 quiescent** —— **不能用裸 `listFresh()`**:`createFsLivenessStore().listFresh()`(`lib/storage/fs/liveness.mjs:35-48`)**名不副实、不按新鲜度过滤**,只附 `ageMs` 后返回全部带 alias 的 `.self` 记录;而停机**不删** `.self`(`on-stop.mjs` 无删除动作),`.self` 仅 `gcDeadSessions` 30 天后清(`lib/gc.mjs:71`)→ 用 `listFresh 空` 作判据会长期假阳性、逼用户永远 `--force`,反过来击穿 §1 的 alias 跳过安全性。**正确判据**:对**源 fs liveness 句柄**(直接构造,**不走 `getLivenessStore()`/`onlineAliases()` 单例**——`main()` 此时已把 env 设成 Redis 目标,单例会误查目标 Redis)的 `listFresh()` 结果套 `aliveStateFromRec`(`lib/sessions.mjs:59-64`:`fresh = ageMs < HEARTBEAT_TTL*1000` + 本机 PID 存活)过滤,留下 `!== 'DEAD'` 者即「活会话」;非空即拒绝并提示「先停所有会话再迁,或 `--force` 越过」。`--force` 时打印告警继续。
   **前提**:PID 判活依赖本机 `CLAUDE_CONFIG_DIR/sessions` 注册表(`lib/sessions.mjs:8,20`),迁移进程须在同主机、同 `CLAUDE_CONFIG_DIR` 下运行;缺此则退化为纯新鲜度判活(idle 但进程存活、beat 已陈旧的 AMBIGUOUS 会话可能漏判,文档化此降级)。

## 5. 数据映射与幂等

幂等策略:**合并跳已存**,重跑不产生重复/乱序。

### 5.1 广播

```
existing = Set( target.message.list({kind:'broadcast'}).map(m => m.id) )
for msg of source.message.list({kind:'broadcast'}).sort(byUlidIdAsc):
    if existing.has(msg.id): skipped++; continue
    if !dryRun: target.message.publish({kind:'broadcast'}, msg)   // _order 由 Lua 重铸为 seq
    migrated++
```

`list` 返回对象含顶层 `id`(源自 `lib/send-core.mjs:23` 铸的 ULID),与 ZADD member 同源,可靠去重。

### 5.2 信箱(每别名,**new∩cur 去重、cur 胜**)

```
for alias of source.message.listInboxAliases():
    cur = source.message.list({kind:'inbox', alias, box:'cur'})   // 含 claimed_ts
    new = source.message.list({kind:'inbox', alias, box:'new'})
    curIds = Set(cur.map(m=>m.id))
    new = new.filter(m => !curIds.has(m.id))            // 崩溃残留 new∩cur:已认领 → cur 胜,丢 new 副本
    existCur = Set(target...box:'cur'.map(id)); existNew = Set(target...box:'new'.map(id))
    merged = [ ...cur.map(m=>({m,box:'cur'})), ...new.map(m=>({m,box:'new'})) ].sort(byUlidIdAsc)
    for {m,box} of merged:
        exist = box==='cur' ? existCur : existNew
        if exist.has(m.id): skipped++; continue
        if !dryRun: target.message.publish({kind:'inbox',alias,box}, m)   // cur 的 claimed_ts 原样保留
        migrated++
```

- **去重 new∩cur(cur 胜):** 消除「同 id publish 两次」在 Redis 造出本不该存在的 new∩cur 残留。
- **cur 用 publish 安全:** `PUBLISH_LUA`(`lib/storage/redis/message.mjs:35-43`)只覆盖 `m._order`,`claimed_ts` 等其余字段原样保留;`baseOf` 支持 `box:'cur'`。**不用 `claim`**(那会铸新 `claimed_ts`、丢源回收时机)。
- **按 ULID 全序 publish** 使跨箱 seq 单调。

### 5.3 status

```
for {id:alias, obj} of source.kv.list('status'):
    if dryRun:
        wrote = !(await target.kv.get(kvKey('status', alias)))     // 注意 await:get 是 async
    else:
        wrote = await target.kv.createIfAbsent(kvKey('status', alias), obj)   // 注意 await;已存返 false 不覆盖
    wrote ? migrated++ : skipped++
```

`createIfAbsent`(`lib/storage/redis/kv.mjs:84-88`,`SET NX`)天然幂等;status 记录 `{alias,text,ts}`(`lib/status.mjs:6`)整体写入,`ts` 不丢。语义=「目标已有同别名则保留目标值」(幂等合并,非源覆盖)。

### 5.4 report

```
{ broadcast:{migrated,skipped},
  inbox:{aliases, new:{migrated,skipped}, cur:{migrated,skipped}},
  status:{migrated,skipped},
  dryRun }
```

dry-run 打印「将要」搬运的计数、零写。

## 6. 已知风险(可接受,文档化)

- **`list` 静默跳坏记录**(`message.mjs:94-95`):极端下目标某 id 的 HASH 字段损坏被 `list` 跳过 → 去重漏判 → 重 publish 覆盖其 `_order`。概率极低(`DELETE_LUA` 原子、无半删空洞),不专门处理。
- **跨进程 ULID 序**:ULID 单调仅同进程保证;源数据来自多会话进程,跨进程靠 ULID 内嵌毫秒戳排序,时钟偏移下与真因果序可能微偏。这是 FS 后端既有事实,迁移按 id 排序 == 与 FS `list` 一致的序,不更差。

## 7. 测试(TDD)

`plugins/neighbors/tests/migrate.test.mjs`,内存 fake `source`/`target` 端口(各实现 `message.{list,listInboxAliases,publish}` / `kv.{list,get,createIfAbsent}`),断言:

1. 广播按 ULID 升序搬、`_order` 重铸为递增 seq;
2. new/cur 各归正确箱;
3. cur 的 `claimed_ts` 原样保留;
4. **new∩cur 残留:cur 胜、new 副本不写**;
5. status 含 `ts` 完整、`createIfAbsent` 跳已存;
6. **重跑全 skip**(幂等);
7. 目标已有部分数据时只跳冲突项、其余照搬;
8. `dryRun` 零写、report 计数正确。

**CLI/main() 层断言(与 core 分开测,可用 fake 适配器/桩):**

9. **加载顺序**:`main()` 在动态 import 适配器**之前**设好 `CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND`/`NEIGHBORS_NAMESPACE`/`NEIGHBORS_DIR`;断言 flag→env 映射正确、且 import 发生在 setenv 之后(可注入桩 import 记录调用序,或断言 conn 首次读到的是设后的值)。
10. **quiescent 预检**:源有活会话(fresh 记录)→ 非零退出/拒绝;`--force` → 越过 + 告警;源全 DEAD → 放行。用临时 `NEIGHBORS_DIR` 夹具造 `.self`(新鲜 beat vs 陈旧 beat)。须设干净临时 `CLAUDE_CONFIG_DIR`+`NEIGHBORS_PROJECT_DIR`(见 ARCHITECTURE/记忆:aliveState 测试隔离暗坑)。

真 Redis 端到端:复用 `tests/contract/` 的「无 redis 则 skip」门控(`tests/contract/redis-*.test.mjs` 现有模式),建 FS 夹具 → 跑 CLI core(注入真适配器)→ 断言 Redis 侧 list 与 status 一致 + 重跑幂等。

## 8. 落地后回写的活文档

- `docs/ARCHITECTURE.md`:在 §5 或新增小节提及迁移脚本(一次性管理工具、范围、quiescent 前提)。
- `docs/redis-backend-config.md`(若覆盖切换流程):补「从 FS 迁移既有数据」一步。
- README / 文档索引:按需补脚本入口。
