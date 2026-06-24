# Intercom 架构（当前实现）

> 本文是**当前实现**的单一权威说明。源码真值在 `plugins/intercom/lib/`；`docs/archive/` 下的设计/计划是逐特性的**时点快照**（含已被取代的命名与方案），仅供溯源，与本文冲突时以本文为准。

## 1. 目标

让**同一仓库内并发运行的多个 Claude Code 会话**互相发消息（广播 + 点对点），并在会话**进行中、以及空闲时（默认）自主投递**——无需用户转述。典型用途：多智能体并行改同一代码库时认领/避让编辑区段、交接、请求审查。

## 2. 总体结构

```
会话 A ──(MCP 工具 send)──▶  Redis 存储层(端口/§5)  ◀──(钩子读取并注入)── 会话 B
                                        │
                            B 在线时：channel 推送泵 在批次含 ≥1 可投 wake:true 时把 B 的整批未读
                            实时 PUSH 进 B 的 `<channel>` 上下文（§8，content-at-wake，claim-then-emit）；
                            钩子在 B 活动时投递一切未读（含 wake:true 兜底，§9）。两路共享单游标
在线发现：SessionStore 心跳新鲜度(§6，liveness 已并入 SessionStore)为真值——chat MCP server 周期 beat 作单一存活源（§10）；
          ~/.claude/sessions/<pid>.json 进程注册表为本机快路径
```

- **写**：会话通过 MCP 工具 `send`/`status` 经**存储层端口**（§5）写消息/状态。后端恒为 Redis（跨机主路径，FS 后端已删）。
- **读/投递**：收件会话的**钩子**在 SessionStart/PostToolUse/Stop 时经存储层读未读并注入上下文（§9）。
- **唤醒（channel 中心）**：`wake` 已**降为纯「值不值得打断」标志、不再是路由键**。channel 推送泵在批次含 ≥1 可投 `wake:true` 时把整批未读（含搭便车的 `wake:false` 积压）推给在线收件人（content-at-wake、唤醒，§8）；钩子在收件人活动时投递**一切未读**（含 `wake:true` 作兜底，§9）。两路共享单游标、按原子 CAS（单调 max + 赢/输）claim-then-emit 推进。**整个 idle-rewake / asyncRewake / transient-wait（`.waits`）/ watcher-run 子系统已删除**；`lock(wait)` 改为同步阻塞 MCP handler（§10），`send(expects_reply)` 消解为纯线程化标记（§11）。
- **推送**：channel 推送泵 在 CC 启用 development-channels（补丁恒启用）时把含 `wake:true` 的整批同伴消息实时推入 `<channel>`（§8）、claim-then-emit（先原子 CAS 认领、抢到才推）；与钩子共享单游标、按原子 CAS（单调 max + 赢/输）推进（非按 wake 轴互斥分轨）。
- **发现/存活**：靠 `SessionStore` 的心跳新鲜度判断"谁在线/可投递"（liveness 已并入 SessionStore，self 主记录 + beat 子键写分离读合并）；**chat MCP server（寿命≈会话）周期 `beat` 是单一存活源**（§10），进程注册表退为本机 DEAD 快路径（§6）。
- 收发**只依赖存储层**，与进程注册表解耦：注册表失效只影响"在线发现"，不影响已知别名间的投递。

## 3. 源码布局与依赖范式（C′）

整个 Node 项目下沉进 **`plugins/intercom/`**（`package.json`+`package-lock.json`、`lib/`、`mcp/`、`scripts/`、`tests/` 全在其内）；仓库根主要保留 marketplace 壳（`.claude-plugin/marketplace.json`）、`docs/`、`.github/`、`CHANGELOG.md`、根 `scripts/`（`reload-plugins.sh` 等少量 dev 工具）。marketplace cache 整拷 `plugins/intercom/` 即自包含，无穿出 plugin root 的引用。

- **`plugins/intercom/lib/`** = **单一真值**。所有领域逻辑（存储端口、消息流、锁、心跳、配置、文案）都在此，仅依赖 `node:` 内建 + 本目录（Redis 客户端按 runtime 选：bun → 内置 `Bun.RedisClient`（经 `lib/bun-redis-compat/`，加载 0ms）；node → `await import('@redis/client')`）。**不再有 `common/`、不再有 `scripts/lib/` 镜像、不再有 bundle**——钩子按 `../lib` 直接解析此唯一真源、拷贝即跑、无需 install。
- **钩子真零第三方且 bun 上零 redis 包加载**：`scripts/*.mjs`（`on-session-start`、`on-post-tool-use`、`on-stop`、`ensure-deps`）只用 `node:` 内建 + `../lib`。`ulid` 已 vendor 进 `lib/vendor/ulid.mjs`（随 `eta` 先例）。**Redis 客户端 bun 上用内置 `Bun.RedisClient`（0ms 加载）、node 上才 `await import('@redis/client')`**——故 bun（默认 runtime）下钩子（纯命令、零 pub/sub）**不加载任何 redis npm 包**，每进程省 ~96ms（实测 on-post-tool-use 端到端 ~150–200ms → ~40ms）。钩子无需任何 `node_modules`。
- **运行时：默认 bun、兼容 node**：MCP server 与钩子脚本由 `plugin.json` userConfig `RUNTIME`（默认 `"bun"`、可设 `"node"`）选 JS 运行时；`.mcp.json` 与 `hooks.json` 的 `command` 用 `${user_config.RUNTIME}`——零配置即 bun，设 `RUNTIME=node` 即整体切回 node。代码两 runtime 通用（只用 `node:` 内建 + 相对 import + vendored 依赖）。运行时只决定 JS 怎么执行，**不决定包管理器**——依赖安装始终走 npm（见下）。
- **运行时依赖（C′）**：运行时依赖（`@modelcontextprotocol/sdk`、`zod`、`@redis/client`——直接依赖 node-redis 的核心子包，不经 umbrella `redis`：umbrella 顶层 eager-require 了 bloom/graph/json/search/time-series 五个一律不用的模块，多 ~30–40ms 包加载/每进程，钩子高频触发尤甚；`@redis/client.createClient` 与 umbrella 等价）以 `npm ci --omit=dev`（单一 `package-lock.json`，两 runtime 的 `node_modules` 解析一致）装进 **`${CLAUDE_PLUGIN_DATA}/node_modules`**（pid+TTL 自愈锁 + lockfile-hash 哨兵，只装一次；失败清半成品 + 非零退出）。安装逻辑单点化进 **`mcp/_ensure-deps-core.mjs`**（`node:` 零依赖共享核心），由两个消费者共用、防漂移：① **SessionStart 钩子 `scripts/ensure-deps.mjs`** = **预热**（让常态会话在 server 起来前备好依赖、秒启）；② **MCP bootstrap** = **主动确保者**（缺哨兵时自己装，见下）。
- **依赖解析锚定 `${CLAUDE_PLUGIN_DATA}`（不再靠 `NODE_PATH`）**：`mcp/_deps.mjs` 把 `createRequire` 锚在 `${CLAUDE_PLUGIN_DATA}`（`node_modules` 实际所在），走**标准 `node_modules` 树查找**解析 SDK/zod，再以 `file://` URL 动态 import。命门：**bun 的 `createRequire().resolve` 不认 `NODE_PATH`**（node 认、bun 不认），裸 ESM `import` 两 runtime 都不走 `NODE_PATH`——锚定标准树查找则 node + bun 双通。`.mcp.json` 已**删除 `NODE_PATH`**。`_deps` 带探测+回落（`CLAUDE_PLUGIN_DATA` 非本插件依赖根时回落本文件锚点 → 仓库 `node_modules`，dev/test 安全）。
- **MCP server 入口三段拆分**（命门：裸 ESM `import` 两 runtime 都不走 `NODE_PATH`）：
  - `mcp/intercom-server.mjs` = `node:` 零依赖 **bootstrap**（合并后唯一 MCP server 入口）——`ensureDepsReady()` **主动确保**依赖就绪后再动态 `import` 真实现。CC 与 SessionStart **并发**起 MCP（N=13 自然实验实证、Δ 双向跨零，竞态真实）：bootstrap 缺哨兵时**自己**装（复用 ensure-deps 同一把 pid+TTL 锁；他人正装则等其完成），**不再赌钩子先赢竞态**——需依赖的进程＝生产依赖的进程，竞态不再是正确性依赖。常态（npm cache 热）数秒内就绪；冷装 `npm ci` 超 CC ~30s 连接硬上限时本次 `exit(1)`，由钩子（独立进程）后台装完写哨兵 → 下次连接/会话**确定性自愈**（绝不再「死锁到要人手动跑」）。取代了旧的「被动轮询哨兵 28s 等不到即放弃」。
  - `mcp/_deps.mjs` = 用锚定 `${CLAUDE_PLUGIN_DATA}` 的 `createRequire().resolve`（标准 `node_modules` 树查找，含进程启动后才建的目录）+ `import(pathToFileURL())` 解析 SDK/zod 的 shim。
  - `mcp/intercom-server.impl.mjs` = 工具 server 真实现（导出 `buildServer`/`handlers`/`runStdio`/`startBeatLoop`）；`mcp/channel-server.impl.mjs` = channel 推送泵引擎（导出 `pump`/`subscribeKeyspace`/`armChannelPump`，由 `runStdio` 在连接后武装、同进程，不再自建 server）。
- **本地 dev**：`cd plugins/intercom && npm install` 后 `npm test`（默认 `bun test`）或 `npm run test:node`（`node --test`，兼容）；测试在 `plugins/intercom/tests/`，从插件内 `node_modules` 解析依赖。无 `CLAUDE_PLUGIN_DATA` 时 bootstrap 视为 dev、依赖在仓库 `node_modules`。
- **`plugins/intercom/lib/messages.mjs`** = **agent/用户面共享文案的单一来源（双语 zh/en）**：每条文本一个 `{zh,en}` 对，`config.lang()`（`CLAUDE_PLUGIN_OPTION_LANG`，zh 默认/en opt-in）全局选语言，解析器 `L({zh,en})` 缺 en 回退 zh。静态串为访问器函数（`descSend()`/`noPeers()`…），带变量者为解构参数函数（`sentP2p({from,to,id,expects_reply})`…）；多片+循环装配用 vendored **Eta 4.6.0**（`plugins/intercom/lib/vendor/eta.mjs`，零依赖，`autoEscape/autoTrim:false`）的 `compilePair` 模板（`listBlock`/`deliverBatch`/`lockProgressInjection` 等），persona 为 JS 模板装配。语境变体各保独立单元、绝不揉（`别并`）。详见 [`docs/archive/messages-centralization-followups.md`](archive/messages-centralization-followups.md)。

## 4. 作用域与锚定（`plugins/intercom/lib/paths.mjs`）

两个会话"互为同伴" ⟺ 解析出的 intercom 锚相同（Redis 后端则 ⟺ namespace 相同，§5）。

- **默认 `repo`**：锚定 git 公共根（`git rev-parse --git-common-dir` 的父）→ 同仓库所有 worktree/克隆/机器共享一个 intercom 空间（跨机协作主路径；namespace=git 根提交哈希，跨机稳定，§5）。
- **`worktree`（opt-in，`SCOPE=worktree`）**：git 仓库内，从 git 根向当前目录找到的第一个 `.claude` 作锚（同工作树子目录共享）；非 git 用项目目录。同一仓库不同 worktree **隔离**。

会话本地 FS 标记目录：`<锚>/.claude/intercom/`（阶段1 收口后域数据全在 Redis；此目录现仅留会话本地标记文件，如 `.watch/<sid>.pid` idle-watcher 单例 pid——本机作用域、非跨机域数据。channel-centric A1 已删 `.channel/<sid>.live` 频道活性标记，去重子系统蒸发）。

## 5. 存储抽象层（`plugins/intercom/lib/storage/`）

领域逻辑全部 over **6 个 Store 端口**（不碰 `readdir`/`unlink`/Redis 命令）；端口经单例工厂 `storage/index.mjs` 取，直返对应 Redis 适配器。**Redis 是唯一后端**（跨机·原生 pub/sub）——阶段1 收口已删除 FS 后端与后端选择层（无 sqlite、无回退）。`STORAGE_BACKEND` 不再是后端开关，仅作「redis 地址内联旋钮」（`conn.redisUrl()` 解析其 scheme）。

### 5.1 端口与 Redis 后端

| 端口 | 关键方法 | 职责 |
|---|---|---|
| `MessageStore` | `post(ch,msg)→{order}`、`list(ch)`、`maxId(ch)`、`claim(sid,id)`、`deleteMessage`、`listInboxSids`、`deleteInbox(sid)` | **信箱消息读写（R2 后仅 inbox）**；`ch`=`{kind:'inbox',sid,box:'new'|'cur'}`（按会话 sid keyed，§5.3）。流四原语经内部 **streambase** 基座，`claim`（new→cur maildir 单胜出）为 inbox 专属、不进 streambase |
| `RoomStore` | `post(rid,msg)→{order}`/`list(rid)`/`maxId`/`deleteMessage`、`register/unregister/exists/listRooms`、`meta/metaSet/deleteRoom`、`members/memberCount/isMember/removeMember/memberRooms/purgeMemberSid`、`addMemberWithBaseline(rid,sid)→{added,baseline}`、单游标 `readWatermark`/`advanceWatermark`（原子 CAS：单调 max + 返回赢/输，驱动 claim-then-emit 去重）/`writeWatermark`（普通写，测试/基线用）/`deleteWatermark` | **关于房间的一切（R2 新建端口）**：room 流（经 streambase）+ 注册/meta + 成员双向图 + per-(会话,房间)**单一共享游标** `room:cur:<sid>:<rid>`（channel + 钩子共享，§7a/§8）。**广播=项目室 `__project__` 走 `RoomStore.post`**（B2）。`addMemberWithBaseline` 单 EVAL 全原子（写单游标基线，§5.5 / §7a） |
| `SessionStore` | self+liveness：`register(sid,fields)`/`beat(sid)`/`freshness(sid)`/`readSelf(sid)`/`listSelf()`/`listFresh()`/`purgeSelf(sid)`、status `setStatus/getStatus(sid)`、cont `readChain/bumpChain/resetChain/deleteChain(sid)` | **会话级 per-sid scalar 单一所有权（R3 新建端口）**：self 主记录 `session:self:<sid>`（含 alias/ts + status_text/status_ts；**status 并入 self**）+ **beat 子键 `session:self:<sid>:beat`**（裸服务端 epoch-ms 数值，专用服务端 TIME Lua 写——写分离、读合并）+ cont `session:cont:<sid>`（经内部 kvbase）。status 随 self 由 `purgeSelf` 一并清（无独立 `deleteStatus`）。被 `gcDeadSessions` 清的 per-sid 状态全归此端口（§6） |
| `AliasStore` | `claimIfAbsent(name,rec)`/`read(name)`/`sidForAlias(name)`/`preempt(name,expectedVersion,rec)`/`releaseIfVersion(name,expectedVersion)`/`listClaims()` | **别名注册表（寻址 + 展示名；R3 新建端口，阶段4 重写为 HASH）**：单 HASH 键 `<prefix>aliases`，field=别名名 → `{version,sid,claimed_ts}`（一名一字段＝天然「同名一活跃版本」不变量）。**version 取代随机 lease 做 CAS 守卫**（claim 落 version=1、抢占 preempt 落 version+1、释放 releaseIfVersion 仅当 version 仍符才删）。由独立 `gcAliasClaims`（HGETALL + version 守卫 HDEL）清（§7a） |
| `LockStore` | `tryCreate(id,rec)`、`read/list/remove(id,lease)/steal(id,lease)`、`handoff(id,lease,newHolder,newLease,newTs)`、订阅 `subscribe/unsubscribe/listSubscribers/listSubLockIds`、`acquireExclusive(...)` | 资源区段锁 + 订阅落盘（§11） |
| `WatchPort` | `waitForChange({targets,predicate,onTick,tickMs,timeoutMs,signal})→{why}` | 阻塞条件等待（idle 唤醒/锁/应答的底座，§10）；Redis keyspace 通知 + 轮询兜底 |

- **后端**（`storage/index.mjs`）：恒为 Redis——`getMessageStore/getRoomStore/getSessionStore/getAliasStore/getLockStore/getWatchPort` 经 `singleton` 直返对应 redis 适配器；`backendFor()` 保留导出但恒返 `'redis'`（供仍调用的代码路径如 find-session 走单路径）。redis 适配器**静态 import 但零依赖**——首次方法运行时才经 `conn.mjs::getRedisClient()` 建连。**命令客户端按 runtime 选**（`getRedisClient`）：**bun → 内置 `Bun.RedisClient`（经 `lib/bun-redis-compat/` 这个独立 node-redis 兼容 shim，加载 0ms、原生 Zig、connect+首命令 ~0.6ms）；node → `@redis/client`**。shim 把 RESP3-vs-RESP2 返回形状归一（`hSetNX/hExists/sIsMember/expire`→bool、`exists`→数字、`zRangeWithScores`→`[{value,score}]`、`time()`→Date 等），适配器代码零改、双 runtime 等价（全套 contract 测试 bun 跑在 shim 上验证）。**keyspace pub/sub 连接另走 `getKeyspaceSubscriber()`（恒 `@redis/client`）**——Bun 原生 pub/sub 不支持模式订阅 `pSubscribe`，而 pump 需 `room:*:z` 模式订阅；仅 server 侧 pump 调用、一次性加载 `@redis/client`（钩子纯命令、零 pub/sub → bun 上永不加载 redis 包）。`bun-redis-compat` 仅依赖 `bun` 内建、零项目内部 import，**面向未来抽成独立可发布包**（见 `lib/bun-redis-compat/README.md`）。**内部基座 `kvbase`/`streambase`**（不出现在 `get*Store` 工厂，R3 后 **KvStore 降为内部 kvbase、LivenessStore 并入 SessionStore**）：`kvbase`=单 JSON 记录 RMW 原语（可经 `createKvBase({keyOf,scanPrefix})` 注入自有键 schema；被 SessionStore cont、RoomStore 单游标与 meta 复用）、`streambase`=消息流四原语 + 内部独占全局 `msg:seq`（被 MessageStore inbox 流与 RoomStore room 流共用 → 跨流单调全序）。**AliasStore 自持 HASH 原语**（不经 kvbase：单 `<prefix>aliases` HASH 的 `HSETNX`/`HGET`/version 守卫 `EVAL`），**SessionStore 的 self+status 用专写 Lua、beat 用 TIME Lua**（亦不经 kvbase）。
- **启动期 fail-fast**（`assertBackendReady`）：总是探测一次 Redis 连接，不可达即抛清晰错误——MCP server（`runStdio` 的 `connect` 前）非零终止、hook 入口（`lib/backend-guard` 的 `assertBackendOrExit`）`exit 0` 快速退出。避免带病运行逐操作报错、及 redis 不可达时挂起。
- **部署现状**：`STORAGE_BACKEND` 是 **userConfig 旋钮**，**仅作 redis 地址内联**（单旋钮吃 scheme：`redis` / `redis://host:port` / `rediss://...`，redis 地址内联进取值，不再有独立 `REDIS_URL`；旧的 `fs` 值现等价于「默认本地 redis 地址」、不再切换后端）——`plugin.json` 声明 → CC 自动注入到 MCP server 与钩子；`.mcp.json` 的 `chat` server `env` 亦显式转发（双保险）。`conn.redisUrl()` 从取值解析连接地址（含 `://` 用之、否则默认本地 `redis://127.0.0.1:6379`）。`INTERCOM_NAMESPACE` 仍为 env-only 高级旋钮。

### 5.2 `_order` 令牌（排序/游标的统一基准）

所有排序、投递游标、channel 去重一律按 **`_order` 令牌**（不再按 `msg.id`）。`publish` 返回 `{order}`、`list` 每条盖 `_order`：

- **Redis**：`_order = 全局 INCR seq`（`msg:seq`，到达全序）→ 抗跨机墙钟偏移（ULID 内嵌各机时钟会错序，seq 不会）。

`msg.id`（ULID 串）仍用于 `claim`/去重身份。

### 5.3 数据布局（Redis 键）与跨机

| Redis 键 | 内容 | 说明 |
|---|---|---|
| `<ns>:room:<rid>:{z,h}` | 房间消息流（§7a 命名聊天室 + 项目室；**RoomStore 拥有**）| ZSET(score=seq)+HASH(id→JSON)；`_order`=全局 `msg:seq`（私信/房间同一单调全序）；`rid`=房间名（不可变唯一 id）。**广播=项目室 `__project__`**（B2）：`{kind:'broadcast'}`/`to="broadcast"` 走 `RoomStore.post('__project__',…)`，键基址即 `room:__project__`，无独立 `msg:broadcast` 流 |
| `<ns>:room:index` / `<ns>:room:<rid>:meta` | 房间注册 / 元数据 | `room:index`=SET of rid（含 `__project__`；R2 前名为 `rooms`）；`meta`=HASH `{description, created_ts, creator_sid, closed}`（`closed='1'` 标解散，仅禁新 send、历史保留；`__project__` 不可 closed） |
| `<ns>:room:<rid>:members` / `<ns>:room:member:<sid>` | 房间成员 / 会话所在房间（正向 / 反向）| 均 SET（成员集 of **sid**、所在房间集 of rid；反向键 R2 前名为 `member:<sid>:rooms`）；`__project__` 含全体（SessionStart auto-join）；pump/钩子按反向 `room:member:<sid>` 快查本会话成员房间 |
| `<ns>:room:cur:<sid>:<rid>` | per-(会话,房间)**单一共享游标**（§7a/§8）| **一个键**（单 JSON `{order}`，经 kvbase 形态）：channel（实时泵）与钩子（生命周期补课）**共享**此游标、各经**原子 CAS**（单调 max + 返回赢/输，驱动 claim-then-emit 去重）Lua（`advanceWatermark`）推进——`wake` 不再分轨（降为打断标志）。**广播游标即 `rid=__project__` 的此键**（B2）。基线由 `addMemberWithBaseline` 单 Lua 写（空房=0、非空房=加入瞬间 max）。**旧 `room:cur:chan:<sid>:<rid>` / `room:cur:hook:<sid>:<rid>` 双键已取代**——仅由迁移回退（`readWatermark` 在单键缺失时读 `min(旧 chan, 旧 hook)` 播种后删除旧对，§7a/§8）读取 |
| `<ns>:msg:inbox:<sid>:<box>` | 点对点(maildir 语义) | **按会话 sid keyed**（非别名，见下）；`new`=未读、`cur`=已读；`claim` 即 new→cur（含 `claimed_ts`），单 Lua 原子搬移（永不 new∩cur） |
| `<ns>:session:self:<sid>` | sid→别名 + status（self 主记录）| **self 主记录**（SessionStore 单端口拥有；R3 前名为 `kv:self:<sid>`）：`{ alias, version, ts, status_text, status_ts }`——**status 已并入此记录**（阶段3，删独立 `session:status:<sid>` 键族；`setStatus` RMW patch 这两字段、`getStatus` 直读），`version` 取代随机 lease 作别名注册表代次（reader 知代次）。**耐久无 TTL**（靠 30 天 `gcDeadSessions` 物理清，§12）。**beat_ts 不在此记录**——已物理搬到独立 `:beat` 子键（下行）。**键用两段 `session:self:`**（非裸 `session:<sid>`）——使 self 的 SCAN 不串扫 `:beat` 子键/`session:cont:` 兄弟键（按结构化分区剔除） |
| `<ns>:session:self:<sid>:beat` | 存活 beat（裸数值）| **beat 子键**（SessionStore 拥有，阶段2 从 self 字段拆出）：裸服务端 epoch-ms 数值（由 register/`beat` 经服务端 TIME Lua **专写**，写分离）。**无 TTL**（靠 `gcDeadSessions` 随 self 一并物理清，`purgeSelf` 删 self + beat 两键）。`listFresh`/`freshness` 单读它算存活新鲜度（§10.1）。拆出动机：消除「通用 kvbase RMW 绝不碰 beat_ts」铁律——self 的 status RMW 物理碰不到 beat |
| `<ns>:session:cont:<sid>` | 续跑链计数 | Stop 续跑链计数（`CONTINUATION_CAP` 约束；SessionStore 拥有，R3 前名为 `kv:cont:<sid>`，incr 原子自增）|
| `<ns>:aliases` | 别名注册表（HASH）| **单 HASH 键**（AliasStore 拥有，阶段4 重写：原分散 `alias:<别名>` 键族并入此一 HASH）：field=别名名 → `{ version, sid, claimed_ts }`，**一名一字段＝天然「同名一活跃版本」不变量**。`version` 单调递增作 CAS 守卫（取代随机 lease）；alias→sid＝`HGET aliases name`，sid→alias 读 `self:<sid>.alias`（self 是真源、无反向索引）。**寻址真值源**（send/query 经 `sidForAlias` 解析收件/视角别名→当前持有者 sid）。由 `gcAliasClaims`（HGETALL + version 守卫 HDEL）回收 |
| `lock:<lockId>` | 资源区段锁（§11） | 持有别名 + 租约 + `ns`（op/path）；交接=原子替换 |
| `locksub:<lockId>:<sid>` | 锁订阅（§11） | 订阅者 `{alias,sid,ts}`（FIFO）；释放方据此 notify/handoff |

- **内部存储一律按 sid keyed，alias 仅作展示名 + 寻址句柄**：信箱（`msg:inbox:<sid>`）、状态（self 记录的 `status_text/status_ts`）、游标/self/cont 全 key by **会话稳定 sid**（`CLAUDE_CODE_SESSION_ID`）。**根因**：别名会被回收复用（alias-claim），非稳定身份——曾经 `msg:inbox:<别名>` 下，别名被新会话回收后会**继承旧持有者的信箱**；改 sid-keyed 后每会话有自己 sid 的信箱/状态，根除此问题。**寻址边界做 alias→sid 解析**：`send(to=别名)` 经 `alias-claim.sidForAlias` 把收件别名解析为**当前持有者 sid**、投到 `inbox:<sid>`（**身份解析不到**＝未认领/未知身份→`targetOffline` 抛错；**解析到即投递成功**＝别名仍认领即入队 `inbox:<sid>`，**在线**时由 channel 推送/钩子即时送达、**离线**（会话 beat 陈旧）时入队待其下次活动或会话恢复（resume 同 sid）时由钩子送达，真死会话残留由 death-GC 清；回执标注收件人**在线/离线**，**离线非失败**——用户裁定：在线态只标注、不作投递门）；会话读**自己 sid** 的信箱（`collectPending`/`hasUnread`/channel pump/reply 匹配皆按 `sessionId()`，不再先解析自己别名）；`query(as=别名)` 解析该别名当前 sid 读其信箱；`repliedRefsBy` 解析 senders 别名→sid。消息 `from` 字段仍存 alias（展示快照）。display（`list`/状态展示）时 sid→alias（经 `onlineAliases` 的 alias↔sid）。
- **消息携带 `from_sid`，投递自跳过按 sid（H2，§17）**：每条消息（`send` 私信/广播/室消息 + presence）除 `from`=发送者别名（展示快照）外，携带 **`from_sid`=发送者会话 sid**（`send` handler 注入 `sessionId()`、presence 注入操作者 sid，落 Redis HASH 随消息体）。**投递自跳过（pump/`scanPending` 的「不投/不越过自己发的」）一律按 `m.from_sid === 本会话 sid` 比较，不再按 `m.from === 别名`**。**根因**：别名会被回收复用——别名 X 被会话 S1 用过、释放、S2 又认领 X，则 S2 投递时会把 S1 当年发的、`from=X` 的室消息误判成「自己发的」而跳过/越过 → 丢失（极窄：别名须被回收且旧消息未消费，但确是正确性洞）。sid 是会话稳定身份、永不复用，按 sid 自跳过根除此误判。**`from`（别名）仅作展示**；`query(sender=别名)`/`repliedRefsBy` 的**按发送者过滤仍按别名**（那是「按别名意图查询」、非会话身份自跳过）。无 compat 负担：旧消息无 `from_sid`（新代码恒写）→ self-skip 读到 `undefined` 退化为「不跳过」（宁可重投不漏投，与既有容忍一致）。

- **原子写**：单 Lua（Redis 单线程仲裁）。
- **跨机正确性**：① `_order=seq` 全序；② liveness 全部时间取服务端 `redis.call('TIME')`（单时钟）；③ 键前缀 namespace=跨机稳定 **repoKey**（`INTERCOM_NAMESPACE` || git 根提交哈希前 16 hex || `local`），`{repoKey}` 哈希标签使同 namespace 键落同 slot；④ publish/claim/lock 全单 Lua 原子。
- **惰性创建**：只在实际写入时建；只启动不收发的会话仅登记 `self`。
- **哈希标签 = 单 slot 架构约束（显式）**：intercom Redis 是「单实例 / 单 slot」假设。键前缀 `intercom:{<namespaceKey>}:` 的哈希标签 `{<namespaceKey>}` 使**同一 namespace 的全部键落同一个 cluster slot**（`<sid>:<rid>` 等在 `}` 外的段不影响 slot 计算）。这是多键 Lua 原子的前提——`publish`（INCR `msg:seq` + ZADD + HSET 跨多键）、`acquireExclusive`、`addMemberWithBaseline`（跨 `room:z`/`room:members`/`room:member:<sid>`/`room:cur:*`）等核心正确性原语全靠同 slot 才能单 Lua 原子。**横向扩展靠多 namespace 分片**（不同 repo 天然不同 namespaceKey → 不同 slot），**非单 namespace 内分片**。设计取舍：多键 Lua 原子（核心正确性来源）优先于臆测的 cluster 扩展。
- **flush-safe 假设（给未来的警示）**：当前键名体系（含 R1–R4 的键名重构）建立在「**pre-deployment、无持久用户数据、可 FLUSHDB namespace**」之上——故改键名无需迁移脚本 / RENAME / compat 层，旧键名（如 `kv:self`/`kv:status`/`kv:cont`/`kv:alias`/`kv:roomcur`/`rooms`/`member:*`）在开发 Redis 里成无害孤儿（新代码不碰，可手动 `SCAN+DEL` 清）。**未来若已上线再做键名重构，不可盲目 FLUSHDB**——须迁移已部署的持久数据（私信 / 房间史 / 锁 / 别名认领）。
- **keyspace 通知 db 号从 URL 解析**：pump / WatchPort 的 keyspace 订阅通道前缀 `__keyspace@<db>__:` 的 `<db>` 由 `conn.mjs::keyspaceDb()` 从 redis URL 的 path 段解析（`redis://host:6379/3` → db 3，无 path → db 0），单一真源 `keyspaceChannelPrefix()` 供 `watch.mjs` 与 `channel-server.impl.mjs` 消费。**`keyspaceDb()` 与 node-redis `createClient({url})` 同源**：node-redis 用 `Number(pathname.slice(1))` 取 db 并经 redis `SELECT` 落整数（浮点向下取整），`keyspaceDb()` 照搬该语义，使 keyspace 通道 db 恒等于 node-redis 实际 SELECT 的 db——硬编码 `__keyspace@0__` 会在非 0 db 下漏掉一切通知（退化纯轮询），此解析消除该隐式 db0 契约。
## 6. 身份、在线发现与二态存活

- **别名**：SessionStart 为每会话生成可读别名（如 `amber-fox`），写 self 主记录（`identity.mjs::writeSelf` 经 `SessionStore.register` 原子建 self + beat 子键——beat 为服务端 epoch-ms 数值，避免 ISO 串令 Lua 算术报错）。平台注入 `CLAUDE_CODE_SESSION_ID`，故 `send`/`status`/`lock` 不收模型自填的 `from`——服务器经 `resolveAlias`（`identity.mjs`）从注入 sid 解析别名后自动回填，回执也回显该解析别名。**MCP server 是别名注册的「主动确保者」（自愈，与 §14 deps bootstrap 同模式）**：注册序列抽成共享 `identity.mjs::ensureSessionRegistered(sid)`（`readSelf`→re-claim 或 `pickAndClaimAlias`→`writeSelf`→`joinProjectRoom`，幂等、保持原 SessionStart 行为）；`resolveAlias` 先短轮询现有记录（~2s，给在途 SessionStart 时间）→ 仍无则**自己调 `ensureSessionRegistered` 注册并返回别名**，不再抛终态「别名尚未就绪」。**根因（CRITICAL 真机 bug）**：别名注册原本只在 SessionStart 钩子单发一次；冷启竞态那一发若没打中（`assertBackendOrExit` 在 redis/deps 未就绪那刻优雅退出、不注册），会话此后永久「别名未就绪」、整插件看似全坏、无恢复路径。改为主动确保者后，任何工具调用解析别名找不到记录即自愈补注册——单发不再是唯一注册时机。**进程内 single-flight**：同一 stdio server 进程（一进程一 sid）多个 handler 并发触发自愈时，用 module 级 `Map<sid,Promise<alias>>` 去重在途注册，并发调用 await 同一 promise，避免各认领一个别名产生孤儿。redis **真**不可达时 `ensureSessionRegistered` 内 store 操作如实抛（不吞成静默）。**别名注册表（HASH + version）**：别名统一进单 HASH `<prefix>aliases`（field=别名名 → `{version,sid,claimed_ts}`，一名一活跃版本），`version`（单调递增）取代随机 lease 管注册表代次、复用追踪与 GC 守卫（§5.3/§7a）。**内部身份一律收口到 sid**：别名是展示名 + 寻址句柄、非内部存储键——内部信箱/状态/游标/锁 holder 全按 **sid**（§5.3/§11），别名经 `alias-claim`（`HGET aliases name`→当前持有者 sid）在寻址边界解析——别名可回收复用故非稳定身份，sid（`CLAUDE_CODE_SESSION_ID`）才是会话稳定 id。
- **二态存活**（`sessions.mjs::aliveStateFromRec`）：**合并后的 chat MCP server（含推送泵）周期 `beat`（~15s，`startBeatLoop`）是唯一续命存活源**（§10）；SessionStart 打首次 beat 作冷启播种（一次性、自过期，非续命）。钩子**不再打 beat**——合并后 `online`/ONLINE 据此诚实反映「合并 server 活着＝能收 `wake:true` 推送」；若钩子按工具活动续命，会在「server 死、CC 仍跑别的工具」时把会话假续成在线（实则收不到推送）。存活收敛为**两态**：**本机进程注册表 PID 死（`deadLocalSids`）→ 即时 `DEAD`**（保留快路径，用户明确选定）；否则纯按 beat 新鲜度判 **`ONLINE`**（beat 在单一窗口 `LIVENESS_TTL` 内）/ **`DEAD`**（超窗或无 beat）。**删 `AMBIGUOUS` 中间态、删本机活 PID「救活陈旧 beat」路径**——合并 server 每 15s 必 beat，beat 陈旧 ⟺ server 死，没有「空闲所以 beat 稀疏」这回事，故「本机活 PID + 陈旧 beat」不再保守视活、直接 `DEAD`（核心语义反转）。存活查询按 sid：`aliveStateBySid(sid)`/`lastBeatBySid(sid)`（§11 锁回收据此）。窗口由单一 `LIVENESS_TTL`（默认 45s ＝ 3 个 15s beat 容差）取代旧 `HEARTBEAT_TTL`+`SESSION_DEAD_TTL` 双阈值（§13）。**保留 PID 快路径＝保留对 `~/.claude/sessions` 未文档化格式的依赖**（用户选定，换本机崩溃即时判死）。
- **在线发现（枚举倒置）**：真值源 = `SessionStore.listFresh()`（`sessions.mjs::onlineAliases` 筛同作用域 + 有别名 + `!== 'DEAD'` 即在线）；`~/.claude/sessions/<pid>.json` 进程注册表退为**本机 DEAD 快路径**（`process.kill(pid,0)` 验活），破除"枚举依赖注册表"的循环。
- **韧性降级**：注册表有 `.json` 却无一具期望结构（疑似平台升级改格式）→ `registryLooksStale()` 真，`list` 给"在线发现可能已失效、请更新插件"提示。收发不受影响。

## 7. MCP 工具（server 名 `chat`；`mcp/intercom-server.mjs`）

解析后工具 id 形如 `mcp__plugin_intercom_chat__<工具>`。

| 工具 | 作用 | 要点 |
|---|---|---|
| `send` | 发消息 | `to`=`"broadcast"`/身份/`"#房间名"`（前缀消歧：`#`=聊天室、`broadcast`=项目室，其余=私信身份；**身份=同伴别名或会话 sid，可选 `@` 前缀**，§7a）；`reply_to` 填 `#编号` 表线程；`expects_reply` 标期待回应（§10）；`wake` 标"应唤醒 idle 收件人"（**默认按目标**：私信默认唤醒、广播/房间默认不唤醒——惊群守卫；显式 `wake`（含 `false`）覆盖；`wake` 现仅作打断标志、非投递路由键——channel 的 WAKE GATE 据它决定本批是否值得推，§8）；body 默认不限（`MESSAGE_MAX_CHARS`）；广播受 `BROADCAST_MIN_INTERVAL` 限频（发方 `from` 由服务器从会话 sid 解析、不接受模型自填，见 §6）。**回执报在线态**：私信标收件人在线/离线（**离线也投递**＝入队待其活动/恢复时送达，非失败，§5.3）；广播/房间附 `<online>/<count>` 在线计数（房间 members SET ∩ `onlineAliases`，事实计数、不保证含发送者；busy/idle 轴无信号，仅「能收」在线，§10.1） |
| `list` | 一站式态势概览 | 四区块：①在线同伴（每条附状态精简绝对时间 + 顶部"当前时间"锚点；注册表疑似失效给降级提示）②**待处理消息（只读，`collectUnreadSummary(sid)` 复用 `scanPending`）**：未读私信计数 + 未读房间消息计数 + 其中期待回应数 + 最近 3 条（带 `#短号`）；**只读——绝不移动游标/绝不 claim**（同 `query` 纪律），空则整块略 ③当前活动资源锁（持有者/存活态/订阅者，无锁则整块略——原 `lock_list` 并入此处）④我加入的房间（含项目室，经 `memberRooms(sid)` 反向索引取，无房间则略） |
| `status` | 更新自身任务简述 | 原子覆盖；任务转向/完成时诚实更新 |
| `query` | 查广播/私信/房间历史 | `channel`（`broadcast`\|`inbox`\|`room:<rid>` 三选一、不混）+ `as`（视角身份，留空=自己；**别名或 sid，可选 `@`**；未知身份报错）+ 过滤 `sender`（同为身份）/`unanswered`/`contains` + 分页（游标 `before`/`after` 或 `offset`，`limit`≤100）；每条 `#编号`、精简绝对时间、`↩#回复号`，有更多时尾附下一页锚点；**只读、不移动、不推进游标**（亦即房间加入后的补课通道，§7a） |
| `list_rooms` / `list_room_members` | 房间只读（§7a） | `list_rooms` 列房间目录（名+描述+成员数+我是否在内），按 `as` 视角过滤（视角身份=别名或 sid，可选 `@`；留空=我的房间 / `<身份>`=该同伴加入的房间 / `__project__`=全部，与 `query` 的 `as=` 同轴；未知身份报错）、`search`（rid/描述子串，大小写不敏感）搜索；`list_room_members` 列某房间成员（sid→alias 展示） |
| `manage_room` / `update_room_members` | 房间写（§7a） | `manage_room(room, description?, closed?)`=建房（创建者自动加入+发 join presence）/改描述/置 closed（解散）；`update_room_members(room, add?, remove?)`=收编 join/leave/invite/kick，每真增删发 wake:false presence；权限全开放、`from` 由 sid 解析 |
| `lock` | 资源区段锁（§11） | `lock(action="acquire"\|"release"\|"subscribe"\|"unsubscribe")` + 目标 `op`/`path` 二选一（独立命名空间）；`release(notify="one")` 原子交接；✅/❌ 明示持有；活动锁的只读查看并入 `list` 的「活动资源锁」区块（不再有独立 `lock_list` 工具） |

- **线程化**：每条前缀 `#xxxxxx`（ULID 末 6 位 `shortRef`）；有 `reply_to` 显示 `↩#xxxxxx`。
- **时间**：对外统一 `timefmt.mjs` 渲染**精简绝对时间**（`[YYYY-]MM-DD HH:MM:SS` 含秒，仅跨年带年份，不用相对形式）+ fresh"当前时间"锚点；SessionStart 注入会话启动时间。

## 7a. 房间模型（命名聊天室 + 项目室；`lib/room.mjs` 域层 + `RoomStore`（`lib/storage/redis/room.mjs`）端口）

三层消息模型统一在房间机制上：**私信（1-1）/ 命名聊天室（命名子集）/ 项目室 `__project__`（全员自动加入=广播）**。命名聊天室与项目室同构、共用房间投递/水位/GC——B2 后**广播已并入项目室**，无独立 broadcast 路径。

- **项目室 `__project__`=广播（B2）**：`rid="__project__"` 是保留房间，固定描述「项目级，全员自动加入（广播）」。**`to="broadcast"` 是 `#__project__` 的便捷别名**（寻址前缀：`@`别名/`#`房间/`broadcast`=项目室）；`send(to="broadcast")` 发项目室流（`room:__project__:z`），`query(channel="broadcast")` 查项目室历史。**SessionStart 自动 `add` 本会话进 `__project__`**（§9）——写 join 基线（不回放）+ 发 wake:false「X 加入项目室」presence（每会话一次）。广播=项目室成员经房间路径投递：channel pump 与钩子共享单游标（与命名室同机制，§8）。`__project__` **不可 closed**（项目室不可解散，`manage_room` 守卫 + 寻址正则 `/^[a-z0-9].../` 天然挡 `_` 前导）；手动 leave/kick 会被下次 SessionStart auto-rejoin 撤销（短暂无害，§5/P3）。
- **寻址契约（房间名即不可变唯一 rid）**：`#<房间名>` 中的房间名**就是** rid，直接寻址、无 name→rid 索引、无改名断链。`manage_room` 建房时房间名即定终身、不可改名（只能改 description）、全局唯一（重名建房=操作已存在房间，不新建）。约束 `/^[a-z0-9][a-z0-9_-]*$/`（与别名同形，寻址靠 `#`/`@`/`broadcast` 前缀区分）。寻址消歧在 `send-core`：`to.startsWith('#')`→房间、`"broadcast"`→项目室 `__project__`、裸名→私信，无隐式回退。
- **身份输入统一模型（`identity.mjs::resolveIdentity`）**：凡收「同伴身份」的输入位——`send` 的 `to`（私信）、`query` 的 `as`/`sender`、`lock` 的 `to`（交接目标）、`update_room_members` 的 `add`/`remove`、`list_rooms` 的 `as`——**统一接受 同伴别名 _或_ 会话 sid，可选 `@` 前缀**（`@`=「这是同伴」标记，类比 `#房间`，剥除后无语义差）。`resolveIdentity(x)→{sid,alias}`：**别名优先**（`sidForAlias` 命中→该别名+持有者 sid）→ 否则当已知 sid（`aliasForSession` 反查展示名）→ 都不是则 null。**未知身份的语境化报错**：`as`/`sender`/`list_rooms.as`→`unknownIdentity`；`send.to`→`targetOffline`；`add`→`roomMemberOffline`；`remove`→幂等跳过；`lock.to`→退化 FIFO/all（交接目标是订阅者择一、非错误）。charset 守卫 `/^@?[A-Za-z0-9_-]+$/`（sid 含大写 ULID；禁 `/` `:` `.` 控制字符 → 绝不当 redis key），zod `identityField` 协议层先拦、`resolveIdentity` 纵深复核。`from`（发方）永远由服务器从注入 sid 解析、不收用户输入，不经此。
- **成员管理（全开放权限）**：`update_room_members(add/remove)` 收编 join/leave/invite/kick——任何成员可增删任何人（协作信任模型，同 lock advisory）；`from` 由 sid 解析（不接受自报），`add`/`remove` 的目标别名经 `sidForAlias` 解析为当前持有者 sid（成员集 of sid）。`manage_room` 建房把创建者自动加入。
- **presence（背景室消息）**：每个 add → 「X 加入房间」、每个 remove → 「X 退出房间」作 **wake:false 背景室消息**发往该房间（`from`=操作者展示名、`from_sid`=操作者 sid、body 中 X=被增删者展示名）；成员活动时由钩子投递、不惊群、进房间历史。**操作者自跳过按 `from_sid`**（自己不被自己的 join/leave presence 唤醒/投递；invite/kick 时 `from_sid`=操作者 sid 而非被增删成员 sid，故被踢者仍能收到「X 移除 Y」、操作者不收）。**在线/离线 ≠ 成员身份**：成员身份跨离线持久，下线只是 liveness 变化（`list` 显示），**不发 leave**；死会话由 death-GC 静默清成员条目（消解「死亡 leave from 无法解析」悖论）。
- **加入不回放（join 基线=房间当前 max）**：`addMember` 真新增时把该 (sid,rid) **单游标基线**写为房间当前 `maxId`——加入即「从现在起听」，不自动注入历史。补上下文用 `query(channel="room:<rid>")` 显式读未 GC 的房间历史（回放与历史可达解耦）。**R2 后该写由 `RoomStore.addMemberWithBaseline(rid,sid)` 单 EVAL 全原子完成**（取基线 ZREVRANGE + SADD 探真新增 + 条件写单游标基线（一个键，非两个）+ 反向 SADD 标可见，空房基线=0），把「C1 基线先于可见」从域层调用顺序纪律升格为单 Lua 原子性质（§5.5）。
- **解散=封闭（closed），非删除**：`manage_room(room, closed:true)` 标 `closed` → 此后 `send` 到该房间报错（拒发），但历史照常保留（受 §12 房间保留期 GC），成员仍可 `query` 补读、可 leave；`closed:false` 重开。
- **per-(会话,房间)单一共享游标**：`room:cur:<sid>:<rid>`（channel 与钩子**共享**，各经原子 CAS（单调 max + 返回赢/输）`advanceWatermark` claim-then-emit 推进；R2 前为 `kv:roomcur:chan/hook:*` 双键，现已坍缩为单键）。投递不再按 wake 分轨：钩子先 CAS 认领、抢到才投 `_order>cur` 中**一切未读**（含 wake:true 兜底、跳过自己发的），CAS 赢即把游标推到该条；channel 在批次含 ≥1 可投 wake:true 时**逐条 CAS 认领—抢到才推**整批（搭便车 wake:false）。**广播游标即 `rid=__project__` 的此键**（B2：旧 `bccur:chan/hook` + `cursor.mjs` 已删，广播收口进房间单游标）。`RoomStore` 拥有此键（吸收原 `lib/roomcursor.mjs`，R2 后该文件已删）。

## 8. channel 推送泵（并入 `chat` server，同进程；泵引擎 `plugins/intercom/mcp/channel-server.impl.mjs`）

合并后 channel 推送泵**不再是独立 server**——它并入 `chat`（§7）这一个 MCP server：统一进程同时注册工具 + 声明 `claude/channel` 能力 + 跑推送泵 + 打 beat。`buildServer` 在构造期声明 `experimental.claude/channel`（与 registerTool 自动声明的 `tools` 能力 SDK-merge 并存；参照 claude-relay 单 server 即 tools + claude/channel），`runStdio` 在 `connect` 后 fire-and-forget 调 `armChannelPump(server, sid)` 武装泵（`resolveAlias` + keyspace 订阅 + 短轮询兜底）。把同伴新消息**实时 PUSH** 进上下文（`<channel source="channel">` 事件）。回复同伴走 `chat` 的 `send`（早期的 `reply` 工具已折叠进 `send`、删除）。**合并动机**：beat（存活）与推送泵从此同源——`online` 诚实反映「能否及时收到 `wake:true` 推送」，并消解了 beat 信号在「能收推送」与「能动手」两问题间的过载（该过载本源于原两进程可独立故障）。

- **推送泵（`pump`，经 `withKeyLock('pump:'+sid)` 串行）**：**Redis keyspace 通知**触发（`subscribeKeyspace`，~50ms 去抖）+ ~2s 短轮询兜底 tick。Redis 单后端下 `send` 是纯 Redis `publish`（ZADD `room:*:z` / `msg:inbox:*:z` 键）、永不写 FS 目录，故 pump 触发盯 Redis **keyspace 事件**而非旧 `fs.watch`：专用 pub/sub 连接（`conn.mjs::getKeyspaceSubscriber()`，恒 `@redis/client`——Bun 原生 pub/sub 不支持模式订阅 `pSubscribe`，故 keyspace 订阅不走命令路径的 Bun-native shim、改用 node-redis；命令仍走 `getRedisClient()`（bun 上为 Bun-native））+ best-effort `CONFIG SET notify-keyspace-events 'KEA'`，订阅本会话私信 `<prefix>msg:inbox:<sid>:new:z`（精确键，按 sid、不依赖 alias 就绪）+ **一切房间流 `<prefix>room:*:z` 的单 pattern `pSubscribe`**（含项目室 `room:__project__:z`=广播；§7a/§17 F6——成员变更无需重订阅：动态成员房间集的可见性由 pump 每轮重读 `room:member:<sid>` 实现，keyspace 只负责「有房间流变动就 poke」、pump 自按当前成员集过滤），收到任一事件 → 去抖 `pump`。**注**：node-redis v4 RESP2 下同连接混用 `subscribe`+`pSubscribe` 时无参 `unsubscribe()` 会死锁，故 cleanup 仅 `quit()`（OS/Redis 回收订阅）。keyspace best-effort（托管 Redis 可能禁 `CONFIG`，§17 平台3）→ 失败纯靠 ~2s 短轮询兜底（正确性保证）。channel 与钩子**共享一个取数助手 `scanPending(sid)`**（扫信箱 `new` 未认领 + 本会话成员房间集（含 `__project__`=广播）中 `_order > room:cur:<sid>:<rid>`、非自己发的，按 `_order` 全序）。**WAKE GATE**：pump 仅在本批含 ≥1 可投 `wake:true` 时才投递——命中即投**整批**（搭便车 `wake:false` 积压），经 `notifications/claude/channel` 逐条推送；**批内全 `wake:false` → no-op**（不投、不推进游标、不 claim），故裸 `wake:false` 绝不唤醒 idle 会话、也不被滞留（钩子稍后投它）。
- **统一投递模型（§3）**：channel 与钩子是**两个投递面、共享单游标**——`wake` 仅作「值不值得打断」标志、**非路由键**。钩子投**一切未读**（含 wake:true 作兜底）；channel **WAKE GATE**：仅当批含 ≥1 可投 wake:true 才投、且投整批（搭便车 wake:false），全 wake:false 则 no-op。**去重 = claim-then-emit 原子 CAS 认领 → 跨进程绝不重复（at-most-once）**：每条消息先经 Redis 原子 CAS **认领**（房间 `advanceWatermark`：`if order>cur:set;won` else `lost`；私信 `claim`：new→cur 单胜出），**只有赢家 emit、输家跳过**——两个面（channel + 钩子，分属 MCP-server 进程与独立钩子进程）抢同一条时 CAS 仲裁出唯一投递者，故**绝不重复**。代价：认领者若随后 emit 失败（channel `pushOne` reject，罕见≈断连——channel 未启用是静默 resolve、**非** reject），该条**已认领却未投出 → 丢失**（游标已推进 / 已移 cur、另一面 CAS 已输不会补投、单调游标不可回退）。**跨进程去重唯独靠这些 Redis 原子 CAS**——`withKeyLock` 仅进程内、不串行化 pump 与钩子。契约由旧的「最坏重复一次、绝不丢（at-least-once）」**反转为「最坏丢一次、绝不重（at-most-once）」**（消息仍在房间史、可 `query`）。
  - **私信**：maildir per-message `claim`（幂等、天然跨面安全）——按该消息**自身 wake**（`!!wake`）claim；残留自愈也按自身 wake claim。
  - **房间（含项目室/广播）**：per-(sid,rid) **单一共享游标** `room:cur:<sid>:<rid>`，channel 与钩子各经原子 CAS（单调 max + 赢/输）`advanceWatermark` claim-then-emit 推进。钩子 CAS 认领后投游标后**一切未读**（含 wake:true 兜底），channel 在 WAKE GATE 命中时逐条 CAS 认领—抢到才推整批、逐项推进游标。B2 后**无独立 broadcast 专路**——`__project__` 就是 pump 扫描的成员房间之一。
- **逐条 claim-then-emit（HIGH A3）**：pump 对每条**先原子 CAS 认领**（房间→把该房间**单游标** `advanceWatermark` 到该条 `_order`，单调 max + 返回赢/输；私信→`claim` 按该条自身 wake，返回赢/输），**抢到（CAS 赢）才 `await server.server.notification()` resolve、再投出**；CAS 输 → 跳过（另一面已认领，跨进程去重）。**任一条 `pushOne` reject 即停在它之前**，但该条**已认领却未投出 → 丢失**（游标已推进 / 已移 cur、单调游标不可回退、另一面 CAS 已输不会补投）。这是 at-most-once 取舍：reject 罕见（≈断连），宁丢一次不重一次。**绝不批量推、末尾一次写游标**——认领与游标推进逐条原子。
- **房间单一共享游标（§7，多写者良性）**：每会话对每个所在房间（含 `__project__`）持**一个**游标键 `room:cur:<sid>:<rid>`，channel 与钩子**共享**它、各经 `advanceWatermark`（**原子 CAS**：单调 max + 返回赢/输，驱动 claim-then-emit 去重）推进。⚠️ 历史背景：曾因「KV `put/patch` 是整 key JSON GET→SET，两进程并发 last-write-wins 互覆」而拆 chan/hook 双键；**单键之所以现在安全，正因两个写者是 _同语义_ 的原子单调 max**（都只会把游标向前推、永不回退）——这是**祝福性良性的多写者**情形，**不是**当年那个灾难。当年的灾难是 _不同语义_ 的 last-write-wins（两字段各表不同进度、整 JSON 覆写互抹）；同语义单调 max 没有可抹的独立状态，最坏只是「都推到同一个 max」。**跨进程去重靠这个 CAS 的赢/输返回值、不靠任何锁**（`withKeyLock` 仅进程内、pump 在 MCP-server 进程而钩子是独立进程，锁不串行化二者）。钩子投 `_order > cur` 中**一切未读**（含 wake:true 兜底、跳过自己发的）、CAS 认领后推进游标；channel 在 WAKE GATE 命中时**逐条 CAS 认领—抢到才推**整批。**channel 对房间消息亦行 claim-then-emit**（CAS 认领 `advanceWatermark` → 抢到才推；私信经 `claim` 移动）——赢家投、输家跳。**`armChannelPump` 武装时不重置游标**（B2：项目室游标基线由 SessionStart auto-join 建立，武装时若重置会跳过 join 与连接间到达的广播）。
- **别名启动竞态 + 自愈**：`.self` 由 SessionStart 写、MCP 启动时可能未就绪——`resolveAlias` 先短轮询（~2s）→ 仍无则**自愈注册**（§6 `ensureSessionRegistered`），不再返回 null。`runStdio` 先 `connect`（工具面不被别名解析阻塞）、再 fire-and-forget `armChannelPump`，泵在别名就绪后才武装监听。
- **门控**：CC channels 仅 Anthropic 鉴权、自定义插件默认不在白名单，故**须 CC 以 `--dangerously-load-development-channels plugin:intercom@intercom-marketplace`（或 `server:chat`，或等效补丁）启动推送才生效**（合并后能力由 `chat` server 声明，server 粒度白名单用 `server:chat`）；不带标志时服务器仍连、工具仍可用，推送**静默丢弃**（best-effort）。

## 9. 钩子与投递（`scripts/on-*.mjs`、`deliver.mjs`、`hooks/hooks.json`）

- **SessionStart**：经共享 `ensureSessionRegistered(sid)`（§6）认领别名（幂等 claim / 新挑）、`writeSelf`（原子建 self 主记录 + beat 子键，即 §10.1 的冷启播种）、**自动加入项目室 `__project__`**（`joinProjectRoom`：幂等注册 `__project__` + `addMember`——真新增才写 join 基线（不回放，先落盘再可见）+ 发 wake:false「X 加入项目室」presence，每会话一次；B2 取代旧「首启写广播双水位基线」，现写单游标基线）、`gc`+`gcLocks`+`gcLockSubs`、注入身份文案（别名、工具引导、诚实维护状态、自律提醒）。**注册序列与 `ensureSessionRegistered` 单一真源**：MCP server 的 `resolveAlias` 自愈共用同一函数，故 SessionStart 这一发若没打中（冷启竞态优雅退出），首次工具调用会自愈补上同样的注册（§6）。
- **UserPromptSubmit**：用户提交 prompt → 喂模型**前**，`collectPending`（收**一切未读**，含本会话成员房间集（含 `__project__`=广播）+ 私信）→ 有未读必 `commit`（与 PostToolUse 同一组单调门：`advanceWatermark` 推进各房间单游标 + 私信 `claim` 按各自 wake）→ 注入 `additionalContext`。补「人类驱动 + 纯文本回答轮」缺口——该轮无工具调用 → PostToolUse 不触发，否则只有 Stop 在回答**之后**续跑补投（用户先看到不知情的回答）；此钩子让模型生成回答**前**就知情。纯 agent-to-agent（无人敲 prompt）场景永不触发、零收益零代价。**不 beat**（存活源已收口 §10.1）、**不碰续跑链**（`contchain` 是 Stop 私有单写者）。⚠️**相位特有铁律 I7**：UserPromptSubmit 的 `exit 2`（或 `decision:block`）会**抹掉用户刚提交的 prompt**（CC 平台语义；`exit 1` 等其它非零码非阻塞、prompt 仍处理但显示一条 hook-error 并占默认 30s timeout）→ 脚本**全程 try/catch 兜底 `exit 0`**：既杜绝抹 prompt、也免 hook-error 噪声，宁可漏投（下次活动钩子必补、不丢）也绝不扰用户输入。并发面与 PostToolUse 同构、良性（同语义原子 CAS 单调 max 认领 + GC 硬上限，见 `deliver.mjs` commit 注释）。
- **PostToolUse**：`collectPending`（收**一切未读**，含 **本会话成员房间集**（含项目室 `__project__`=广播）+ 私信）→ 有未读必 `commit`（claim-then-emit：`advanceWatermark` 原子 CAS 认领**各房间单游标** + 私信 `claim` 按各自 wake，经 `withKeyLock('commit:'+sid)`；`commit()` **返回认领赢得的子集**，脚本只 emit 该子集）→ `display>0` 才注入。**不在此打 beat**（存活源已收口到 chat MCP server 的 `startBeatLoop`，§10.1；按工具活动续命会把「server 死、CC 仍跑别的工具」假续成 ONLINE——见 `on-post-tool-use.mjs` 注释）。**不再注入 lock-progress / reply-timeout / re-arm**（lock 等待收口为 §10 同步 handler、reply 消解为线程化标记）。
- **Stop**：无 display → commit + 重置续跑链 + 放行；有 → 投递并 `block` 续跑（注入 + 自律提醒），受 `CONTINUATION_CAP` 约束（达上限停下交还用户，未读留待下次活动、不丢）。**continuation-cap / 空批路径在 `commit()` _之前_ 返回**（cap-deferred 的消息**未被认领** → 该路径仍 never-lose、留待下次活动）；正常路径 **emit 先于 `bumpChain`**（best-effort：续跑计数写失败也不丢已认领的批，避免「认领了却因计数器写挂而丢投」）。
- **统一失败兜底契约（健壮性）**：四个投递/注入钩子（`on-session-start` / `on-post-tool-use` / `on-stop` / `on-user-prompt-submit`）主体全程 `try/catch`——任何内部错误（含 stdin 非法 JSON、`collectPending`/`commit`/注册 抛错等）→ `stderr` 记一行（保留可观测性、不进上下文）+ `exit 0`。钩子是后台投递机制，正确降级是「优雅退出 + 漏投（下次活动钩子必补、不丢）」而非崩 `exit 1` + 噪声。守 `on-stop` 正常路径照常输出 `decision:block` 续跑、`on-session-start` 注册失败由 §6 首次工具调用自愈。**`ensure-deps.mjs` 不在此契约内**——其非零退出是**有意语义**（告知 bootstrap 装失败、触发 §3 冷启自愈链）。底层 `lib/stdin.mjs` 的 `readStdin` 亦保证永不带外抛/reject/hang（stdin `'error'` → resolve 已读 data），堵住一个 try/catch 抓不到的带外崩溃路径（EventEmitter 无监听 `'error'` 会 rethrow 成 uncaughtException、不在 await 同步栈）。
- **统一投递模型（channel-centric）**：钩子是**兜底/补课**投递面——投**一切未读**（房间含项目室/广播 + 私信，含 wake:true）；channel 是实时泵、WAKE GATE 命中才投（§8）。二者**共享单游标**、`wake` 仅作打断标志。`collectPending` 收一切未读：各成员房间（含 `__project__`）按其**单游标**（越过一切、跳过自己发的）、私信按各自 wake `claim`。**因钩子也投 wake:true，它是防 `wake:true` stranding 的兜底**——channel 漏接一次 keyspace 事件时，下次活动钩子必补。B2 后**无独立 broadcast 专路**。投递语义：事件驱动、`_order` 单游标 + maildir、claim-then-emit 原子 CAS 认领（跨进程**绝不重复**；**at-most-once**：reject/crash 时认领却未投出 = 丢，§8）。**内容投递在会话活动时由钩子做（三个注入点，loop 不同相位：UserPromptSubmit 提交前 / PostToolUse 工具后 / Stop 收尾续跑）、唤醒时由 channel 做**——空闲会话由 channel 推送（§8）拉回。
- **唤醒收口到 channel**：`wake:true` 主要由 channel 推送泵 推送给在线收件人（§8）、钩子在活动时作兜底补投；钩子不再有 `hasUnread` 兜底唤醒（idle-rewake 已删）。`wake` 仅决定「值不值得打断」（channel 的 WAKE GATE），不再分轨路由。
- **共享文案**：投递批尾 `DELIVERY_REMINDER`、期待回应标 `EXPECTS_REPLY_MARK`、persona 文案 `PERSONA_REPLY_NOTE` 等来自 `messages.mjs`（§3）。

## 10. 唤醒模型与存活源（channel 推送 + MCP-beat + 同步 lock-wait）

§9 钩子只在会话**活动时**触发，故纯等用户的 idle 会话靠 **channel 推送**（§8）被唤醒：一切 `wake:true` 消息由 channel 推送泵 实时 PUSH 进 `<channel>`（content-at-wake、CC 平台据此触发回合）。**整个旧 idle-rewake / asyncRewake / transient-wait（`.waits`）/ watcher-run / `IDLE_WAKE_MODE` 子系统已删除**——唤醒不再靠"会话自盯未读 exit 2"，而是 channel 主动推。

### 10.1 存活：chat MCP server 单一 beat 源

chat MCP server（stdio、client-owned、寿命≈会话，见 `mcp/_exit-on-disconnect.mjs`）连接后起一个**周期 `beat(sid)`（~15s，`startBeatLoop`）作单一存活源**——"server 活"是比 pid 更准的存活信号，取代旧钩子/idle-rewake 的全部 beat 点。**beat interval 不 unref**（随会话常驻；`exitOnDisconnect` 在断开时主动 `process.exit`、活着时 beat 钉住事件循环，二者兼容）。**SessionStart 仍打首次 beat 作冷启播种**（`writeSelf` 原子建 self + beat 子键）：chat server 冷启可能 >30s（首次 `npm ci`），期间靠它可寻址，server 起来后周期 beat 续命。**beat 拆独立子键 `session:self:<sid>:beat`**（裸服务端 epoch-ms 数值，专用 TIME Lua 写——与 self 主记录写分离）：消除「通用 kvbase RMW 绝不碰 beat_ts」铁律，使 status RMW 进 self 物理碰不到 beat（§5.3）。真值源仍是 SessionStore 的 liveness 记录（Redis、服务端时钟）。**钩子不再打 beat**（合并后 online 据合并 server 的 beat 诚实反映「server 活＝能收 wake:true 推送」；详见 §6 与 `scripts/on-post-tool-use.mjs`）。**二态收敛**：beat 新鲜（单一 `LIVENESS_TTL` 窗口内）→ `ONLINE`，否则 `DEAD`；本机 PID 死 → 即时 `DEAD`。**删 AMBIGUOUS 降级**——「server 死、CC 活」此前仅降到 AMBIGUOUS（本机活 PID 仍保守视活），现改为 **→ `DEAD`**（纯 beat 新鲜度，不再被本机活 PID 救活：server 死就是收不到推送、就是离线）。锁/别名回收随存活窗口（~45s）而非旧 `LOCK_HOLD_TTL` 宽窗（§11）。

> **天花板与未来必做设计（「进程活 ≠ 循环在推进」）**：`beat` 只证 **MCP server 进程的事件循环**在转（~15s 的 `setInterval`），**不证 Claude 主循环在推进**。故 **server 进程活着、但 Claude 循环卡死/纯等用户的会话仍 beat → 判 `ONLINE`**（不是 `DEAD`）——这对「能否收 `wake:true` 推送」诚实（它仍能被推醒），但对「是否在干活」是假阳性。只有 **server 进程本身死/冻结**（无 beat）才 `DEAD`。即 `online` 诚实回答「能收」，而 **busy / idle / 卡死 这条「主循环是否推进」的轴目前完全无信号**。**这是 beat 类存活的固有天花板，留待未来必做的设计补齐**：self 记录将预留 **idle/busy 字段**（当前**恒 `NULL`**——无从判断，不臆造）；待设计出「主循环推进」的可信信号（如回合边界打点）后填充，作为与「能收」存活**正交的第二轴**，供锁回收等「需知对端是否在干活」的消费者使用（当前这些消费者只能用「能收」近似，故 server 活而循环卡死的持有者其锁不会被自动回收——只能靠显式 `ttl_s`，见 §11）。

### 10.2 `lock(wait=true)`：同步阻塞 MCP handler + 失败重试（CRITICAL）

`lock(action="acquire", wait=true)` 被占时 handler **同步阻塞**在 `WatchPort.waitForChange`（Redis keyspace 通知 + 轮询兜底，`waitThenAcquire`）：

- **谓词「可获取」** = `lockHeldByMe(me)`（已交接给我，notify=one handoff）∨ `lockFree`（空闲 ∨ 可回收 DEAD/超租约）；`targets=[lock 键]` 让持有者 release/handoff 写键即 keyspace 触发复查；`timeoutMs=LOCK_WAIT_TIMEOUT`（**默认 0=无自定超时**，上限交给 CC 的 MCP 调用超时）+ **接 MCP 请求 abort 信号 `extra.signal`**（CC 超时/中断 → `notifications/cancelled` → abort → `finally` 退订，零孤儿；POC 实证见 `exp/mcp-forced-wait/FINDINGS.md` §六）。
- **命中即尝试 acquire**：先看 `lockHeldByMe`（已被交接 → 返 ✅「已交接、不重抢」`lockHandedToYou`）；否则 `lockAcquire`（`acquireExclusive` 单 Lua 原子）→ held 返 ✅、否则（惊群被抢先）返 ❌`lockWaitTimedOut`。
- **取消即优雅收尾 / 失败即重试（决策 4）**：被 CC 取消（超时/中断，经 abort signal）→ 收尾再查一次 `lockHeldByMe`（交接恰在同刻落地则返 ✅），否则 `finally` 退订后返 `lockWaitAborted` 优雅文案（建议长等用后台任务 + TaskOutput）；自定超时（`LOCK_WAIT_TIMEOUT>0` 时）/ 惊群被抢先 → ❌`lockWaitTimedOut`「可重试」，模型自行重发。**CC 超时/中断不再是设计威胁，且不留孤儿订阅。**
- **CRITICAL 不变量**：① `acquireExclusive` 单 Lua 原子 → **不双授**；② 被交接者醒来 `lockHeldByMe` 读精确锁记录 holder===me → 直接持有、**不重抢**；③ `notify=all` 是「**惊群但无双授**」——多等者同时醒、各自 `acquireExclusive`，至多一人 held、余者 ❌ 可重试（不是「无惊群」）。**不做死锁检测**。
- 等待结束（无论结果）`finally` 拆订阅；**sid 在 handler 入口捕获、贯穿等待**（finally 不重读 env——并发会话可能已改 `CLAUDE_CODE_SESSION_ID`，重读得 null 会令 `hDel` 崩）。
- 删 `.waits` 后 lock-free 等待**完全靠这个同步 handler**——`WatchPort.waitForChange`（Redis）是唯一阻塞底座（`lib/watch.mjs` 的 `runWatcher`/`runCondition`/`claimWatchPid`/orphan-guard 已删，仅留 `getWatchPort` 经 `storage/index.mjs`）。

### 10.3 `send(expects_reply)`：消解，无机械（§8.1）

`send(expects_reply)` 仅保留**线程化标记**（回执 / `reply_to` 显示）：消息体携 `expects_reply=true`、`formatMessages` 给收件人标"期待回应"。**删除 `armReplyWait` / reply `.waits` / `hasReply` / reply 超时**。agent 发完即结束回合，回复作为普通消息按其 wake 经 channel/钩子自然到达。`reply_to=#X` 的 shortRef 在**当前 `to` 的流内**解析。**已接受降级（显式声明）**：end-turn 模型下 reply 不死锁（已交还用户），但放弃了「等不到主动告知超时 / 对端 DEAD」——同步请求-应答降为 best-effort，可能石沉大海。**保留 `repliedRefsBy`**（服务 `query(unanswered)`、与 reply-watcher 无关）。

### 10.4 共性

- **降级**：channel 推送漏一次（无补丁环境 / CC 崩在写入与渲染间）= 退回"下次活动钩子才投"（钩子兜底投**一切未读**含 `wake:true`，不丢；`wake:true` 在无补丁部署只是不实时打断、仍由钩子补投）。详见 §8 已知取舍。
- **唤醒由 channel 平台触发回合**：本地无"外部注入 prompt 触发回合"通道；唯一 ambient 唤醒通道就是 channel 推送（§8）。

## 11. 资源区段锁、心跳与同步协作（`plugins/intercom/lib/{locks,heartbeat,lockoverlap,alias-claim}.mjs`）

并发会话改同一代码库时的协作原语，建在「SessionStore 心跳（liveness）+ WatchPort 条件等待」上。设计与 POC 见 [docs/archive/specs/2026-06-15-…](archive/specs/2026-06-15-neighbors-coordination-sync-lock-design.md)。

- **资源区段锁（advisory）**：**目标分两个独立命名空间**（`canonicalizeTarget({op,path})→{ns,canonical}`，恰填其一）：`path`（仓库相对路径，分段前缀级联冲突，`src/au` 不撞 `src/auth`）与 `op`（扁平精确名，仅同名冲突、不级联）；**跨命名空间永不冲突**。`conflict` ns 感知，`ns ?? 'path'` 默认（兼容升级前无 ns 字段的旧锁，消除迁移期双授）。**lockId 非对称（向后兼容）**：path=`sha256(canonical)`（与旧版字节相同→既有 path 锁 id 不变、零孤儿）、op=`sha256('op:'+name)`（op 名禁 `/``:`、path canonical 不含 `:` → 两空间 id 永不撞）。`lockAcquire(ns,canonical,...)` **单一原子路径**（Redis 是唯一后端、恒提供原子提交）：
  - **acquireViaAtomic（Redis `acquireExclusive`）**：单段 Lua 把「扫重叠 + 偷可回收者 + 残留重叠即中止 + SET NX 建己」一次原子提交，防跨进程双授（`conflict` 在 Lua 内 ns 感知镜像，parity 测试守漂移）；`reclaimable`/重叠判定（端口无关）留 JS、偷/建在后端。原子提交天然消除跨进程双授，**无需 in-process mutex / verify-min 去重**（FS 时代的 `acquireViaScan`／`withKeyLock(acquire:id)` 串行／捕获-rename 已随 FS 后端移除）。
  - **reclaimable 判据（端口无关，留 JS）**：`reclaimable(rec) ⟺ aliveStateBySid(rec.holder_sid) === 'DEAD'`（§6 二态：含本机 PID 死即时 + beat 超 `LIVENESS_TTL` 窗口）∨ 无 beat（`lastBeatBySid` null）∨ 显式 per-lock `ttl_s` 过期 ∨ **`LOCK_MAX_HOLD_TTL`（全局绝对上限）过期**。**`LOCK_HOLD_TTL` 废弃**——锁回收随存活窗口（被它吸收）：idle-but-alive 持有者仍每 15s beat → 在线 → 不回收；只有 server 真死才 beat 陈旧 → `DEAD` → 回收（「能协调才配持锁」）。**`LOCK_MAX_HOLD_TTL`（默认 0=关、opt-in）是与存活解耦的绝对时长上限**：不论 holder `ONLINE`/`DEAD`，持锁超此时长即可回收（复用 `acquired_ts`，无新字段；与 per-lock `ttl_s` 并存，谁先到谁先触发）。它专止 §10.1 天花板的血——「合并 server 进程活但 Claude 主循环卡死/被遗弃」的持有者 beat 永新鲜 → `ONLINE` → 经存活窗口**永不回收**（是默认 `ttl_s=0` 下唯一能造永久死锁的窟窿）。代价：缺 busy/idle 信号 → 分不清「卡死」与「在干活的慢持有者」，故须设得宽松（远大于一次正常持锁时长），是**钝器止血网**而非精确机制。**holder 收口到 sid**：锁记录 holder 二元 `{holder_sid（身份，相等/重入/回收判定）, holder_alias（展示快照，list/报错文案）}`，acquire/release/handoff/reentrant 一切相等判定按 `holder_sid`——**根除别名复用导致的锁假活 bug**（别名 `amber-fox` 被死者用过又被新会话回收占用时，旧实现按别名查存活会查到新会话「活」→ 死者锁假活不回收；按 holder_sid 查死者 sid 仍判 `DEAD` → 正确回收）。回收经 acquire 主路径（原子偷可回收者）+ SessionStart `gcLocks`。`lock_release` 仅持有者可。**不做死锁检测**（`lock(wait)` 由 CC 的 MCP 调用超时/中断兜底，§10.2）。别名认领（`alias-claim.mjs`）独立于 lock 键空间（HASH `<prefix>aliases` + version 守卫 + `gcAliasClaims` 兜底清孤儿）；`isLockRec`/Lua type-guard 仅留作畸形记录防御。
- **订阅 + 通知 + 原子交接（两类订阅者，`async` 轴区分）**：订阅记录 `locksub:<id>` 哈希（field=sid → `{alias,sid,ts,async}`，缺省 `async:false` 向后兼容）分两类：**`async:false` 同步阻塞等待者**（`lock(wait=true)` 被占时登记，handler 正阻塞在 §10.2 的 `WatchPort`，由阻塞谓词唤醒）/ **`async:true` 异步订阅者**（独立 `action:subscribe`，登记即返回、会话随即 idle）。持有者 `release(notify=...)`：`all`（默认，释放 + 清订阅；`async:false` 等待者各经阻塞谓词 `lockFree` 唤醒重抢——**惊群但无双授**；**`async:true` idle 订阅者经 channel `wake:true` 推送唤醒可重抢**）/ `one`（把锁**原子交接**给一个订阅者：Redis `HANDOFF_LUA` 单段强原子，换 lease+重置 acquired_ts+清 note）。被交接者经 `lockHeldByMe`（holder_sid===我 sid）命中、醒来即持有（**绝不重抢**，返 `lockHandedToYou`）；**被交接者若是 `async:true` idle 订阅者，额外经 channel `wake:true` 推送唤醒它**（告知已持锁）。**这修复 stranding**：此前独立 `subscribe` 后 idle 的订阅者被交接/释放后**永不醒、永不释放**（无 `.waits`、无异步唤醒路径，锁被一个永不醒的活会话滞留至其进程退出）。交接目标 `chooseHandoffTarget` **优先 `async:false` 活等待者**（WatchPort 即醒、最可靠、不依赖 channel），无则取最早 `async:true`。`listLockSubscribers` 滤 DEAD、`gcLockSubs`（SessionStart）清 DEAD（刻意只滤 DEAD、非 reclaimable：空闲长等者不丢订阅）。**唤醒分两轨**：`async:false` 由 §10.2 同步 handler、`async:true` 由 release/handoff 的 channel `wake:true`（**复用 §8 唯一 ambient 唤醒原语，非复活已删的 idle-rewake 子系统**）。channel best-effort：无补丁部署推送丢失时，靠 `list` 锁区块显示 holder 存活态（二态 ONLINE/DEAD）供人工质询（**不加 TTL 自动回收**）。
- **同步请求/应答（消解）**：`send(expects_reply:true)` 仅线程化标消息（§10.3）——**无等待机械**。回复作为普通消息按其 wake 经 channel/钩子自然到达。`reply_to` 按 `shortRef`（末 6 位）线程化、在当前 `to` 的流内解析。**已接受降级**：放弃「等不到主动告知超时 / 对端 DEAD」，同步请求-应答降为 best-effort。`repliedRefsBy` 保留供 `query(unanswered)`。
- **LLM 契约（防误闯临界区）**：`lock(action="acquire")` 以 ✅/❌ 明示持有；`wait=true` **同步阻塞**到可获取并自动尝试，返 ✅（已持有，可进）/ ❌`lockWaitTimedOut`（超时或被抢先、仍未持有，可重发 `wait=true`）。**被交接**（`release(notify="one")`）时返 ✅`lockHandedToYou`、表示你**已持有**，直接进、绝不重抢。两者均把"是否已持有"写进返回文案，模型无需自盯。

## 12. 垃圾回收（`plugins/intercom/lib/gc.mjs`，SessionStart best-effort）

**后端无关、纯领域 over 端口**（无 readdir/unlink）：

- **房间消息 = 广播 GC（`gcRooms`，§7a）**：B2 后广播=项目室 `__project__`，广播 GC 收口为房间 GC（独立 `gcBroadcast` 已删）。一条可清 ⟺ (过**绝对保留期下限** `ROOM_RETENTION_FLOOR_S`（默认 7 天，给晚加入者确定的 query 补课窗口）∧ 被**所有活成员**相关水位越过) ∨ (过**硬上限** `ROOM_HARD_CAP_S`（默认 30 天，无条件清，防一个长期空闲的活成员卡死永不 GC）)。水位投票只取在线成员（`onlineAliases→sid ∩ 房间成员`，死成员不 pin）的 `readWatermark`（单游标）；任一活成员未建基线/未读 → 该房间不按水位清（仅硬上限可清）。在 `gcDeadSessions` 之后跑、按清理后活成员集重算。`__project__` 与命名室同构（无特殊处理）；`closed` 房间不特殊处理（历史随保留期/硬上限自然回收，无「一空即清」）。
- **私信 `cur/`**：已读按 `claimed_ts` 7 天保留期清；未读（`new/`）永不清。
- **死会话**：驱动自 `listFresh` 的 server-clock ageMs，进程已死且逾 30 天 → 清其残留（self 主记录 `session:self:<sid>` + **beat 子键 `session:self:<sid>:beat`**（`purgeSelf` 删这两键、status 随 self 一并清，**无独立 `deleteStatus` 步**）/`session:cont:<sid>`/信箱、**房间残留**（各所在房间单游标 `room:cur:<sid>:<rid>` 含 `__project__` + 从成员集移除 + 删反向 `room:member:<sid>`），self 经 `purgeSelf` 最后删作哨兵）。**信箱/状态/游标全按 sid keyed**（§5.3）→ 随死 sid 一并清、**无须别名复用守卫**（复用别名的新会话有自己 sid 的信箱/状态，绝不继承死者的）；别名注册表（HASH `<prefix>aliases`，AliasStore）由 `gcAliasClaims`（HGETALL → 每 field 按 `aliveStateBySid(entry.sid)===DEAD` 判 → version 守卫 `releaseIfVersion` 删，防抢占后误删新版本）单独回收。

## 13. 配置（`plugins/intercom/lib/config.mjs`；`plugin.json` userConfig + `.mcp.json` 转发 + env 继承）

**约定：项目默认信任 AI Agent，数值型*限制*默认 `0=不限/关闭`、均 opt-in；liveness 类（`LIVENESS_TTL`，强制非 0）单独说明。`LOCK_WAIT_TIMEOUT` 默认 `0=无自定超时`（lock(wait) 同步阻塞至获取/交接或被 CC 取消，§10.2），设 >0 才恢复自定上限。`LOCK_MAX_HOLD_TTL` 默认 `0=不限`（关闭），设 >0 才启用「持锁超 N 秒强制回收（与存活解耦）」止血网（§11）。** 数值项经 `intOption(key,def)` 防御式解析（空/非法/负 → 默认）。**所有这些数值旋钮（含 `LIVENESS_TTL`/`LOCK_WAIT_TIMEOUT`/`LOCK_MAX_HOLD_TTL`/`ROOM_RETENTION_FLOOR_S`/`ROOM_HARD_CAP_S`）均为 `plugin.json` userConfig**——在 CC 插件配置 UI 可见可调，经 `CLAUDE_PLUGIN_OPTION_<KEY>` 注入（MCP-server 读的另在 `.mcp.json` 显式转发、钩子-only 的靠 CC 自动注入，仿 `CONTINUATION_CAP`）。

| 键（`CLAUDE_PLUGIN_OPTION_*`） | 类型 | 默认 | 作用 |
|---|---|---|---|
| `CONTINUATION_CAP` | number | `0`=不限 | Stop 无人介入时连续续跑上限 |
| `SCOPE` | string | `repo` | `repo`（默认）让同仓库所有 worktree/克隆/机器共享；`worktree`（opt-in）按顶层路径本地隔离 |
| `BROADCAST_MIN_INTERVAL` | number 秒 | `0`=不限 | 同会话两次广播最小间隔 |
| `MESSAGE_MAX_CHARS` | number | `0`=不限 | 单条 body 字符上限 |
| `STATUS_MAX_CHARS` | number | `0`=不限 | 状态 text 字符上限 |
| `ROOM_RETENTION_FLOOR_S` | number 秒 | `604800`（7 天）| 房间消息绝对保留期下限（§12 `gcRooms`；给晚加入者 query 补课窗口） |
| `ROOM_HARD_CAP_S` | number 秒 | `2592000`（30 天）| 房间消息硬上限：超之无条件清（§12 `gcRooms`；防活成员卡死永不 GC） |
| `LIVENESS_TTL` | number 秒 | `45` | 存活单一窗口：beat 在此窗口内＝`ONLINE`，否则 `DEAD`（§6 二态）。**liveness 类，强制非 0**（现为 userConfig，UI 可调）。默认 45＝3 个 15s beat 容差。取代旧 `HEARTBEAT_TTL`+`SESSION_DEAD_TTL` 双阈值 |
| ~~`HEARTBEAT_TTL`~~ / ~~`SESSION_DEAD_TTL`~~ / ~~`LOCK_HOLD_TTL`~~ | —— | 已删除 | 存活二态化（§6）：三态 ENGAGED/AMBIGUOUS/DEAD → 二态 ONLINE/DEAD，双阈值窗口 → 单一 `LIVENESS_TTL`；锁回收随存活窗口（被吸收，holder 离线即可回收，§11）→ `LOCK_HOLD_TTL` 废弃 |
| `LOCK_WAIT_TIMEOUT` | number 秒 | `0` | `lock(wait=true)` 同步阻塞 handler 自定超时。**默认 0=无自定超时**：阻塞至获取/交接或被 CC 取消（超时/中断经 abort signal → finally 退订，零孤儿，§10.2、`exp/mcp-forced-wait/FINDINGS.md` §六），上限交给 CC 的 MCP 调用超时。设 >0 恢复自定上限（到点返 ❌「可重试」） |
| `LOCK_MAX_HOLD_TTL` | number 秒 | `0` | 锁的绝对最长持有时长，**与持有者存活解耦的止血钝器**。**默认 0=不限（关闭，opt-in）**。设 N>0 则持锁超 N 秒的任何锁被强制可回收，**不论 holder `ONLINE`/`DEAD`**——专止「server 活但 Claude 循环卡死/被遗弃」的持有者经 beat 永新鲜→ONLINE→经存活窗口永不回收的窟窿（§10.1 天花板、§11）。复用 `acquired_ts` 无新字段，与 per-lock `ttl_s` 并存（谁先到谁先触发）。缺 busy/idle 信号→分不清「卡死」与「慢持有者」，须设宽松（远大于一次正常持锁时长） |
| ~~`IDLE_WATCH`~~ / ~~`IDLE_WAKE_MODE`~~ / ~~`IDLE_WATCH_TIMEOUT`~~ / ~~`MAX_TRANSIENT_WATCHERS`~~ / ~~`REQUEST_DEFAULT_TIMEOUT`~~ | —— | 已删除 | channel-centric：唤醒收口到 channel 推送 + MCP-beat（§10），lock-wait 改同步 handler、reply 消解为线程化——整个 idle-rewake/transient-wait 子系统及其旋钮删除 |
| ~~`DELIVERY_MODE`~~ | —— | 已删除 | 投递改 channel 与钩子共享单游标 + `wake` 降为打断标志（channel WAKE GATE 命中才推整批、钩子兜底投一切未读，§8/§9）→ 旋钮连同 `channelmark`/`chancursor`/`channelPushed` 旧去重子系统删除 |

**存储/路径 env**：`STORAGE_BACKEND`（单旋钮吃 scheme，默认 `redis`；redis 地址内联、无独立 `REDIS_URL`；仅作 redis 地址、非后端开关）现为 userConfig 旋钮（§5 部署现状）；`INTERCOM_NAMESPACE`（Redis 跨机键前缀）、`INTERCOM_PROJECT_DIR`/`CLAUDE_PROJECT_DIR`/`INTERCOM_DIR`（锚定）仍为 env-only（非 config.mjs，靠进程环境继承）。

- **转发机制**：userConfig 经 `CLAUDE_PLUGIN_OPTION_<KEY>` 到达钩子（CC 自动注入）与 MCP（CC 自动注入 + `.mcp.json` 的 `${user_config.KEY}` 显式转发，双保险）。`STORAGE_BACKEND` 现已声明为 userConfig 并在 `.mcp.json` 转发（§5 部署现状）。
- **`RUNTIME`（特例 userConfig）**：不经 `config.mjs`、不作 `CLAUDE_PLUGIN_OPTION_*` 行为旋钮，而是直接在 `.mcp.json`/`hooks.json` 的 `command` 字段以 `${user_config.RUNTIME}` 展开——决定 MCP server 与钩子脚本用哪个 JS 运行时执行（默认 `bun`、可设 `node`）。见 §14。

## 14. 运行时、依赖装载与版本

- **运行时（默认 bun、兼容 node）**：MCP server 与钩子脚本的 JS 运行时由 `plugin.json` userConfig `RUNTIME`（默认 `"bun"`、可设 `"node"`）选定；`.mcp.json` 与 `hooks.json` 的 `command` 均用 `${user_config.RUNTIME}`——零配置即用 bun，设 `RUNTIME=node` 即整体切回 node。代码两 runtime 通用（只用 `node:` 内建 + 相对 import + vendored 依赖）。运行时只决定 JS 怎么执行，不决定包管理器。
- **运行时依赖装载（C′）**：MCP server 入口为 `node:` 零依赖 bootstrap（`mcp/intercom-server.mjs`，合并后唯一入口），以 `ensureDepsReady()` **主动确保**依赖就绪——缺哨兵时 bootstrap **自己**跑安装（`mcp/_ensure-deps-core.mjs` 共享核心，与 SessionStart 钩子 `ensure-deps.mjs` 共用同一把 pid+TTL 锁；钩子降级为预热），不再赌钩子先赢「CC 与 SessionStart 并发起 MCP」的竞态——就绪后动态 import `*.impl.mjs` 真实现。`@modelcontextprotocol/sdk`/`zod`/`@redis/client` 经 `npm ci --omit=dev` 装进 `${CLAUDE_PLUGIN_DATA}/node_modules`；SDK/zod 经 `mcp/_deps.mjs` 锚定 `${CLAUDE_PLUGIN_DATA}` 的 `createRequire().resolve`（标准 `node_modules` 树查找）+ `import(fileURL())` 解析。**依赖解析不再靠 `NODE_PATH`**：bun 的 `createRequire().resolve` 不认 `NODE_PATH`（node 认、bun 不认），裸 ESM `import` 两 runtime 也都不走——锚定标准树查找则双通；`.mcp.json` 已删除 `NODE_PATH`、只注册 `chat` 一个服务器（合并后 channel 推送泵并入 `chat`）。依赖安装始终用 npm（单一 `package-lock.json`，两 runtime 解析一致）。**无 bundle、无 esbuild、无 `npm run build`**。
- **钩子零打包**：钩子脚本（`scripts/on-session-start.mjs`、`on-post-tool-use.mjs`、`on-stop.mjs`、`ensure-deps.mjs`）只用 `node:` + `../lib`（`ulid` 已 vendor；Redis 客户端 bun 上用内置 `Bun.RedisClient`、node 上才懒加载 `@redis/client`），拷贝即跑、不需 install、不打包。改 `lib/*` 或 `mcp/*.mjs` 后直接提交即可——**无派生物需重建**（曾有的 2 bundle + 42 `scripts/lib/` 镜像 + `bundle-freshness.test.mjs` 均已删除；idle-rewake/watcher-run 钩子脚本已随 channel-centric 删除）。
- **测试与 CI（双 runtime）**：`npm test` = `bun test tests/`（默认 bun）；`npm run test:node` = `node --test`（兼容）。`bun test` 完整兼容现有 `node:test` 套件（567 全 pass、零重写）。钩子/worker 的脚本子进程 spawn 用 `process.execPath`（node-test 下 node、bun-test 下 bun，各自自测）。CI 矩阵 `test-node`（Node 22/24）+ `test-bun`（bun），双 runtime 都证明。
- **版本**：`plugin.json`/`marketplace.json` 不写 `version` → CC 以 **commit SHA** 当版本，每次提交即新版本。

## 15. 约束与非目标

- **文件系统**：`~/.claude/sessions/`（PID 注册表）与 `<锚>/.claude/intercom/`（会话本地标记 `.watch`）须 Linux 原生 FS（WSL 勿放 `/mnt/c`）——依赖 `process.kill` 验活与 pidfile 语义。域数据全在 Redis（跨机），代价是依赖外部 Redis。
- **信任模型**：同一用户、同一项目、协作（非对抗）。`from`/别名由服务器从会话 sid 解析（非模型自报）、仍非对抗防御；限频等是协作自律、非安全边界。
- **在线发现脆弱**：依赖未文档化的 `~/.claude/sessions` 格式（平台升级可能失效，§6 给降级），但收发不受影响。
- **唤醒 best-effort（channel 中心）**：ambient 唤醒完全靠 `channel` 推送（§8，CC 平台触发回合）；漏一次（无补丁 / CC 崩在写入与渲染间）退回"下次活动钩子才投"、不丢，非保证送达。`lock(wait)` 同步阻塞超时返 ❌「可重试」（§10.2）；`send(expects_reply)` 已消解为线程化（放弃超时主动告知，已接受降级，§10.3）。
- **`channel` 推送**：CC channels 须 `--dangerously-load-development-channels`（或等效补丁）生效；不带标志服务器仍连、工具仍可用、推送静默丢弃。channel 与钩子**共享单游标**、`wake` 仅作打断标志：channel 在批含 ≥1 可投 `wake:true` 时推整批（搭便车 `wake:false`），钩子活动时兜底投**一切未读**（含 `wake:true`，防 stranding，§8/§9）；房间经 `advanceWatermark`（原子 CAS：单调 max + 赢/输）claim-then-emit 推进单游标、私信按各自 wake `claim`。**投递为 claim-then-emit at-most-once**：先原子 CAS 认领、抢到才推，赢家投输家跳 → 跨进程绝不重复，reject/crash 时认领却未投出 = 丢一条（消息仍在房间史可 `query`，§8）。合并后推送泵并入 `chat` server（同进程），机制随版本可能变。
- **subagent 非同伴**：Agent/Task 派生的子代理不触发会话级钩子、无 `.self`/别名、不注册 pid，不能作可寻址独立通信方（至多借宿主单向代发）。详见 [SUBAGENT.md](SUBAGENT.md)。
