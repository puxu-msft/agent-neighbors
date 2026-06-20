# Neighbors 架构（当前实现）

> 本文是**当前实现**的单一权威说明。源码真值在 `plugins/neighbors/lib/`；`docs/archive/` 下的设计/计划是逐特性的**时点快照**（含已被取代的命名与方案），仅供溯源，与本文冲突时以本文为准。

## 1. 目标

让**同一仓库内并发运行的多个 Claude Code 会话**互相发消息（广播 + 点对点），并在会话**进行中、以及空闲时（默认）自主投递**——无需用户转述。典型用途：多智能体并行改同一代码库时认领/避让编辑区段、交接、请求审查。

## 2. 总体结构

```
会话 A ──(MCP 工具 send)──▶  存储层(端口/§5)  ◀──(钩子读取并注入)── 会话 B
                            <锚>/.claude/neighbors/  或  Redis(可选后端)
                                        │
                            B 空闲时：B 的 idle-rewake 钩子(asyncRewake)阻塞监听未读
                            → 真有未读 exit 2 触发 asyncRewake 唤醒 B → 钩子投递（§9）
另：`channel` server（`neighbors` 插件的第二个 server）把邻居新消息实时 PUSH 进 B 的 `<channel>` 上下文（§8，从不 commit）
在线发现：LivenessStore 心跳新鲜度(§6)为真值，~/.claude/sessions/<pid>.json 进程注册表为本机快路径
```

- **写**：会话通过 MCP 工具 `send`/`status` 经**存储层端口**（§5）写消息/状态。后端恒为 Redis（跨机主路径，阶段1 收口后 FS 后端已删）。
- **读/投递**：收件会话的**钩子**在 SessionStart/PostToolUse/Stop 时经存储层读未读并注入上下文（§9）。
- **唤醒**：会话空闲时由 Stop+SessionStart 钩子以 asyncRewake 后台跑 idle-rewake；有未读（或 transient lock/reply 等待满足）即 exit 2 唤醒（§10，默认开）。
- **推送**：`neighbors` 插件内置第二个 `channel` server，在 CC 启用 development-channels（`--dangerously-load-development-channels` 或等效补丁）时把邻居新消息实时推入 `<channel>`（§8），与钩子投递共存、自身从不 commit。
- **发现**：靠 `LivenessStore` 的心跳新鲜度判断"谁在线/可投递"，进程注册表退为本机 DEAD 快路径（§6）。
- 收发**只依赖存储层**，与进程注册表解耦：注册表失效只影响"在线发现"，不影响已知别名间的投递。

## 3. 源码布局与依赖范式（C′）

整个 Node 项目下沉进 **`plugins/neighbors/`**（`package.json`+`package-lock.json`、`lib/`、`mcp/`、`scripts/`、`tests/` 全在其内）；仓库根主要保留 marketplace 壳（`.claude-plugin/marketplace.json`）、`docs/`、`.github/`、`CHANGELOG.md`、根 `scripts/`（`reload-plugins.sh` 等少量 dev 工具）。marketplace cache 整拷 `plugins/neighbors/` 即自包含，无穿出 plugin root 的引用。

- **`plugins/neighbors/lib/`** = **单一真值**。所有领域逻辑（存储端口、消息流、锁、心跳、配置、文案）都在此，仅依赖 `node:` 内建 + 本目录（按需 `await import('redis')`）。**不再有 `common/`、不再有 `scripts/lib/` 镜像、不再有 bundle**——钩子按 `../lib` 直接解析此唯一真源、拷贝即跑、无需 install。
- **钩子真零第三方**：`scripts/*.mjs`（`on-*`、`idle-rewake`、`watcher-run`、`ensure-deps`）只用 `node:` 内建 + `../lib`。`ulid` 已 vendor 进 `lib/vendor/ulid.mjs`（随 `eta` 先例），`redis` 仅 `await import('redis')` 懒加载。故钩子无需任何 `node_modules`。
- **运行时：默认 bun、兼容 node**：MCP server 与钩子脚本由 `plugin.json` userConfig `RUNTIME`（默认 `"bun"`、可设 `"node"`）选 JS 运行时；`.mcp.json` 与 `hooks.json` 的 `command` 用 `${user_config.RUNTIME}`——零配置即 bun，设 `RUNTIME=node` 即整体切回 node。代码两 runtime 通用（只用 `node:` 内建 + 相对 import + vendored 依赖）。运行时只决定 JS 怎么执行，**不决定包管理器**——依赖安装始终走 npm（见下）。
- **运行时依赖（C′）**：运行时依赖（`@modelcontextprotocol/sdk`、`zod`、`redis`——redis 已是默认后端的一等依赖）以 `npm ci --omit=dev`（单一 `package-lock.json`，两 runtime 的 `node_modules` 解析一致）装进 **`${CLAUDE_PLUGIN_DATA}/node_modules`**（pid+TTL 自愈锁 + lockfile-hash 哨兵，只装一次；失败清半成品 + 非零退出）。安装逻辑单点化进 **`mcp/_ensure-deps-core.mjs`**（`node:` 零依赖共享核心），由两个消费者共用、防漂移：① **SessionStart 钩子 `scripts/ensure-deps.mjs`** = **预热**（让常态会话在 server 起来前备好依赖、秒启）；② **MCP bootstrap** = **主动确保者**（缺哨兵时自己装，见下）。
- **依赖解析锚定 `${CLAUDE_PLUGIN_DATA}`（不再靠 `NODE_PATH`）**：`mcp/_deps.mjs` 把 `createRequire` 锚在 `${CLAUDE_PLUGIN_DATA}`（`node_modules` 实际所在），走**标准 `node_modules` 树查找**解析 SDK/zod，再以 `file://` URL 动态 import。命门：**bun 的 `createRequire().resolve` 不认 `NODE_PATH`**（node 认、bun 不认），裸 ESM `import` 两 runtime 都不走 `NODE_PATH`——锚定标准树查找则 node + bun 双通。`.mcp.json` 已**删除 `NODE_PATH`**。`_deps` 带探测+回落（`CLAUDE_PLUGIN_DATA` 非本插件依赖根时回落本文件锚点 → 仓库 `node_modules`，dev/test 安全）。
- **MCP server 入口三段拆分**（命门：裸 ESM `import` 两 runtime 都不走 `NODE_PATH`）：
  - `mcp/neighbors-server.mjs` / `mcp/channel-server.mjs` = `node:` 零依赖 **bootstrap**——`ensureDepsReady()` **主动确保**依赖就绪后再动态 `import` 真实现。CC 与 SessionStart **并发**起 MCP（N=13 自然实验实证、Δ 双向跨零，竞态真实）：bootstrap 缺哨兵时**自己**装（复用 ensure-deps 同一把 pid+TTL 锁；他人正装则等其完成），**不再赌钩子先赢竞态**——需依赖的进程＝生产依赖的进程，竞态不再是正确性依赖。常态（npm cache 热）数秒内就绪；冷装 `npm ci` 超 CC ~30s 连接硬上限时本次 `exit(1)`，由钩子（独立进程）后台装完写哨兵 → 下次连接/会话**确定性自愈**（绝不再「死锁到要人手动跑」）。取代了旧的「被动轮询哨兵 28s 等不到即放弃」。
  - `mcp/_deps.mjs` = 用锚定 `${CLAUDE_PLUGIN_DATA}` 的 `createRequire().resolve`（标准 `node_modules` 树查找，含进程启动后才建的目录）+ `import(pathToFileURL())` 解析 SDK/zod 的 shim。
  - `mcp/neighbors-server.impl.mjs` / `channel-server.impl.mjs` = 真实现（从 `_deps` 取 SDK/zod，导出 `buildServer`/`handlers`/`runStdio`/`runChannel`）。
- **本地 dev**：`cd plugins/neighbors && npm install` 后 `npm test`（默认 `bun test`）或 `npm run test:node`（`node --test`，兼容）；测试在 `plugins/neighbors/tests/`，从插件内 `node_modules` 解析依赖。无 `CLAUDE_PLUGIN_DATA` 时 bootstrap 视为 dev、依赖在仓库 `node_modules`。
- **`plugins/neighbors/lib/messages.mjs`** = **agent/用户面共享文案的单一来源（双语 zh/en）**：每条文本一个 `{zh,en}` 对，`config.lang()`（`CLAUDE_PLUGIN_OPTION_LANG`，zh 默认/en opt-in）全局选语言，解析器 `L({zh,en})` 缺 en 回退 zh。静态串为访问器函数（`descSend()`/`noNeighbors()`…），带变量者为解构参数函数（`sentP2p({from,to,id,expects_reply})`…）；多片+循环装配用 vendored **Eta 4.6.0**（`plugins/neighbors/lib/vendor/eta.mjs`，零依赖，`autoEscape/autoTrim:false`）的 `compilePair` 模板（`listBlock`/`deliverBatch`/`lockProgressInjection` 等），persona 为 JS 模板装配。语境变体各保独立单元、绝不揉（`别并`）。详见 [`docs/messages-centralization-followups.md`](messages-centralization-followups.md)。

## 4. 作用域与锚定（`plugins/neighbors/lib/paths.mjs`）

两个会话"互为邻居" ⟺ 解析出的 neighbors 锚相同（Redis 后端则 ⟺ namespace 相同，§5）。

- **默认 `worktree`**：git 仓库内，从 git 根向当前目录找到的第一个 `.claude` 作锚（同工作树子目录共享）；非 git 用项目目录。同一仓库不同 worktree **默认隔离**。
- **`repo`（opt-in，`SCOPE=repo`）**：锚定 git 公共根（`git rev-parse --git-common-dir` 的父）→ 同仓库所有 worktree 共享一个 neighbors 空间。跨 worktree 互通要求**每个参与 worktree 都设 `SCOPE=repo`**。

会话本地 FS 标记目录：`<锚>/.claude/neighbors/`（阶段1 收口后域数据全在 Redis；此目录现仅留会话本地标记文件，如 `.watch/<sid>.pid` idle-watcher 单例 pid——本机作用域、非跨机域数据。channel-centric A1 已删 `.channel/<sid>.live` 频道活性标记，去重子系统蒸发）。

## 5. 存储抽象层（`plugins/neighbors/lib/storage/`）

领域逻辑全部 over **5 个 Store 端口**（不碰 `readdir`/`unlink`/Redis 命令）；端口经单例工厂 `storage/index.mjs` 取，直返对应 Redis 适配器。**Redis 是唯一后端**（跨机·原生 pub/sub）——阶段1 收口已删除 FS 后端与后端选择层（无 sqlite、无回退）。`STORAGE_BACKEND` 不再是后端开关，仅作「redis 地址内联旋钮」（`conn.redisUrl()` 解析其 scheme）。

### 5.1 端口与 Redis 后端

| 端口 | 关键方法 | 职责 |
|---|---|---|
| `MessageStore` | `publish(ch,msg)→{order}`、`list(ch)`、`maxId(ch)`、`claim(sid,id)`、`delete`、`listInboxSids`、`deleteInbox(sid)` | 广播/信箱消息读写；`ch`=`{kind:'broadcast'}`/`{kind:'inbox',sid,box:'new'|'cur'}`（信箱按会话 sid keyed，§5.3） |
| `KVStore` | `get/put/delete/patch/casNumber/incr/list`、`createIfAbsent(key,rec)`/`casDelete(key,field,expect)` | 标量 KV：ns ∈ `self\|bccur:chan\|bccur:hook\|cont\|status\|alias`（RMW 走单 Lua；`createIfAbsent`=SET NX 缺失即建、`casDelete`=字段守卫条件删，缺失→false） |
| `LockStore` | `tryCreate(id,rec)`、`read/list/remove(id,lease)/steal(id,lease)`、`handoff(id,lease,newHolder,newLease,newTs)`、订阅 `subscribe/unsubscribe/listSubscribers/listSubLockIds`、`acquireExclusive(...)` | 资源区段锁 + 订阅落盘（§11） |
| `LivenessStore` | `beat(sid,fields)`、`freshness(sid)`、`listFresh()` | 心跳/三态存活真值（§6） |
| `WatchPort` | `waitForChange({targets,predicate,onTick,tickMs,timeoutMs,signal})→{why}` | 阻塞条件等待（idle 唤醒/锁/应答的底座，§10）；Redis keyspace 通知 + 轮询兜底 |

- **后端**（`storage/index.mjs`）：恒为 Redis——`getKvStore/getMessageStore/getLockStore/getLivenessStore/getWatchPort` 经 `singleton` 直返对应 redis 适配器；`backendFor()` 保留导出但恒返 `'redis'`（供仍调用的代码路径如 find-session 走单路径）。redis 适配器**静态 import 但零依赖**——首次方法运行时才 `await import('redis')`，故纯函数路径（不触发 IO 的工厂调用）不加载 redis 包。
- **启动期 fail-fast**（`assertBackendReady`）：总是探测一次 Redis 连接，不可达即抛清晰错误——MCP server（`runStdio`/`runChannel` 的 `connect` 前）非零终止、hook 入口（`lib/backend-guard` 的 `assertBackendOrExit`）`exit 0` 快速退出。避免带病运行逐操作报错、及 redis 不可达时挂起。
- **部署现状**：`STORAGE_BACKEND` 是 **userConfig 旋钮**，**仅作 redis 地址内联**（单旋钮吃 scheme：`redis` / `redis://host:port` / `rediss://...`，redis 地址内联进取值，不再有独立 `REDIS_URL`；旧的 `fs` 值现等价于「默认本地 redis 地址」、不再切换后端）——`plugin.json` 声明 → CC 自动注入到 MCP server 与钩子；`.mcp.json` 两 server 的 `env` 亦显式转发（双保险）。`conn.redisUrl()` 从取值解析连接地址（含 `://` 用之、否则默认本地 `redis://127.0.0.1:6379`）。`NEIGHBORS_NAMESPACE` 仍为 env-only 高级旋钮。

### 5.2 `_order` 令牌（排序/游标的统一基准）

所有排序、投递游标、channel 去重一律按 **`_order` 令牌**（不再按 `msg.id`）。`publish` 返回 `{order}`、`list` 每条盖 `_order`：

- **Redis**：`_order = 全局 INCR seq`（`msg:seq`，到达全序）→ 抗跨机墙钟偏移（ULID 内嵌各机时钟会错序，seq 不会）。

`msg.id`（ULID 串）仍用于 `claim`/去重身份。

### 5.3 数据布局（Redis 键）与跨机

| Redis 键 | 内容 | 说明 |
|---|---|---|
| `<ns>:msg:broadcast:{z,h}` | 广播消息 | ZSET(score=seq)+HASH(id→JSON) |
| `<ns>:msg:inbox:<sid>:<box>` | 点对点(maildir 语义) | **按会话 sid keyed**（非别名，见下）；`new`=未读、`cur`=已读；`claim` 即 new→cur（含 `claimed_ts`），单 Lua 原子搬移（永不 new∩cur） |
| `kv:status:<sid>` | 任务简述 | **按 sid keyed**；记录内嵌 alias 作展示名；原子覆盖，只存最新（含 `ts`） |
| `kv:self:<sid>` | sid→别名（+ 存活）| 别名映射；存活 `beat_ts` 由 LivenessStore 单独建（服务端 epoch-ms 数值） |
| `kv:bccur:chan:<sid>` / `kv:bccur:hook:<sid>` | 广播双水位（§7/§8）| **两个独立 KV 键**：`chan`=channel 推进（投 `wake:true`）、`hook`=钩子推进（投 `wake:false`）。`kv:cont:<sid>`=续跑链计数。单写者隔离、绝不合一键 |
| `kv:alias:<别名>` | 别名认领（alias→sid）| `alias-claim.mjs` 的认领记录 `{alias_claim,sid,claimed_ts,lease}`；**寻址真值源**（send/query 经 `sidForAlias` 解析收件/视角别名→当前持有者 sid） |
| `lock:<lockId>` | 资源区段锁（§11） | 持有别名 + 租约 + `ns`（op/path）；交接=原子替换 |
| `locksub:<lockId>:<sid>` | 锁订阅（§11） | 订阅者 `{alias,sid,ts}`（FIFO）；释放方据此 notify/handoff |

- **内部存储一律按 sid keyed，alias 仅作展示名 + 寻址句柄**：信箱（`msg:inbox:<sid>`）、状态（`kv:status:<sid>`）、游标/self/cont 全 key by **会话稳定 sid**（`CLAUDE_CODE_SESSION_ID`）。**根因**：别名会被回收复用（alias-claim），非稳定身份——曾经 `msg:inbox:<别名>` 下，别名被新会话回收后会**继承旧持有者的信箱**；改 sid-keyed 后每会话有自己 sid 的信箱/状态，根除此问题。**寻址边界做 alias→sid 解析**：`send(to=别名)` 经 `alias-claim.sidForAlias` 把收件别名解析为**当前持有者 sid**、投到 `inbox:<sid>`（解析不到=未认领/离线→维持 `targetOffline`）；会话读**自己 sid** 的信箱（`collectUnread`/`hasUnread`/channel pump/reply 匹配皆按 `sessionId()`，不再先解析自己别名）；`query(as=别名)` 解析该别名当前 sid 读其信箱；`repliedRefsBy` 解析 senders 别名→sid。消息 `from` 字段仍存 alias（展示快照）。display（`list`/状态展示）时 sid→alias（经 `onlineAliases` 的 alias↔sid）。

- **原子写**：单 Lua（Redis 单线程仲裁）。
- **跨机正确性**：① `_order=seq` 全序；② liveness 全部时间取服务端 `redis.call('TIME')`（单时钟）；③ 键前缀 namespace=跨机稳定 **repoKey**（`NEIGHBORS_NAMESPACE` || git 根提交哈希前 16 hex || `local`），`{repoKey}` 哈希标签使同 namespace 键落同 slot；④ publish/claim/lock 全单 Lua 原子。
- **惰性创建**：只在实际写入时建；只启动不收发的会话仅登记 `self`。
## 6. 身份、在线发现与三态存活

- **别名**：SessionStart 为每会话生成可读别名（如 `amber-fox`），写 `.self`（`identity.mjs`，**不含 `beat_ts`**——存活由 `LivenessStore.beat` 单独建，避免 Redis 下 ISO 串令 Lua 算术报错）。平台注入 `CLAUDE_CODE_SESSION_ID`，故 `send`/`status`/`lock` 不收模型自填的 `from`——服务器经 `resolveAlias`（`identity.mjs`，轮询 `.self` 至就绪、预算耗尽抛"别名尚未就绪"）从注入 sid 解析别名后自动回填，回执也回显该解析别名。**别名是展示名 + 寻址句柄，非内部存储键**：内部信箱/状态/游标全按 **sid** keyed（§5.3），别名经 `alias-claim`（`kv:alias:<别名>`→sid）在寻址边界解析为当前持有者 sid——别名可回收复用故非稳定身份，sid（`CLAUDE_CODE_SESSION_ID`）才是会话稳定 id。
- **三态存活**（`heartbeat.mjs`）：活动期钩子打拍、等待期 transient watcher tick 打拍（纯空闲不打拍）。`aliveState(alias)` 据 beat 新鲜度 × pid 给 **ENGAGED**（近期活动）/ **AMBIGUOUS**（pid 活但 beat 陈旧：空闲/卡死，保守视活）/ **DEAD**（无存活）。天花板：心跳证进程存活、非"循环在推进"，空闲覆盖靠 pid 兜底。窗口 `HEARTBEAT_TTL`（30s，ENGAGED）/ `SESSION_DEAD_TTL`（1800s，DEAD 宽窗）。
- **在线发现（枚举倒置）**：真值源 = `LivenessStore.listFresh()`（`sessions.mjs::onlineAliases` 筛同作用域 + 有别名 + 新鲜者）；`~/.claude/sessions/<pid>.json` 进程注册表退为**本机 DEAD 快路径**（`process.kill(pid,0)` 验活），破除"枚举依赖注册表"的循环。
- **韧性降级**：注册表有 `.json` 却无一具期望结构（疑似平台升级改格式）→ `registryLooksStale()` 真，`list` 给"在线发现可能已失效、请更新插件"提示。收发不受影响。

## 7. MCP 工具（server 名 `chat`；`mcp/neighbors-server.mjs`）

解析后工具 id 形如 `mcp__plugin_neighbors_chat__<工具>`。

| 工具 | 作用 | 要点 |
|---|---|---|
| `send` | 发消息 | `to`=`"broadcast"`/别名；`reply_to` 填 `#编号` 表线程；`expects_reply` 标期待回应（§10）；`wake` 标"惊群广播应唤醒 idle"（§8）；body 默认不限（`MESSAGE_MAX_CHARS`）；广播受 `BROADCAST_MIN_INTERVAL` 限频（发方 `from` 由服务器从会话 sid 解析、不接受模型自填，见 §6） |
| `list` | 列在线邻居 | 每条附状态精简绝对时间 + 顶部"当前时间"锚点；注册表疑似失效给降级提示 |
| `status` | 更新自身任务简述 | 原子覆盖；任务转向/完成时诚实更新 |
| `query` | 查广播/私信历史 | `channel`（`broadcast`\|`inbox` 二选一、不混）+ `as`（视角，留空=自己）+ 过滤 `sender`/`unanswered`/`contains` + 分页（游标 `before`/`after` 或 `offset`，`limit`≤100）；每条 `#编号`、精简绝对时间、`↩#回复号`，有更多时尾附下一页锚点；**只读、不移动、不推进游标** |
| `lock` / `lock_list` | 资源区段锁（§11） | `lock(action="acquire"\|"release"\|"subscribe"\|"unsubscribe")` + 目标 `op`/`path` 二选一（独立命名空间）；`release(notify="one")` 原子交接；✅/❌ 明示持有；只读 `lock_list` 列活动锁 + 订阅者 |

- **线程化**：每条前缀 `#xxxxxx`（ULID 末 6 位 `shortRef`）；有 `reply_to` 显示 `↩#xxxxxx`。
- **时间**：对外统一 `timefmt.mjs` 渲染**精简绝对时间**（`[YYYY-]MM-DD HH:MM:SS` 含秒，仅跨年带年份，不用相对形式）+ fresh"当前时间"锚点；SessionStart 注入会话启动时间。

## 8. channel 推送服务器（server 名 `channel`；`neighbors` 插件的第二个 server；`plugins/neighbors/mcp/channel-server.mjs`）

与 `chat`（§7）同属 `neighbors` 插件的两个 MCP server 之一（独立进程，故障隔离：长生命周期推送泵 ≠ 无状态工具 server）。声明 `claude/channel` 能力，把邻居新消息**实时 PUSH** 进上下文（`<channel source="channel">` 事件）。**纯推送泵：不注册任何工具**（回复邻居走 `chat` 的 `send`；早期的 `reply` 工具已折叠进 `send`、删除）。

- **推送泵（`pump`，经 `withKeyLock('pump:'+sid)` 串行）**：**Redis keyspace 通知**触发（`subscribeKeyspace`，~50ms 去抖）+ ~2s 短轮询兜底 tick。Redis 单后端下 `send` 是纯 Redis `publish`（ZADD `msg:*:z` 键）、永不写 FS 目录，故 pump 触发盯 Redis **keyspace 事件**而非旧 `fs.watch`：专用 pub/sub 连接（`getRedisClient().duplicate()`）+ best-effort `CONFIG SET notify-keyspace-events 'KEA'`，订阅广播流 `<prefix>msg:broadcast:z` 与本会话私信 `<prefix>msg:inbox:<sid>:new:z`（按 sid、不依赖 alias 就绪）的 `__keyspace@0__:<key>` 通道，收到任一事件 → 去抖 `pump`。keyspace best-effort（托管 Redis 可能禁 `CONFIG`，§17 平台3）→ 失败纯靠 ~2s 短轮询兜底（正确性保证；wake:true 新消息侦测延迟由旧 30s 降到 keyspace 即时 / 最坏 ~2s）。pub/sub 专连在退出（`exitOnDisconnect` 的 `process.exit` 让 OS 回收，外加 SIGTERM/SIGINT 优雅退订）清理、勿泄漏。channel-centric A1：channel 投**一切 `wake:true`**（广播 + 私信）。扫广播（`_order > chan` 水位）+ 信箱 `new`（仅未认领、`wake:true`、`from!==自己`），按 `_order` 全序逐条经 `notifications/claude/channel` 推送。
- **wake 正交投递（§3）**：channel 投一切 `wake:true`、钩子投一切 `wake:false`——按 wake 轴**互斥分轨、零重叠、无去重层**（旧 `DELIVERY_MODE`/`channelmark`/`chancursor`/`channelPushed` 去重子系统已删除）。
  - **私信**：maildir per-message claim 天然分轨——channel `claim(expectWake=true)` 只认 `wake:true` 私信、钩子 `claim(expectWake=false)` 只认 `wake:false`。`expectWake` 谓词为 `CLAIM_LUA` 单段原子性质（`HGET` decode 后 `if (m.wake or false) ~= expectWake then return -1`，**置于 ZREM/HDEL 之前**），非两进程 JS 纪律（§7/HIGH A4）。
  - **广播**：双水位之 `chan` 键（见下）。仅推 `wake:true`，`wake:false` 由钩子在会话**活动时**经 `collectUnread` 投递（不丢、不打断 idle）。推/醒资格用共享谓词 `broadcastShouldWake(m)=!!(m && m._order!=null && m.wake)`（`deliver.mjs`，与 `hasUnread` §9 共用）。
- **逐条 await-resolve 后提交（HIGH A3）**：pump 对每条**先 `await server.server.notification()` resolve**，再立即提交（广播→推进 `chan` 水位到该条 `_order`；私信→`claim(expectWake=true)`）；**任一条 reject 即停在它之前**，水位只推进到首个未 resolve 之前一条（reject 那条下轮重试）——**绝不批量推、末尾一次写水位**。被越过的 `wake:false` 广播（channel 不投、无 I/O 可 reject）视为已处理、水位单调越过它（hook 水位独立投它，防卡死）。
- **广播双水位拆两键（CRITICAL A1，§7）**：每会话对广播流持**两个独立 KV 键** `bccur:chan:<sid>`（channel 写）与 `bccur:hook:<sid>`（钩子写）——单写者隔离、零跨进程 RMW。⚠️**绝不可**合并为一键两字段（KV `put/patch` 是整 key JSON GET→SET，两进程并发写同键 last-write-wins 互覆 → 双显 + 永不 GC）。channel 投 `_order > chan` 中 `wake:true` 的、推进 `chan`；钩子投 `_order > hook` 中 `wake:false` 的、推进 `hook`；两水位各自单调推过一切（投自己那类、跳过另一类）→ 无 stranding、无双显。**channel 从不 `commit`/`moveMessage` 广播**（只读 + 推 + 推进 `chan` 水位；私信经 `claim` 移动）。
- **别名启动竞态**：`.self` 由 SessionStart 写、MCP 启动时可能未就绪——`resolveAlias` 轮询至非空或预算耗尽（~10s）。先 `connect`（连接不被别名解析阻塞），别名就绪后才武装监听。
- **门控**：CC channels 仅 Anthropic 鉴权、自定义插件默认不在白名单，故**须 CC 以 `--dangerously-load-development-channels plugin:neighbors@neighbors-marketplace`（或 `server:channel`，或等效补丁）启动推送才生效**；不带标志时服务器仍连（纯推送泵、无工具），推送**静默丢弃**（best-effort）。

## 9. 钩子与投递（`scripts/on-*.mjs`、`deliver.mjs`、`hooks/hooks.json`）

- **SessionStart**：认领别名（幂等 claim / 新挑）、首启写广播游标基线（`maxId({broadcast})`）、`writeSelf`+`beat`、`gc`+`gcLocks`、注入身份文案（别名、工具引导、诚实维护状态、自律提醒）；旧 `agent` 模式追加首次武装指令。
- **PostToolUse**：`beat(sid,'active')` → `collectUnread`（只收 `wake:false`）→ 有未读必 `commit`（推进**广播 hook 水位** + 私信 `claim(expectWake=false)`，经 `withKeyLock('commit:'+sid)`）→ `drainResolved` 注入 lock-free/reply 超时呈现 → `display>0` 才注入。
- **Stop**：无 display → commit + 重置续跑链 + 放行；有 → 投递并 `block` 续跑（注入 + 自律提醒），受 `CONTINUATION_CAP` 约束（达上限停下交还用户，未读留待下次活动、不丢）。
- **wake 正交投递（channel-centric A1）**：钩子投**一切 `wake:false`**（广播 + 私信）、channel 投一切 `wake:true`——按 wake 轴互斥、零重叠、**无去重层**（旧 `channelMode`/`channelPushed` 去重分支已删）。`collectUnread` 只收 `wake:false`：广播按 hook 水位（越过一切、跳过 `wake:true`）、私信只 `claim(expectWake=false)`（`wake:true` 私信留待 channel claim）。投递语义：事件驱动、`_order` 双水位 + maildir、幂等（最坏重复注入一次、绝不丢）。**内容投递只发生在会话活动时**——空闲会话由 §10 唤醒拉回后投递。
- **唤醒判定**：`hasUnread`（§10/§8 用，idle-rewake/watcher-run）经 `broadcastShouldWake` 只认 `wake:true` 广播（按 `chan` 水位）+ `wake:true` 私信——唤醒归 channel（投一切 `wake:true`），`hasUnread` 是 channel 未生效时的兜底；channel 即时提交 `chan` 水位后它对 `wake:true` 自然查无未读、变 inert。
- **共享文案**：投递批尾 `DELIVERY_REMINDER`、期待回应标 `EXPECTS_REPLY_MARK`、persona 文案 `PERSONA_REPLY_NOTE` 等来自 `messages.mjs`（§3）。

## 10. idle 唤醒与 transient 等待（`scripts/idle-rewake.mjs`、`watcher-run.mjs`、`watch.mjs`、`waits.mjs`）

§9 钩子只在会话**活动时**触发，故纯等用户的 idle 会话收不到投递。idle 唤醒把"有新消息/等待满足"变成对 idle 会话的一次唤醒。两种武装方式由 `IDLE_WAKE_MODE` 选择。

### 10.1 `hook` 模式（默认；钩子武装 asyncRewake）

- **武装**：Stop + SessionStart 钩子声明 `asyncRewake:true`，CC 后台跑 `idle-rewake.mjs`（SessionStart 关冷启动缺口、Stop 每轮重武装），无需 agent 介入。
- **exit-2 契约**：经 `runWatcher` 阻塞监听（`fs.watch` 盯 `inbox/new`+`broadcast`，复合模式还加 `locks/`）；结束时**有未读（`hasUnread`）或任一 transient `.waits` 满足/过期（复合谓词，§10.3）→ `exit 2`** 唤醒；超时/孤儿/无别名/重复/无命中 → `exit 0`。
- **peek-only（不变量）**：idle-rewake 只"叫醒"、**绝不 commit**；唤醒后下个动作触发 PostToolUse → §9 投递+commit。投递+commit 仍由生命周期钩子唯一拥有。
- **单例**：`claimWatchPid(sid)`（`.watch/<sid>.pid`，`wx` 原子认领）防重复武装；退出/收信号清理。

### 10.2 `agent` 模式（旧版回退）

会话以 `Bash(run_in_background)` 启动 `watcher-run.mjs`（三模式：ambient / `--lock-free <res>` / `--reply-to <id> [--responder]`）；watcher 退出触发 `task-notification` 唤醒。re-arm 是提示契约（SessionStart 武装 + watcher 退出 stdout 重启指令 + PostToolUse 节流提醒），其脆弱性正是 `hook` 模式取代它的动机。

### 10.3 transient lock/reply 等待（`.waits` + 复合谓词）

`lock(wait=true)` / `send(expects_reply)` 的"等待被唤醒"在 `hook` 模式不再依赖 agent 武装 watcher：

- **handler 武装**：MCP server（`lockAcquireText` / `sendMessage`，进程有 `CLAUDE_CODE_SESSION_ID`）写 `.waits/<sid>/<id>.json`（lock：`{kind:'lock-free',resource,deadline}`；reply：`{kind:'reply',reqId,responder,sinceId,deadline}`，`deadline=now+LOCK_WAIT_TIMEOUT|REQUEST_DEFAULT_TIMEOUT`，**handler 算入、hook 不重算**），返回「结束本回合即可，自动唤醒」文案——无 Bash 悬空引用。sid 不可得 / 超 `MAX_TRANSIENT_WATCHERS` → 回退 agent 文案（`canArmHookWait`）。
- **复合谓词**：`idle-rewake` 经 `runWatcher` 的 `waitDeps` 把谓词从纯 `hasUnread` 扩为 `hasUnread || waitsWouldWake`（lock 满足=`lockFree`、reply 满足=`hasReply||hasFromAfter`、**任一 wait 过期也唤醒**）。`waitDeps=null`（agent 路径）时字节退化为原 ambient，无回归。
- **settleWaits（收尾）**：满足/过期的 wait 写 `.resolved` 标记（lock-free 满足/过期、reply 仅过期；reply 满足靠真消息注入）→ 删 wait。**先写标记再删**（崩溃则安全重触发、不丢）。`reply 超时也唤醒`（对齐 agent watcher-run、消灭 `expects_reply` hang-forever）。
- **唤醒呈现**：reply 到达=真未读由 §9 注入；lock-free / reply 超时无消息可推 → `.resolved` 标记由下个 PostToolUse 排空（读后删、仅一次）注入「区段可再试 / 应答超时，自行决定」。
- **channel 让位（channel-centric A1）**：idle-rewake 的 `hasUnread` 读 `chan` 水位 → channel 即时提交 `wake:true` 后它对 `wake:true` 自然查无未读、变 inert（无需读 channel 存活标记主动让位；`channelmark`/`DELIVERY_MODE` 已删）。`wake:false` 本就不 idle 唤醒（钩子活动时投递）。lock-wait 仍由 idle-rewake 自盯（channel 永不投递 lock-free）。**注：idle-rewake/waits/watcher-run 子系统属后续阶段（A2）删除范围，本阶段暂留并适配。**
- 设计/验收/对抗复审见 [docs/lock-reply-hook-unification.md](lock-reply-hook-unification.md)。

### 10.4 共性

- **降级**：唤醒漏一次 = 优雅退回"下次活动才收到"（不丢）。best-effort 的一声"叮"。
- **唤醒只能由会话自身回合产生**：本地无"外部注入 prompt 触发回合"通道（`exp/notify-mechanism/`、`exp/ide-ws/` 调查）；可产生的唤醒只有后台任务退出（`task-notification`，agent）与 asyncRewake（hook）。channel 推送（§8）是第三条、由 CC 平台触发回合。

## 11. 资源区段锁、心跳与同步协作（`plugins/neighbors/lib/{locks,heartbeat,lockoverlap,alias-claim}.mjs`）

并发会话改同一代码库时的协作原语，建在「LivenessStore 心跳 + WatchPort 条件等待」上。设计与 POC 见 [docs/archive/specs/2026-06-15-…](archive/specs/2026-06-15-neighbors-coordination-sync-lock-design.md)。

- **资源区段锁（advisory）**：**目标分两个独立命名空间**（`canonicalizeTarget({op,path})→{ns,canonical}`，恰填其一）：`path`（仓库相对路径，分段前缀级联冲突，`src/au` 不撞 `src/auth`）与 `op`（扁平精确名，仅同名冲突、不级联）；**跨命名空间永不冲突**。`conflict` ns 感知，`ns ?? 'path'` 默认（兼容升级前无 ns 字段的旧锁，消除迁移期双授）。**lockId 非对称（向后兼容）**：path=`sha256(canonical)`（与旧版字节相同→既有 path 锁 id 不变、零孤儿）、op=`sha256('op:'+name)`（op 名禁 `/``:`、path canonical 不含 `:` → 两空间 id 永不撞）。`lockAcquire(ns,canonical,...)` **后端能力分支**：
  - **FS**：扫重叠（就地回收 DEAD/遗弃者）→ `wx` 原子建 → 重叠 verify-min 总序去重；偷陈旧锁 = **捕获-rename（源独占，POC 实测，曾据此推翻会双持有的 rename+读回校验）**。同资源 acquire 经 `withKeyLock(acquire:id)` 串行。
  - **Redis**：单段 `acquireExclusive` Lua（扫重叠 + 偷 + 建一次原子提交，防跨进程双授；`conflict` 在 Lua 内 ns 感知镜像，parity 测试守漂移）；`reclaimable` 判定（端口无关）留 JS、偷/建在后端。
  - 租约由持有者心跳自动续约（DEAD 或超 `LOCK_HOLD_TTL` 遗弃 → acquire 主路径回收 + SessionStart `gcLocks`）。`lock_release` 仅持有者可。**不做死锁检测**（`LOCK_WAIT_TIMEOUT` 兜底）。别名认领（`alias-claim.mjs`）已解耦至独立 KV 键空间 `ns:alias`（`createIfAbsent` 跨机互斥 + `casDelete` lease 守卫回收 + `gcAliasClaims` 兜底清孤儿），不再寄生 lock 键空间；`isLockRec`/Lua type-guard 仅留作畸形记录防御。
- **订阅 + 通知 + 原子交接**：会话可 `subscribe` 一把被占的锁（登记 `locksub/<id>/<sid>.json` + 武装 lock-free wait；`acquire wait:true` 冲突时自动订阅）。持有者 `release(notify=...)`：`all`（默认，释放 + 清订阅，等待者各经 `lockFree` 谓词唤醒重抢）/ `one`（把锁**原子交接**给一个订阅者：FS `read 验 lease → atomicWriteJson 原子替换`（不删-再建、锁文件全程存在→无空窗）、Redis `HANDOFF_LUA` 单段强原子，换 lease+重置 acquired_ts+清 note）。被交接者经新谓词 **`lockHeldByMe`**（读精确锁记录 holder===alias）被唤醒、醒来即持有（**绝不重抢**）：`waitMet` lock-free = `lockFree ∨ lockHeldByMe`，`settleWaits` 区分 `.resolved` 的 `handed`/`maybe-free`/`timeout`、`on-post-tool-use` 按 outcome 分流（handed→已持有 / freed→重抢）。交接目标由 `chooseHandoffTarget`（`to` 或 FIFO）**按 sid 复核 `.waits` 有活 lock-free wait** 选定（排除别名回收幽灵）；无合格目标/handoff 失败 → 退化 `all`。`gcLockSubs`（SessionStart）清 DEAD 订阅者（刻意只滤 DEAD、非 reclaimable：空闲长等者不丢订阅）。
- **同步请求/应答**：`send(expects_reply:true)` 标消息；`hook` 默认写 `.waits` reply 记录、由复合谓词唤醒（§10.3），`agent` 回退返 `--reply-to` 武装指令。reply 匹配扫 `inbox/{new,cur}`（防 commit 移走漏判），应答到达 / 超时 / 对端 DEAD 唤醒（hook 超时也唤醒）。
  - **reply 匹配按 `shortRef` 粒度（契约）**：agent 全程只见 `#xxxxxx`（末 6 位）并据此线程化 `reply_to`，而 watcher 武装传完整 ULID `reqId`——`hasReply` 两侧归一 `shortRef` 才命中。`broadcast+expects_reply` 无 responder 兜底时全靠 `hasReply`。**残留（by design）**：回复方完全不线程化的 broadcast 回复无法匹配。
- **LLM 契约（防误闯临界区）**：`lock(action="acquire")` 以 ✅/❌ 明示持有；**`lock-maybe-free` 唤醒只表示"可再试"、你尚未持有**，必须再 acquire 确认 ✅ 才可进入——写进工具返回文案（`lockReacquireWarning`，§3）。**例外：被交接**（`release(notify="one")`）时 `handed` 唤醒表示你**已持有**，直接进、绝不重抢（`lockHandedToYou`，与 `lockReacquireWarning` 反语义、独立勿并）。

## 12. 垃圾回收（`plugins/neighbors/lib/gc.mjs`，SessionStart best-effort）

**后端无关、纯领域 over 端口**（无 readdir/unlink）：

- **广播水位线**：取每个活跃会话的 `min(chan, hook)` 双水位（一条广播对某会话「完全已投递」⟺ `wake:true`(chan) 与 `wake:false`(hook) 都越过它），删所有活跃会话此值之下的旧广播（绝不删未读；任一水位为 null 或混型则跳过）。
- **私信 `cur/`**：已读按 `claimed_ts` 7 天保留期清；未读（`new/`）永不清。
- **死会话**：驱动自 `listFresh` 的 server-clock ageMs，进程已死且逾 30 天 → 清其残留（`.self`/游标/状态/信箱/`.watch`，self 最后删作哨兵）。**信箱/状态/游标全按 sid keyed**（§5.3）→ 随死 sid 一并清、**无须别名复用守卫**（复用别名的新会话有自己 sid 的信箱/状态，绝不继承死者的）；别名认领（`kv:alias`）由 `gcAliasClaims` 经 lease 守卫单独回收。

## 13. 配置（`plugins/neighbors/lib/config.mjs`；`plugin.json` userConfig + `.mcp.json` 转发 + env 继承）

**约定：项目默认信任 AI Agent，数值型*限制*默认 `0=不限/关闭`、均 opt-in；能力开关（`IDLE_WATCH`）/ liveness 类（强制非 0）单独说明。** 数值项经 `intOption(key,def)` 防御式解析（空/非法/负 → 默认）。

| 键（`CLAUDE_PLUGIN_OPTION_*`） | 类型 | 默认 | 作用 |
|---|---|---|---|
| `CONTINUATION_CAP` | number | `0`=不限 | Stop 无人介入时连续续跑上限 |
| `SCOPE` | string | `worktree` | `repo` 让同仓库所有 worktree 共享 |
| `BROADCAST_MIN_INTERVAL` | number 秒 | `0`=不限 | 同会话两次广播最小间隔 |
| `MESSAGE_MAX_CHARS` | number | `0`=不限 | 单条 body 字符上限 |
| `STATUS_MAX_CHARS` | number | `0`=不限 | 状态 text 字符上限 |
| `IDLE_WATCH` | bool | **开** | idle 唤醒开关；`0/false/off` 关。**能力开关、默认开** |
| `IDLE_WAKE_MODE` | string | `hook` | `hook`（asyncRewake）/ `agent`（旧版自武装）；仅钩子用 |
| `IDLE_WATCH_TIMEOUT` | number 秒 | `0`=不超时 | watcher 自退出超时；N>0 作保活脉冲 |
| `HEARTBEAT_TTL` | number 秒 | `30` | 心跳新鲜窗口（ENGAGED）。**liveness，强制非 0** |
| `SESSION_DEAD_TTL` | number 秒 | `1800` | beat 陈旧判 DEAD 的宽窗（跨机/无 PID 快路径时）。**liveness** |
| `LOCK_HOLD_TTL` | number 秒 | `1800` | 锁租约窗口：超此无活动 → 遗弃可回收 |
| `LOCK_WAIT_TIMEOUT` | number 秒 | `120` | 等锁兜底唤醒超时。**liveness，强制非 0** |
| `REQUEST_DEFAULT_TIMEOUT` | number 秒 | `300` | 等应答兜底唤醒超时。**liveness，强制非 0** |
| `MAX_TRANSIENT_WATCHERS` | number | `4` | 每会话并存临时 watcher（等锁/应答）上限 |
| ~~`DELIVERY_MODE`~~ | —— | 已删除 | channel-centric A1：投递按 wake 轴互斥分轨（channel 投 `wake:true`、钩子投 `wake:false`）、零重叠、**无去重层** → 旋钮连同 `channelmark`/`chancursor`/`channelPushed` 子系统删除（§8） |

**存储/路径 env**：`STORAGE_BACKEND`（单旋钮吃 scheme，默认 `redis`；redis 地址内联、无独立 `REDIS_URL`；仅作 redis 地址、非后端开关）现为 userConfig 旋钮（§5 部署现状）；`NEIGHBORS_NAMESPACE`（Redis 跨机键前缀）、`NEIGHBORS_PROJECT_DIR`/`CLAUDE_PROJECT_DIR`/`NEIGHBORS_DIR`（锚定）仍为 env-only（非 config.mjs，靠进程环境继承）。

- **转发机制**：userConfig 经 `CLAUDE_PLUGIN_OPTION_<KEY>` 到达钩子（CC 自动注入）与 MCP（CC 自动注入 + `.mcp.json` 的 `${user_config.KEY}` 显式转发，双保险）。`STORAGE_BACKEND` 现已声明为 userConfig 并在 `.mcp.json` 转发（§5 部署现状）。
- **`RUNTIME`（特例 userConfig）**：不经 `config.mjs`、不作 `CLAUDE_PLUGIN_OPTION_*` 行为旋钮，而是直接在 `.mcp.json`/`hooks.json` 的 `command` 字段以 `${user_config.RUNTIME}` 展开——决定 MCP server 与钩子脚本用哪个 JS 运行时执行（默认 `bun`、可设 `node`）。见 §14。

## 14. 运行时、依赖装载与版本

- **运行时（默认 bun、兼容 node）**：MCP server 与钩子脚本的 JS 运行时由 `plugin.json` userConfig `RUNTIME`（默认 `"bun"`、可设 `"node"`）选定；`.mcp.json` 与 `hooks.json` 的 `command` 均用 `${user_config.RUNTIME}`——零配置即用 bun，设 `RUNTIME=node` 即整体切回 node。代码两 runtime 通用（只用 `node:` 内建 + 相对 import + vendored 依赖）。运行时只决定 JS 怎么执行，不决定包管理器。
- **运行时依赖装载（C′）**：MCP server 入口为 `node:` 零依赖 bootstrap（`mcp/neighbors-server.mjs`/`channel-server.mjs`），以 `ensureDepsReady()` **主动确保**依赖就绪——缺哨兵时 bootstrap **自己**跑安装（`mcp/_ensure-deps-core.mjs` 共享核心，与 SessionStart 钩子 `ensure-deps.mjs` 共用同一把 pid+TTL 锁；钩子降级为预热），不再赌钩子先赢「CC 与 SessionStart 并发起 MCP」的竞态——就绪后动态 import `*.impl.mjs` 真实现。`@modelcontextprotocol/sdk`/`zod`/`redis` 经 `npm ci --omit=dev` 装进 `${CLAUDE_PLUGIN_DATA}/node_modules`；SDK/zod 经 `mcp/_deps.mjs` 锚定 `${CLAUDE_PLUGIN_DATA}` 的 `createRequire().resolve`（标准 `node_modules` 树查找）+ `import(fileURL())` 解析。**依赖解析不再靠 `NODE_PATH`**：bun 的 `createRequire().resolve` 不认 `NODE_PATH`（node 认、bun 不认），裸 ESM `import` 两 runtime 也都不走——锚定标准树查找则双通；`.mcp.json` 已删除 `NODE_PATH`、只注册 `chat`/`channel` 两服务器。依赖安装始终用 npm（单一 `package-lock.json`，两 runtime 解析一致）。**无 bundle、无 esbuild、无 `npm run build`**。
- **钩子零打包**：钩子脚本（`scripts/on-*.mjs`、`idle-rewake.mjs`、`watcher-run.mjs`、`ensure-deps.mjs`）只用 `node:` + `../lib`（`ulid` 已 vendor，`redis` 懒加载），拷贝即跑、不需 install、不打包。改 `lib/*` 或 `mcp/*.mjs` 后直接提交即可——**无派生物需重建**（曾有的 2 bundle + 42 `scripts/lib/` 镜像 + `bundle-freshness.test.mjs` 均已删除）。
- **测试与 CI（双 runtime）**：`npm test` = `bun test tests/`（默认 bun）；`npm run test:node` = `node --test`（兼容）。`bun test` 完整兼容现有 `node:test` 套件（567 全 pass、零重写）。钩子/worker 的脚本子进程 spawn 用 `process.execPath`（node-test 下 node、bun-test 下 bun，各自自测）。CI 矩阵 `test-node`（Node 22/24）+ `test-bun`（bun），双 runtime 都证明。
- **版本**：`plugin.json`/`marketplace.json` 不写 `version` → CC 以 **commit SHA** 当版本，每次提交即新版本。

## 15. 约束与非目标

- **文件系统**：`~/.claude/sessions/`（PID 注册表）与 `<锚>/.claude/neighbors/`（会话本地标记 `.watch`）须 Linux 原生 FS（WSL 勿放 `/mnt/c`）——依赖 `process.kill` 验活与 pidfile 语义。域数据全在 Redis（跨机），代价是依赖外部 Redis。
- **信任模型**：同一用户、同一项目、协作（非对抗）。`from`/别名由服务器从会话 sid 解析（非模型自报）、仍非对抗防御；限频等是协作自律、非安全边界。
- **在线发现脆弱**：依赖未文档化的 `~/.claude/sessions` 格式（平台升级可能失效，§6 给降级），但收发不受影响。
- **idle 唤醒 best-effort**：`hook` 模式靠 asyncRewake（CC 未文档化内部机制，随版本可能变）；`agent` 模式靠自武装 + re-arm。漏唤醒退回"下次活动才收到"、不丢，非保证送达。
- **`channel` 推送**：CC channels 须 `--dangerously-load-development-channels`（或等效补丁）生效；不带标志服务器仍连（纯推送泵、无工具）、推送静默丢弃。channel-centric A1：channel 投**一切 `wake:true`**（广播 + 私信），`wake:false` 永不经 channel（钩子活动时投递，§8）；广播双水位之 `chan` 键由 channel 单写、私信 `claim(expectWake=true)`。`channel` 自身从不 `commit` 广播。机制随版本可能变。
- **subagent 非邻居**：Agent/Task 派生的子代理不触发会话级钩子、无 `.self`/别名、不注册 pid，不能作可寻址独立通信方（至多借宿主单向代发）。详见 [SUBAGENT.md](SUBAGENT.md)。
