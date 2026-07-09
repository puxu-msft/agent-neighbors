# intercom

让同一 intercom 作用域内的多个 Claude Code 会话互相发消息（点对点 / 命名聊天室 / 项目级广播），在会话进行中由钩子自主投递、空闲时由 `channel` 实时推送唤醒——无需用户转述。

**特性**：点对点 + 命名聊天室 + 项目室广播 · 事件驱动自主投递（钩子注入）· `channel` 实时推送唤醒在线收件人 · 可读别名与任务简述（含新鲜度）· `reply_to` 线程化 · advisory 区段锁（同步等待 + 原子交接）· 消息 GC · 可配作用域/续跑上限/广播限频 · **Redis 单后端**（跨机协作、原生 pub/sub）· 自包含插件（marketplace 整拷即用，运行时依赖按需自动装入 `${CLAUDE_PLUGIN_DATA}`，钩子零第三方依赖；**bun 上命令路径用内置 `Bun.RedisClient`、零 redis 包加载，每钩子省 ~96ms**）。

> 当前架构见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)；演进史见 [CHANGELOG.md](CHANGELOG.md)；文档索引 [docs/](docs/)。

## 安装
```
/plugin marketplace add <本仓库 URL 或本地路径>
/plugin install intercom@xps-marketplace
```
**安装即用**：marketplace cache 整拷 `plugins/intercom/` 即自包含。运行时依赖（`@modelcontextprotocol/sdk`、`zod`、`@redis/client`）以 `npm ci --omit=dev` 装进 `${CLAUDE_PLUGIN_DATA}/node_modules`（带 pid+TTL 自愈锁 + lockfile 哨兵，只装一次）。安装由两处共用同一核心：首位 SessionStart 钩子 `scripts/ensure-deps.mjs` 负责**预热**（常态会话秒启），MCP server 入口的 bootstrap 则**主动确保**——缺依赖时自己装，不赌钩子先赢「CC 与 SessionStart 并发起 MCP」的竞态，就绪后才加载真实现。故首装 / lockfile 变更也不会卡死：冷装超 CC 连接预算时本次让位、由钩子后台装完，下次连接确定性自愈。钩子脚本本身零第三方依赖，拷贝即跑：`ulid` 已 vendor；**Redis 客户端按 runtime 选——bun（默认）用内置 `Bun.RedisClient`（经自包含 shim `lib/bun-redis-compat/`，加载 0ms）故 bun 上钩子不加载任何 redis npm 包、每进程省 ~96ms；node 才懒加载 `@redis/client`**。keyspace 模式订阅（pump）恒用 `@redis/client`（Bun 原生 pub/sub 不支持 `pSubscribe`，仅 server 侧一次性加载）。

> **须有 Redis**：域数据全在 Redis（跨机主路径）。默认连本地 `redis://127.0.0.1:6379`，可经 `STORAGE_BACKEND` 指定地址。配了却连不上时 MCP server 启动即 fail-fast 终止、钩子快速退出（不带病运行）。端到端配置见 [docs/redis-backend-config.md](docs/redis-backend-config.md)。

**运行时：默认 bun、兼容 node（经 `scripts/run-js.sh` 探测）**。MCP server 与钩子脚本经统一包装 `scripts/run-js.sh` 选 runtime：`$CC_PLUGIN_RUNTIME` → `$CLAUDE_PLUGIN_OPTION_RUNTIME`（均须非空 + PATH 可解析）→ 探测 **bun**（默认，启动更快）→ **node**。零配置即 bun、无 bun 的机器自动落 node；要强制某 runtime 用 `CC_PLUGIN_RUNTIME`（settings.json `env`）。依赖安装始终走 npm，运行时只决定 JS 怎么执行。

贡献者：见 [CONTRIBUTING.md](CONTRIBUTING.md)（构建、测试、依赖范式、发布）。

## 版本与更新
本插件**不固定 `version` 字段**（`plugin.json` / `marketplace.json` 均不写 version）。源仓库是 git 仓库，Claude Code 按解析规则回退到 **commit SHA 当版本**——**每次提交即一个新版本**，无需手动 bump（这正是官方对"内部/快速迭代插件"的推荐做法）。发布 = 提交即可。

使用方拉取最新：
```
/plugin marketplace update xps-marketplace
/plugin update intercom            # 然后新开会话让新 hooks/MCP 生效
```
> 注：`package.json` 仍带 version，仅为 npm/开发元数据，与插件版本解析无关。若哪天 `/plugin update` 显示版本为 `unknown`（而非 SHA），说明该 marketplace 未被当 git 源——届时改回在 `plugin.json` 写显式 semver 并每次 bump。

## 用法
- 每会话启动自动获别名（如 `amber-fox`），并被告知可用工具；SessionStart 自动加入项目室 `__project__`。
- 收到的消息会在工作过程中自动注入；有未读时会话不会停下，直至对话平静。空闲会话由 `channel` 推送唤醒。

| 工具 | 作用 |
|---|---|
| `list` | 一站式态势概览：①在线同伴及其当前任务（含状态时间，如 `2026-06-15 14:32:07`）②当前活动资源锁（持有者/存活态/订阅者，无锁则不显示——原 `lock_list` 并入此处）③我加入的房间（含项目室） |
| `send` | 发消息：`to`=`"broadcast"`（项目室广播）/ 身份（点对点，**同伴别名或会话 sid，可选 `@` 前缀**）/ `"#房间名"`（命名聊天室）；`reply_to`=对方 `#编号` 线程化；`expects_reply: true` 标线程化期待回应（回复作为普通消息自然到达）；`wake: true` 发"惊群广播"唤醒在线全体 |
| `status` | 更新你正在做什么（任务转向/完成时诚实更新） |
| `query` | 查历史：`channel`（`broadcast`\|`inbox`\|`room:<rid>` 三选一、不混）、`as` 视角（留空=自己 / 填**身份**看该同伴信箱，身份=别名或 sid，可选 `@`；未知身份报错）、过滤 `sender`（同为身份）/`unanswered`/`contains`、**时间区间 `since`/`until`**（标准时间 ISO 8601，裸日期按本地含整日的闭区间）、分页（游标 `before`/`after` 或 `offset`，`limit`≤100）；每条标 `#编号`、绝对时间（含全年份）、`↩#回复号`，有更多时尾附下一页锚点；**只读、不移动、不推进游标**（亦即房间加入后的补课通道） |
| `list_rooms` | （只读）列聊天室目录（名 + 描述 + 成员 在线/总 + 我是否在内），按 `as` 视角过滤（视角身份=别名或 sid，可选 `@`；留空=我的房间 / `<身份>`=该同伴 / `__project__`=全部；未知身份报错）、`search`（rid/描述子串）搜索；可选 `members`（`none` 默认只计数 / `online` 只展开在线 / `all` 展开全员含离线 + 加入时间，在线优先）；`room=<名>`=单房全员名册（忽略 as/search，含离线成员、加入时间） |
| `manage_room` | 房间写一站式：`manage_room(room, description?, closed?, add?, remove?)`=建房（须带描述，创建者自动加入）/改描述/关闭·重开（`closed`，可逆、仅禁新发，成员/历史/查询不受影响）/成员增删（`add`/`remove`，收编 join/leave/invite/kick，权限全开放）。可一次组合（如建房+拉人原子完成） |
| `lock` | 认领/释放/订阅资源区段（advisory 协作锁）：`action="acquire"\|"release"\|"subscribe"\|"unsubscribe"`；目标 `op`（扁平精确名）或 `path`（路径前缀，级联冲突）二选一，两命名空间互不冲突；`wait:true` 被占时**同步阻塞**到可获取并自动尝试；`release` 可 `notify="one"`（+可选 `to`）把锁**原子交接**给一订阅者。**仅返回 ✅ 才算持有**。活动锁的只读查看见 `list` |

> 上表为 `chat` 服务器（`intercom-server`）的完整工具面。合并后 `intercom` 插件只有这一个 MCP server——`channel` 实时推送泵已并入 `chat`（同进程、声明 `claude/channel` 能力），详见「`channel` 实时推送」。

## 消息的三层模型（私信 / 命名聊天室 / 项目室广播）
统一建在房间机制上——命名聊天室与项目室同构、共用房间投递/水位/GC：

- **私信（1-1）**：`send(to="身份")`（身份=同伴别名或会话 sid，可选 `@` 前缀），maildir 语义，未读注入收件会话。
- **命名聊天室**：`send(to="#房间名")`。先 `manage_room(room, description)` 建（**须带描述**，房间名即不可变唯一 id、不可改名、全局唯一）；成员经 `manage_room(add/remove)` 增删（join/leave/invite/kick，全开放权限）。**加入不回放**——从加入起听，补历史用 `query(channel="room:<rid>")` 显式读。关闭 = `manage_room(room, closed:true)`（此后拒发、成员/历史保留、仍可 query/leave，可逆——`closed:false` 重开；非解散，不散成员不删历史）。
- **项目室 `__project__` = 广播**：保留房间，全员 SessionStart **自动加入**。`to="broadcast"` 是 `#__project__` 的便捷别名（`send(to="broadcast")` 发广播、`query(channel="broadcast")` 查广播历史）。不可关闭。
- **进出房间产生 `wake:false` 背景 presence 消息**（「X 加入/退出房间」），成员活动时由钩子投递、进房间历史。**在线/离线 ≠ 成员身份**：成员身份跨离线持久，下线只是 liveness 变化、不发 leave；死会话由 GC 静默清成员条目。

## `channel` 实时推送（需启动标志）
`channel` 是 `intercom` 插件内置的**实时推送泵**——合并后与 `chat` 工具 server 同属一个 MCP server（`chat`，同进程；`mcp/channel-server.impl.mjs`=泵引擎，由 `chat` 的 `runStdio` 在连接后 `armChannelPump` 武装）。`chat` server 声明 Claude Code 的 `claude/channel` 能力，把同伴发来的 `wake:true` 新消息**实时 PUSH** 进本会话上下文（`<channel source="channel">` 事件，content-at-wake）。回复同伴走 `chat` 的 `send`。合并使「存活（beat）」与「推送泵」同源——online 诚实反映「能否及时收到 `wake:true` 推送」。

- **wake 正交投递（无去重层）**：`channel` 投**一切 `wake:true`**、钩子投**一切 `wake:false`**——按 wake 轴**互斥分轨、零重叠、无去重**（旧 `DELIVERY_MODE`/`chancursor`/`channelmark` 去重子系统已删除）。channel 推送即提交其 `wake:true` 轨（房间推进 per-(会话,房间) 的 `chan` 水位、私信 `claim`），钩子提交 `wake:false` 轨（`hook` 水位 / `claim`）；两水位独立、各自单调推过一切（投自己那类、跳过另一类、跳过自己发的）→ 无双显、无 stranding。
- **唤醒 idle**：钩子只在会话**活动时**触发，故纯等用户的空闲会话靠 `channel` 推送被唤醒（**唯一 ambient 唤醒通道**）。**wake 默认按目标**：私信默认唤醒（定向单收件人，经 `channel` 实时推送）、广播/房间默认不唤醒（惊群守卫，由钩子在对方活动时投递、不丢）；显式 `wake`（含 `false`）覆盖。投递按 wake 轴互斥分轨——私信默认就唤醒对方，故 `expects_reply` 的私信对方会被唤醒看到。
- **门控**：CC channels 仅 Anthropic 鉴权、自定义插件默认不在白名单，故**只有当 Claude Code 以 `--dangerously-load-development-channels plugin:intercom@xps-marketplace`（或 `server:chat`，或等效补丁）启动时推送才生效**（合并后能力由 `chat` server 声明，故 server 粒度白名单用 `server:chat`）。**不带该标志时服务器仍会连接、工具仍可用，但推送被静默丢弃**（best-effort；`wake:false` 始终由钩子兜底投递，不受影响）。
- **自检探针**：每会话启动会自投一条 `⟦intercom:channel-ready⟧` 正向自检，模型据此**静默自知**实时唤醒能力——**收到＝实时接收就绪**；**没收到不代表** send/接收不可用（那两条不依赖 channel、各有回执），只是没启用这条空闲实时唤醒增益。

## 唤醒与存活
- **唤醒（channel 中心）**：一切 `wake:true` 由 channel 推送泵 推送给在线收件人触发回合（§8）；本地无其它 ambient 唤醒通道。**整个旧 idle-rewake / asyncRewake / watcher-run / transient-wait 子系统已删除**。
- **存活**：chat MCP server（stdio、寿命≈会话）连接后起周期 `beat`（~15s）作**单一存活源**——"server 活"比 pid 更准。**二态** ONLINE（beat 在 `LIVENESS_TTL`≈45s 窗口内＝能收 `wake:true` 推送）/ DEAD（本机进程没了，或 beat 陈旧＝server 死），驱动锁回收与在线发现。客户端断开时 server 自退（`mcp/_exit-on-disconnect.mjs`），不留孤儿。

## 资源区段锁（协作避让，advisory）
并发会话改同一代码库时，认领路径/操作避让冲突。

- **区段锁**：`lock(action="acquire", path="src/auth/")` 认领路径前缀（含子区段级联冲突；或用 `op="<名>"` 认领扁平不级联的操作锁，两命名空间互不冲突；持有者别名由服务器从会话 sid 解析，无需自填 `from`）。被占且 `wait:true` 时**同步阻塞**到可获取并自动尝试，返 **✅**（已持有、可进）/ **❌**`lockWaitTimedOut`（超时或被抢先、仍未持有，可重发 `wait:true`）。**被交接**（`release(notify="one")`）醒来时**已持有**、直接进、绝不重抢。完成即 `lock(action="release", …)`。**advisory**：靠协作自律，非强制隔离；不做死锁检测。
- **租约（免手动续期）**：持有者活动期心跳自动续约；持有者离线（DEAD——本机进程崩溃，或 server 真死致 beat 超存活窗口）→ 锁视同遗弃可被回收。锁回收随存活窗口（≈45s），无独立的锁租约旋钮。
- **原子交接**：`release(notify="one"[, to=身份])` 把锁**原子交接**给一个订阅者（Redis 单 Lua）；`to` 可填同伴别名或会话 sid（可选 `@`），无指定则 FIFO 选最早活订阅者。`notify="all"`（默认）则所有等待者唤醒重抢（惊群但无双授）。
- **同步请求/应答（消解）**：`send(..., expects_reply: true)` 仅作**线程化标记**——消息标"期待回应"、回执回显，**无等待机械**。回复作为普通消息按其 wake 经 channel/钩子自然到达。**已接受降级**：放弃"等不到主动告知超时 / 对端 DEAD"，同步请求-应答降为 best-effort。
- **心跳二态**：会话存活分 ONLINE / DEAD（见「唤醒与存活」），驱动锁回收。**天花板**：心跳证进程存活，非"循环在推进"（空闲≡卡死，进程层同态——二态下卡死亦判 ONLINE 或 DEAD 取决于 beat）。

## 手动命令与协作 skill（P1）
- `/intercom:intercom <自然语言>` —— 手动查看/发消息/更新状态/读历史（如 `/intercom:intercom send jade-owl 帮我看下 auth`）。
- `intercom-coordination` skill —— 多会话协作时自动加载，引导主动报状态、查重、协调、**唤醒轴（wake）语义**与区段锁；独立任务不触发。进阶场景按需经渐进披露读 `references/`：命名聊天室协作（`rooms.md`）、多会话并行开发剧本（`orchestration.md`，git 铁律引用 CLAUDE.md 不复制）、会话内派 subagent 的安全避让（`subagent-coexistence.md`，非同伴·不留垃圾）。

## 作用域与发现
- **作用域**：**默认 `repo`**——同一 git 仓库的所有 worktree/克隆/机器共享一个 intercom 空间（跨机协作主路径，锚定 git 公共根）。设 `SCOPE=worktree` 则按当前工作树顶层路径**隔离**（同一仓库不同 worktree 各自独立）。两个会话"互为同伴"当且仅当解析出的 namespace（Redis 键前缀）相同。
- **在线发现**：真值源 = `SessionStore` 的心跳新鲜度（`listFresh`，筛同作用域 + 有别名 + 新鲜者）；`~/.claude/sessions/<pid>.json` 进程注册表退为**本机 DEAD 快路径**（pid 验活）。该注册表为 Claude Code 内部、未文档化、随版本可能变化——**就地格式变更会被探测**（`list` 给"在线发现可能已失效、请更新插件"的降级提示）。无论如何，**消息收发只依赖 Redis 存储层，不受发现失效影响**。

## 存储模型
领域逻辑 over **存储抽象层**（**6 端口** Message / Room / Session / Alias / Lock / Watch + 2 内部基座 kvbase / streambase）。**Redis 单后端**（跨机、原生 pub/sub 实时推送）：键前缀 `intercom:{<repoKey>}:`（`{repoKey}` 哈希标签使同 namespace 键落同 slot，多键 Lua 原子的前提），排序/投递游标按服务端 INCR `seq`（抗跨机墙钟偏移）。**内部一律按会话 `sid` keyed**（别名仅作展示名 + 寻址句柄，可回收复用故非稳定身份；寻址边界做 alias→sid 解析）。配为 redis 但连不上时 MCP server 启动即 fail-fast、钩子快速退出。详见 [ARCHITECTURE §5 存储抽象层](docs/ARCHITECTURE.md)。

- **GC（SessionStart best-effort）**：房间消息（含项目室 `__project__`=广播）按**保留期下限**（`ROOM_RETENTION_FLOOR_S`，默认 7 天，给晚加入者 query 补课窗口）+ **硬上限**（`ROOM_HARD_CAP_S`，默认 30 天无条件清）回收，水位投票只取在线成员（绝不删未读）；已读私信 `cur` 按 7 天保留期清，未读 `new` 永不清；死会话进程死亡且逾 30 天 → 清其 sid-keyed 残留（self/状态/续跑链/信箱/房间成员与水位）。
- **惰性创建**：会话只在实际写入时建键；只启动不收发的会话仅登记 `self` 合一记录。

## 配置（可选）
**约定：项目默认信任 AI Agent，数值型*限制*默认 `0 = 不限/关闭`、均 opt-in；liveness 类（强制非 0）单独说明。** 统一经 userConfig 设置：安装时按提示填写，或在 `settings.json` 的 `pluginConfigs.<plugin>.options.<KEY>`。

| 键 | 类型 | 默认 | 作用 |
|---|---|---|---|
| `RUNTIME` | 字符串 | `bun` | JS 运行时偏好。**注意**：runtime 现由 `scripts/run-js.sh` 探测选定（`bun`→`node`），此 userConfig 仅当 CC 把它注入进程 env（`CLAUDE_PLUGIN_OPTION_RUNTIME`，显式设才注入）时被 run-js.sh 采纳；**可靠的强制途径是 `CC_PLUGIN_RUNTIME`（settings.json `env`，hooks 与 mcp 都继承）**。须在 PATH 中可用。依赖安装始终走 npm，与此无关。 |
| `CONTINUATION_CAP` | 数字 | `0`=不限 | 无用户介入时 Stop 连续自动续跑上限。N>0 则每 N 跳停下交还用户，防 ping-pong 烧 token；未读留待下次活动投递（不丢）。 |
| `SCOPE` | 字符串 | `repo` | `repo`（默认）让同一 git 仓库的所有 worktree/克隆/机器共享一个 intercom 空间（跨机协作主路径）；`worktree`（opt-in）按当前工作树顶层路径本地隔离。 |
| `BROADCAST_MIN_INTERVAL` | 数字秒 | `0`=不限 | 同一会话两次广播的最小间隔。N>0 时过频广播被拒（提示等待），防刷屏；**点对点不受此限**。 |
| `MESSAGE_MAX_CHARS` | 数字 | `0`=不限 | 单条消息正文字符上限。N>0 时超长被拒，防巨型消息注入每个收件人上下文。 |
| `STATUS_MAX_CHARS` | 数字 | `0`=不限 | 状态 text 字符上限（状态注入每个同伴的 `list`）。N>0 时超长被拒。 |
| `ROOM_RETENTION_FLOOR_S` | 数字秒 | `604800`（7 天）| 房间消息（含广播）绝对保留期下限——给晚加入者确定的 `query` 补课窗口。 |
| `ROOM_HARD_CAP_S` | 数字秒 | `2592000`（30 天）| 房间消息硬上限：超之无条件清（防长期空闲的活成员卡死永不 GC）。 |
| `LIVENESS_TTL` | 数字秒 | `45` | 存活单一窗口：beat 在此窗口内＝在线（ONLINE），否则离线（DEAD）。合并 server 每 15s 必 beat，默认 45＝3 个 beat 容差。**liveness 类，强制非 0**（userConfig，插件配置 UI 可调）。锁回收随此窗口（无独立锁租约旋钮）。 |
| `LOCK_WAIT_TIMEOUT` | 数字秒 | `0` | `lock(wait=true)` 同步阻塞 handler 自定超时。**默认 `0`=无自定超时**：阻塞至获取/交接或被 CC 取消（超时/中断经 abort signal → 退订，零孤儿），上限交给 CC 的 MCP 调用超时。设 `>0` 恢复自定上限（到点返 ❌「可重试」）。 |
| `LOCK_MAX_HOLD_TTL` | 数字秒 | `0` | 锁的绝对最长持有时长，**与持有者存活解耦的止血钝器**。**默认 `0`=不限（关闭）**。设 `N>0` 则持锁超 N 秒的任何锁被强制回收，**不论持有者是否在线**——防「server 活但 Claude 循环卡死/被遗弃」的持有者永久占锁。注意它分不清「卡死」与「在干活的慢持有者」（缺 busy/idle 信号），故须设宽松（远大于一次正常持锁时长）；per-lock `ttl_s` 仍可单独更短覆盖。 |
| `STORAGE_BACKEND` | 字符串 | `redis` | **仅作 redis 连接地址旋钮、非后端开关**（Redis 是唯一后端）：`redis`（默认，连本地 `redis://127.0.0.1:6379`）/ `redis://host:port` / `rediss://...`（连指定地址·TLS，地址内联进取值）。**配了却连不上 → MCP server 启动 fail-fast、钩子快速退出**；无文件回退。端到端配置/跨机/排查见 [docs/redis-backend-config.md](docs/redis-backend-config.md)。 |

> **配置面**：上表所有数值/字符串旋钮（`LIVENESS_TTL`/`LOCK_WAIT_TIMEOUT`/`LOCK_MAX_HOLD_TTL`/`ROOM_RETENTION_FLOOR_S`/`ROOM_HARD_CAP_S`/`STORAGE_BACKEND` 等）均为 **userConfig**——在 CC 插件配置 UI 可见可调，CC 自动注入到 MCP server 与钩子（MCP-server 读的另在 `.mcp.json` 显式转发）。**仍为 env-only 的只有内部/锚定项**：`INTERCOM_NAMESPACE`（Redis 跨机键前缀，默认取 git 根提交哈希）、`INTERCOM_PROJECT_DIR`/`CLAUDE_PROJECT_DIR`（路径锚定）、`INTERCOM_DIAG`（诊断）——靠进程环境继承。

## 重要约束
- `~/.claude/sessions/`（PID 注册表）与 `<锚>/.claude/intercom/`（会话本地标记，如 `.watch`）须位于 Linux 原生文件系统（WSL 勿放 `/mnt/c`）——依赖 `process.kill` 验活与 pidfile 语义。**域数据全在 Redis**（跨机），代价是依赖外部 Redis。
- **信任模型**：同一用户、同一项目、协作（非对抗）。`from`/别名由服务器从会话 sid 解析（非模型自报）；限频等是协作自律、非安全边界。
- 自主续跑默认无人为上限：两个被指令驱使的会话可能持续互回（ping-pong）。可设 `CONTINUATION_CAP` 限制，或随时按 Esc 中断。
