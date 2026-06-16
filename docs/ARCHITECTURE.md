# Neighbors 架构（当前实现）

> 本文是**当前实现**的单一权威说明。`docs/archive/` 下的设计/计划是逐特性的**时点快照**（含已被取代的命名与方案），仅供溯源；与本文冲突时以本文为准。

## 1. 目标

让**同一仓库内并发运行的多个 Claude Code 会话**互相发消息（广播 + 点对点），并在会话**进行中、以及空闲时（默认）自主投递**——无需用户转述。典型用途：多智能体并行改同一代码库时认领/避让编辑区段、交接、请求审查。

## 2. 总体结构

```
会话 A ──(MCP 工具 send)──▶  <锚>/.claude/neighbors/  ◀──(钩子读取并注入)── 会话 B
                              broadcast/ inbox/ status/ .self/ .cursors/ .watch/
                                          │
                              B 空闲时：B 的 idle-rewake 钩子(asyncRewake)阻塞监听未读
                              → 真有未读 exit 2 触发 asyncRewake 唤醒 B → 钩子投递（§8）
另：channel 服务器（研究预览）把邻居新消息实时 PUSH 进 B 的 <channel> 上下文（§6.1，从不 commit）
在线发现：~/.claude/sessions/<pid>.json（进程注册表，pid 验活）
```

- **写**：会话通过 MCP 工具 `send`/`status` 写入 neighbors 目录文件。
- **读/投递**：收件会话的**钩子**在 SessionStart/PostToolUse/Stop 时读未读消息并注入其上下文。
- **唤醒**：会话空闲时由 Stop+SessionStart 钩子以 asyncRewake 后台跑 idle-rewake；有未读即 exit 2 唤醒该 idle 会话再投递（§8，默认开）。
- **推送（研究预览）**：可选的 `channel` 服务器在 CC 启用 development-channels 时把邻居新消息实时推入 `<channel>`（§6.1），与钩子投递共存、自身从不 commit。
- **发现**：靠 Claude Code 的进程注册表判断"谁在线/可投递"。
- 收发**只依赖 neighbors 目录文件**，与注册表解耦：注册表失效只影响"在线发现"，不影响已知别名间的投递与广播。

## 3. 作用域与锚定（`scripts/lib/paths.mjs`）

两个会话"互为邻居" ⟺ 解析出的 neighbors 目录相同。

- **默认 `worktree`**：在 git 仓库内，从 git 根向当前目录找到的第一个 `.claude` 作锚点（同一工作树的子目录共享）；非 git 仓库用项目目录。同一仓库的不同 worktree **默认彼此隔离**。
- **`repo`（opt-in）**：锚定到 git 公共根（`git rev-parse --git-common-dir` 的父目录）→ 同一仓库的所有 worktree 共享一个 neighbors 空间。跨 worktree 互通要求**每个参与 worktree 都设 `SCOPE=repo`**（混合作用域只部分互通）。

锚点目录：`<锚>/.claude/neighbors/`。

## 4. 存储模型（`scripts/lib/store.mjs`、`paths.mjs`）

| 子目录 | 内容 | 说明 |
|---|---|---|
| `broadcast/<ulid>.json` | 广播消息（一文件一条） | 单调 ULID 命名 → 文件名即时间序 |
| `inbox/<别名>/{tmp,new,cur}/` | 点对点（maildir） | `new`=未读、`cur`=已读；投递即 `new→cur` 移动 |
| `status/<别名>.json` | 每会话任务简述 | 原子覆盖，只存最新（含 `ts`） |
| `.self/<sid>.json` | sid→别名 映射（+ 心跳 `beat_ts`/`state`） | SessionStart 登记；可达性 + 存活来源 |
| `.cursors/<sid>.json` | 该会话广播已读水位 | 广播按游标推进；`.cont.json` 为续跑链计数 |
| `.cursors/<sid>.chan.json` | `channel` 推送游标（§6.1） | 独立于投递游标；记 channel 已推 `_order` 令牌，`channel` 自管、从不 commit |
| `.watch/<sid>.pid` | idle-watcher 单例 pid | 防重复武装；同目录 `.nudge` 为 re-arm 提醒的节流打点（§8） |
| `locks/<lockId>.json` | 资源区段锁（A2，§11） | `wx` 原子建；持有别名 + 租约；`.cap` 子目录存捕获-rename 中转 |
| `.waits/<sid>/<id>.json` | `hook` 模式 transient lock/reply 等待（§8.4） | handler 武装写入；`idle-rewake` 复合谓词据此唤醒；`.resolved/` 子目录存 lock-free/reply 超时的唤醒呈现标记 |

- **原子写**：先写 `tmp/` 再 `rename` 进目标目录（同卷原子）。
- **消息体**：`{ id(ULID), ts(ISO), from, to, body, reply_to }`。`body` 默认不限长度，可设 `MESSAGE_MAX_CHARS` 上限（§10，默认 0=不限，信任）。
- **惰性创建**：只在实际写入时建目录/文件；只启动不收发、不设状态的会话仅登记 `.self`（有历史广播再加一个游标），不留占位。

## 5. 身份与在线发现（`identity.mjs`、`sessions.mjs`、`aliases.mjs`）

- **别名**：SessionStart 为每会话生成可读别名（如 `amber-fox`），写 `.self/<sid>.json`。MCP 拿不到 session_id，故 `send`/`status` 的 `from` 由会话**自带身份**回填（注入文案告知别名）。
- **进程注册表**：`~/.claude/sessions/<pid>.json`（Claude Code 内部、未文档化）。`activeSessions()` 读之，要求记录含 `sessionId` + 数字 `pid`，且 `process.kill(pid,0)` 验活（`EPERM` 视为存活）。
- **`onlineAliases()`**：活跃会话中筛"同作用域 + 有 `.self` 别名"者。
- **韧性降级**：若注册表里有 `.json` 文件却**无一具备期望结构**（疑似平台升级就地改了格式），`registryLooksStale()` 为真，`list` 给出"在线发现可能已失效，请更新插件"的显式提示（就地变更可测；整目录被移走/改名不可测，按"无人"处理）。收发不受影响。

## 6. MCP 工具（server 名 `chat`；`mcp/neighbors-server.mjs`）

解析后的工具 id 形如 `mcp__plugin_neighbors_chat__<工具>`（`mcp__plugin_<插件名>_<.mcp.json server 键>__<registerTool 名>`）。

| 工具 | 作用 | 要点 |
|---|---|---|
| `send` | 发消息 | `to`=`"broadcast"` 或别名；`from` 必填；`reply_to` 可填对方消息 `#编号` 表线程；`expects_reply` 标记期待回应（§11）；body 默认不限（可设 `MESSAGE_MAX_CHARS`）；广播受 `BROADCAST_MIN_INTERVAL` 限频 |
| `list` | 列在线邻居 | 每条附状态**精简绝对时间**（`06-15 14:32:07`，含秒；跨年边界月才带年份）+ 顶部"当前时间"锚点；注册表疑似失效时给降级提示 |
| `status` | 更新自身任务简述 | 原子覆盖；建议任务转向/完成时诚实更新 |
| `read` | 手动看广播+自己信箱历史 | 每条标 `#编号`、精简绝对时间、`↩#回复号` + 顶部"当前时间"锚点；**不移动、不推进游标** |
| `lock` / `lock_list` | 资源区段锁（§11） | `lock(op="acquire"\|"release")` 认领/释放路径前缀 advisory 协作锁（acquire/release 合并为一授权单元），以 ✅/❌ 明示是否持有；只读 `lock_list` 列出活动锁 |

- **线程化**：`read`/投递的每条消息前缀 `#xxxxxx`（ULID 末 6 位，`shortRef`）；有 `reply_to` 则显示 `↩#xxxxxx`。短号在同一视图内可对照（不解析父消息内容）。
- **时间信息**：消息（`ts`+ULID）与状态（`ts`）内部均带时间；对外 `list`/`read`/投递统一用 `timefmt.mjs` 渲染**精简绝对时间**（`[YYYY-]MM-DD HH:MM:SS`，含秒；仅 1/12 月跨年边界带年份，不用"几分钟前"相对形式），并各带一个 fresh 的"当前时间"锚点（取渲染时 `Date.now()`，不陈旧）；SessionStart 注入会话启动时间。watcher 触发行用 ISO（日志戳）。

## 6.1 channel 推送服务器（研究预览；server 名 `channel`；`mcp/channel-server.mjs`）

一个**独立 MCP 服务器**，与 `chat`（§6）并存、非替代。声明 Claude Code 的 `claude/channel` 能力（`capabilities.experimental['claude/channel']`），把同项目邻居发来的新消息**实时 PUSH** 进本会话上下文，并提供两向 `reply` 工具。**依赖 `chat`**（`reply` 复用其 `handlers.send`），只在 `chat` 之上加"推送 + 回复"；完整工具面仍在 `chat`。

| 工具 | 作用 | 要点 |
|---|---|---|
| `reply` | 回复邻居 | `to`=别名或 `"broadcast"`；`body`；可选 `reply_to`；`from` 由服务器从 `CLAUDE_CODE_SESSION_ID` 解析后**注入**（不信任模型自填），底层调 `chat` 的 `send` |

- **推送泵（`pump`）**：`fs.watch` 盯 `inbox/new`+`broadcast`（~50ms 去抖）+ 30s 定时兜底。扫广播 + 信箱 `new∪cur`（扫 `cur` 必须：钩子可能已 `new→cur`，靠 `_order` 游标防重推），对 `_order` 大于游标且 `from!==自己` 的消息逐条经 `notifications/claude/channel` 推为 `<channel source="channel">` 事件（`meta.from`/`meta.id` 成 tag 属性）。
- **广播防惊群（`m.wake`）**：channel 推送=唤醒 idle 不可分（接收侧无 hook 拦截、推送即触发回合）。故 pump **仅推 `wake:true` 广播**（`broadcastShouldWake`，与 `hasUnread` §8 共用谓词，单点化防漂移）；`wake:false` 广播**不推不醒**，由钩子在会话**活动时**经 `collectUnread` 投递（不丢、只是不打断 idle）。私信不受此门、始终推送/唤醒。**命门**：广播游标水位（`maxB`）推进**与 wake 无关**——必须无条件越过 `wake:false` 广播，否则游标卡死、后续 `wake:true` 区间错乱。配套 `channelPushed`（`chancursor.mjs`）对 `wake:false` 广播恒返 false（它不经 channel、钩子全权投递），化解单值游标无法表达"稀疏跳过"的丢消息冲突。
- **独立游标，从不 commit（不变量）**：用 `.cursors/<sid>.chan.json`（`chancursor.mjs`，缺省 `{broadcast:null,inbox:null}`）独立追踪已推 `_order` 令牌（FS 下 `_order===id`，Redis 下 `=seq` 抗跨机时钟偏移，与 `deliver`/`pump` 一致）；启动时初始化到当前 max 避免重放积压。**绝不**调 `collectUnread`/`commit`/`moveMessage`——消息的正式投递与 commit 仍由生命周期钩子（§7）**独占**。
- **去重共存语义（`DELIVERY_MODE`）**：与钩子投递并行本会"同一条既被推送、又被钩子注入"重复显示。**默认 `DELIVERY_MODE=channel`（启用 `neighbors-channel` 插件即断言「用 channel 投递」）**→ `on-stop`/`on-post-tool-use` 两处去重门控（`channelMode==='channel'`）抑制 channel 已推消息的钩子重注入（按 `channelPushed` 区间判定），但仍 `commit` 推进读状态、不丢。`auto` 退回不去重（保守）；`hooks` 忽略 channel。自动检测推送落地不可行（fire-and-forget、接收侧无 hook），故以「插件启用」作 Tier1 断言；未正确启动 channel 者设 `hooks` 或停用插件。
- **别名启动竞态**：`.self/<sid>.json` 由 SessionStart 钩子写，MCP 启动时可能未就绪——`resolveAlias` 轮询至非空或预算耗尽（默认 ~10s）；`reply` 也复用懒解析。先 `connect`（`reply` 立即可用），别名就绪后才武装监听。
- **门控（研究预览）**：仅 Anthropic 鉴权（不支持 Bedrock/Vertex）；自定义插件默认不在 channels 白名单，故**只有 CC 以 `--dangerously-load-development-channels plugin:neighbors@neighbors-marketplace`（或 `server:channel`）启动时推送才生效**。不带该标志时服务器仍连、`reply` 仍可用，但推送被**静默丢弃**（这是预期，best-effort）。



## 7. 钩子与投递（`scripts/on-*.mjs`、`deliver.mjs`、`hooks/hooks.json`）

- **SessionStart**：登记 `.self`（resume 刷新 mtime）、按需建广播游标、惰性 GC、注入身份文案（含别名、工具引导、**诚实维护状态**、自律提醒）；旧版 `agent` 模式下追加首次武装指令（§8，`hook` 模式无需）。
- **PostToolUse**：`collectUnread` → 有未读则注入并 `commit`（推进广播游标 + 私信 `new→cur`）；旧版 `agent` 模式下 watcher 未存活时顺带节流提醒 re-arm（§8，`hook` 模式无此提醒）。
- **Stop**：无未读 → 放行并重置续跑链；有未读 → 投递并 `block` 续跑（注入消息 + 自律提醒）；受 `CONTINUATION_CAP` 约束（达上限则停下交还用户，未读留待下次活动投递，不丢）。
- **投递语义**：事件驱动；广播按 per-会话游标、私信按 maildir 移动；`rename` 幂等（重复投递最坏重复注入一次，绝不丢）。**内容投递只发生在会话活动时**——空闲会话由 §8 的 idle 唤醒拉回活动后再由本节投递。

## 8. idle 唤醒（空闲投递；`scripts/idle-rewake.mjs`、`scripts/watcher-run.mjs`、`scripts/lib/watch.mjs`）

§7 的钩子只在会话**活动时**触发，故纯等用户的 idle 会话本身收不到投递。idle 唤醒补上这一环：把"有新消息"变成对该 idle 会话的一次唤醒。两种武装方式由 `IDLE_WAKE_MODE` 选择（§10）。

### 8.1 `hook` 模式（默认；钩子武装 asyncRewake）

- **武装**：Stop 与 SessionStart 钩子声明 `asyncRewake:true`（`hooks/hooks.json`），由 Claude Code 在后台运行 `idle-rewake.mjs`——SessionStart 关掉冷启动缺口（开了会话却从没 prompt），Stop 每轮自动重武装。无需 agent 介入。
- **exit-2 契约（唤醒）**：`idle-rewake.mjs` 经 `runWatcher` 阻塞监听（`fs.watch` 盯 `inbox/new`+`broadcast`，`hook` 模式下还加 `locks/`）；结束时**有未读（`hasUnread`）或任一 transient `.waits` 满足/过期（复合谓词，§8.4）→ `exit 2`** 触发 asyncRewake 唤醒该 idle 会话；**超时/孤儿/无别名/重复/无命中 → `exit 0`**（不唤醒）。
- **peek-only / 唯一投递方（不变量）**：`idle-rewake.mjs` 只"叫醒"、**绝不 commit**；唤醒后的下一个动作触发 PostToolUse → §7 的 `deliver` 注入并 commit 真正的消息内容。**投递+commit 仍由生命周期钩子（SessionStart/PostToolUse/Stop）唯一拥有。**
- **单例**：`claimWatchPid(sid)`（`.watch/<sid>.pid`，`wx` 原子认领）防同会话重复武装/重唤醒；退出/收信号时清理。
- **诚实告知（尚未实地联测）**：asyncRewake 能否真正唤醒一个**确已 idle** 的会话是**按设计验证、但尚未 live 联测**的；不奏效时以 `IDLE_WAKE_MODE=agent` 回退。要求带 asyncRewake 的 Claude Code 版本（约 2.1.80+ 时代）。

### 8.2 `agent` 模式（旧版回退；agent 自武装 watcher）

- 让会话以 `Bash(run_in_background)` 启动 `watcher-run.mjs <sid> <alias>`；watcher 同样 `fs.watch` 监听未读，`hasUnread` 为真即退出 → 退出触发 Claude Code 的 `task-notification` → re-invoke 该 idle 会话 → §7 投递。
- **re-arm 提示契约**：旧版唤醒底座 `task-notification` 只跟踪"会话经 `Bash(run_in_background)` 启动的任务"，hook 无法代劳——故 re-arm 是提示契约，三锚点引导：SessionStart 首次武装、watcher 退出时 stdout 自带重启指令、PostToolUse 在 watcher 未存活时节流提醒（默认 5 分钟一次，`.watch/<sid>.nudge` 打点）。这套"agent 忘记 re-arm / 重启被杀"的脆弱性正是 `hook` 模式取代它的动机。

### 8.3 共性

- **降级**：唤醒漏一次 = 优雅退回 §7 的"下次活动才收到"（消息不丢）。是 best-effort 的一声"叮"，非保证送达。
- **`IDLE_WATCH_TIMEOUT`**：可设保活脉冲（默认 0=纯事件驱动，空闲零开销）。
- **开关**：`IDLE_WATCH` 默认**开**，设 `0`/`false`/`off` 完全关（两模式均不生效，§10）。
- **唤醒只能由会话自身回合产生**：经调查（`exp/notify-mechanism/`、`exp/ide-ws/`），本地不存在"外部注入 prompt 并触发回合"的通道：IDE WebSocket 方向不可外部注入且唯一注入点 `at_mentioned` 只填输入框不触发回合；SDK 控制协议仅对自己 stdio 持有的子进程有效。本地可产生的唤醒 kind 只有后台任务退出（`task-notification`，旧版）与 asyncRewake（`hook` 模式）。

### 8.4 `hook` 模式的 transient lock/reply 等待（`.waits` + 复合谓词）

`lock(wait=true)` / `send(expects_reply)` 的"等待被唤醒"在 `hook` 模式（默认）下不再依赖 agent 武装 `watcher-run`（§8.2 那套是 `agent` 回退）——此前的缺陷是 hook 模式根本不自动武装这两条等待、返回的 `watcher-run` 指令是悬空引用。现统一到 `.waits` 记录 + idle-rewake 复合谓词（`scripts/lib/waits.mjs`）：

- **handler 武装**：MCP server（`lockAcquireText` / `sendMessage`，进程有 `CLAUDE_CODE_SESSION_ID`）在 `hook` 模式写一条 `.waits/<sid>/<id>.json`（lock：`{kind:'lock-free',resource,deadline}`；reply：`{kind:'reply',reqId,responder,sinceId,deadline}`，`deadline=now+LOCK_WAIT_TIMEOUT|REQUEST_DEFAULT_TIMEOUT`，handler 算入、hook 不重算），返回「结束本回合即可，自动唤醒」文案——**无 Bash 悬空引用**。sid 不可得 / 超 `MAX_TRANSIENT_WATCHERS` → 回退 `agent` 文案（`canArmHookWait`，不写错址 wait）。
- **复合谓词**：`idle-rewake.mjs` 经 `runWatcher` 的 `waitDeps` 把谓词从纯 `hasUnread` 扩为 `hasUnread || waitsWouldWake`——lock 满足=`lockFree(res)`、reply 满足=`hasReply || hasFromAfter`、**任一 wait 过期也唤醒**。退出前 `settleWaits` 收尾：满足/过期的 wait 写 `.resolved` 标记 → 删 wait（**先写标记再删**，崩溃则安全重触发不丢）。`waitDeps=null`（agent 路径）时谓词字节退化为原 ambient `hasUnread`，无回归。
- **唤醒呈现**：reply 到达=真未读消息由 §7 正常注入；lock-free 满足/过期、reply 超时无消息可推 → `.resolved/<id>.json` 标记，下个 PostToolUse 排空（读后删、仅一次）按 `resource` 有无注入「区段可再试 / 等待超时」或「应答超时，自行决定」。
- **channel 让位 × lock-wait 优先级**：`channel` 投递活跃时 idle-rewake 通常让位（§6.1），但**有未过期 lock-wait 时即使 channel 活也保持武装**——channel 永不投递 lock-free（无消息可推）。
- **reply 超时也唤醒**：对称 lock-free、对齐 `agent` 模式 `watcher-run` 超时唤醒，消灭 `expects_reply` 发起方 hang-forever。
- 设计、验收项与对抗复审结论见 [docs/lock-reply-hook-unification.md](lock-reply-hook-unification.md)。

## 9. 垃圾回收（`scripts/lib/gc.mjs`，SessionStart 时 best-effort）

- **广播水位线**：所有活跃会话都已读的旧广播被清（绝不删未读）。
- **私信 `cur/`**：已读私信按 7 天保留期清理；未读（`new/`）永不清。
- **死会话**：进程已死且逾 30 天无任何启动 → 清其残留 `.self`/游标/状态/信箱/`.watch`；活会话、当前会话、近期会话、被复用别名均受保护。

## 10. 配置（`scripts/lib/config.mjs`；`plugin.json` userConfig + `.mcp.json` 转发）

**约定：项目默认信任 AI Agent，所有数值型*限制*默认 `0 = 不限/关闭`，均为 opt-in；能力开关（`IDLE_WATCH`）单独说明。** 数值项统一经 `config.mjs` 的 `intOption(key, def)` 防御式解析（空/非法/负 → 默认）。

| 键 | 类型 | 默认 | 作用 |
|---|---|---|---|
| `CONTINUATION_CAP` | number | `0`=不限 | Stop 无人介入时连续自动续跑上限；N>0 则每 N 跳停下交还用户，防 ping-pong |
| `SCOPE` | string | `worktree` | `repo` 让同仓库所有 worktree 共享一个 neighbors 空间 |
| `BROADCAST_MIN_INTERVAL` | number 秒 | `0`=不限 | 同一会话两次广播的最小间隔；过频被拒（提示等待），点对点不受限 |
| `MESSAGE_MAX_CHARS` | number | `0`=不限 | 单条消息 body 字符上限；N>0 时超长被拒（防注入膨胀） |
| `STATUS_MAX_CHARS` | number | `0`=不限 | 状态 text 字符上限（注入每个邻居 list）；N>0 时超长被拒 |
| `IDLE_WATCH` | bool | **开** | idle 唤醒开关（§8）；`0`/`false`/`off` 关。**能力开关、默认开，与"限制类默认 0=关"约定不同** |
| `IDLE_WAKE_MODE` | string | `hook` | idle 唤醒方式（§8）：`hook`（默认，钩子武装 asyncRewake）/ `agent`（旧版回退，agent 自武装 watcher）；仅钩子用，靠继承 |
| `IDLE_WATCH_TIMEOUT` | number 秒 | `0`=不超时 | watcher 自退出超时；0=纯事件驱动，N>0 作保活脉冲（规避后台任务潜在时长上限） |
| `HEARTBEAT_TTL` | number 秒 | `30` | 心跳新鲜窗口（§11）；beat 在此内=ENGAGED。**liveness 类，强制非 0** |
| `LOCK_HOLD_TTL` | number 秒 | `1800` | 锁租约窗口：持有者超此无活动 → 遗弃可回收 |
| `LOCK_WAIT_TIMEOUT` | number 秒 | `120` | 等锁兜底唤醒超时（**liveness，强制非 0**，独立于租约） |
| `REQUEST_DEFAULT_TIMEOUT` | number 秒 | `300` | 等应答兜底唤醒超时（**liveness，强制非 0**） |
| `MAX_TRANSIENT_WATCHERS` | number | `4` | 每会话并存的临时 watcher（等锁/等应答）上限 |

- 机制：userConfig 经 `CLAUDE_PLUGIN_OPTION_<KEY>` 环境变量到达钩子（继承）与 MCP（`.mcp.json` 的 `${user_config.KEY}` 显式转发——`SCOPE`/`BROADCAST_MIN_INTERVAL`/`MESSAGE_MAX_CHARS`/`STATUS_MAX_CHARS` 在 MCP 内生效故转发；`CONTINUATION_CAP`/`IDLE_WATCH`/`IDLE_WATCH_TIMEOUT` 仅钩子用，靠继承）。解析**防御式**：空/非法/越界 → 安全默认。

## 11. 资源区段锁、心跳与同步协作（`scripts/lib/{locks,heartbeat,lockoverlap}.mjs`、`watcher-run.mjs`）

并发会话改同一代码库时的协作原语，均建在「心跳 + 一般化条件 watcher」上。设计与 audit/POC 见 [docs/archive/specs/2026-06-15-…](archive/specs/2026-06-15-neighbors-coordination-sync-lock-design.md)。

- **心跳与三态存活（寄生 `.self`）**：`.self` 扩 `beat_ts`/`state(active|waiting)`，活动期 hook 打拍、等待期 transient watcher tick 打拍（纯空闲不打拍）。`aliveState(alias)` 据 beat 新鲜度 × pid 验活给 **ENGAGED**（近期活动）/ **AMBIGUOUS**（pid 活但 beat 陈旧：空闲/卡死，保守视活）/ **DEAD**（无存活会话）。**天花板**：心跳证进程存活、非"循环在推进"（空闲≡卡死，进程层同态），空闲覆盖靠 pid 兜底。
- **一般化条件 watcher（`runCondition`）**：注入谓词 + watchDirs + 周期 tick（驱动早退/打拍）。ambient 未读（§8）无 tick、保持空闲零开销；transient 等锁/等应答带 tick、一次性、不 re-arm（"继续等"=重调工具）。`hook` 模式（默认）这些 transient 等待经 `.waits` 记录融入 idle-rewake 复合谓词（§8.4）；`agent` 回退经 `watcher-run.mjs` 三模式：默认 ambient、`--lock-free <res>`、`--reply-to <id> [--responder <a>]`。
- **资源区段锁（advisory，A2）**：`locks/<lockId>.json`，`lockId=sha256(canonicalizeResource).slice(16)`（哈希文件名免穿越）。获取 = 扫重叠（就地回收 DEAD/遗弃者）→ `wx` 原子建 → 重叠 verify-min 去重；偷陈旧锁 = **捕获-rename（源独占，POC 实测 `exp/lock-poc/`；曾据此推翻会双持有的 `rename+读回校验`）**。重叠按分段前缀（`src/au` 不撞 `src/auth`，`lockoverlap.mjs`）。租约由持有者心跳自动续约（DEAD 或超 `LOCK_HOLD_TTL` 遗弃 → acquire 主路径回收 + SessionStart `gcLocks`）。`lock_release` 仅持有者（`from==holder_alias`）可。**不做死锁检测**（`LOCK_WAIT_TIMEOUT` 兜底 + 改协调提示）。
- **同步请求/应答**：`send(expects_reply:true)` 标记消息；`hook` 模式（默认）自动写 `.waits` reply 记录、由 idle-rewake 复合谓词唤醒（§8.4），`agent` 回退返回 `--reply-to` 武装指令。reply 匹配扫 `inbox/{new,cur}`（防投递 `commit()` 移走漏判），应答到达 / 超时 / 对端 DEAD 唤醒（`hook` 超时也唤醒，提示自行决定）。
  - **reply 匹配按 `shortRef` 粒度（契约）**：agent 全程只见 `#xxxxxx`（ULID 末 6 位，§6）并据此线程化 `reply_to`，而 watcher 武装传入的 `reqId` 是完整 ULID——`hasReply` 与 watcher reply-预览过滤两处均按 `shortRef(a)===shortRef(b)` 归一比较（否则 6 位≠26 位永不命中）。`broadcast+expects_reply` 无 `--responder` 兜底时**全靠 `hasReply`**：归一后线程化回复即命中，死角消除。**残留（by design）**：回复方完全不线程化 `reply_to` 的 broadcast 回复仍无法匹配（无内容兜底）。
- **LLM 契约（防误闯临界区）**：`lock(op="acquire")` 以 ✅/❌ 明示是否持有；**`lock-maybe-free` 唤醒只表示"可再试"、你尚未持有**，必须再 `lock(op="acquire")` 确认 ✅ 才可进入——此强约定写进工具返回文案本身。
- **FS 契约**：锁/心跳依赖本地 POSIX 原子 `O_EXCL`+`rename`；NFS/overlay/WSL DrvFs 不保证（同 §13）。

## 12. 打包与版本

- MCP 服务器打包为自包含单文件 `mcp/neighbors-server.bundle.mjs` 与 `mcp/channel-server.bundle.mjs`（esbuild 按 `build-bundle.mjs` 的 `ENTRIES` 逐入口内联 SDK/zod/lib）→ 运行时**零依赖**，无需 `npm install`。`.mcp.json` 注册 `chat`（`neighbors-server`）与 `channel`（`channel-server`，§6.1）两个服务器。改 `mcp/*.mjs` 或 `scripts/lib/*` 后须 `npm run build` 重建并提交；`tests/bundle-freshness.test.mjs` + CI 守护一致性。钩子脚本（含 `idle-rewake.mjs`、`watcher-run.mjs`、`lib/watch.mjs`）零依赖、裸跑不打包。
- **版本**：`plugin.json`/`marketplace.json` 不写 `version` → Claude Code 以 **commit SHA** 当版本，每次提交即新版本（详见根 README「版本与更新」）。

## 13. 约束与非目标

- `.claude/neighbors/` 与 `~/.claude/sessions/` 须在 Linux 原生文件系统（WSL 勿放 `/mnt/c`）——依赖 `rename` 原子性与 `process.kill` 验活。
- **信任模型**：同一用户、同一项目、协作（非对抗）。`from`/别名自报、可伪造；限频等是协作自律，非安全边界。
- **在线发现脆弱**：依赖未文档化的 `~/.claude/sessions` 格式；平台升级可能失效（§5 给显式降级），但收发不受影响。
- **idle 唤醒为 best-effort**：默认 `hook` 模式靠 Stop+SessionStart 钩子 asyncRewake 自动武装（exit 2 唤醒），其底座 asyncRewake 是 Claude Code 未文档化内部机制（随版本可能变，**且唤醒真正 idle 会话尚未 live 联测**）；旧版 `agent` 模式靠会话自武装 + re-arm（`IDLE_WAKE_MODE=agent` 回退）。任一模式漏唤醒或机制变更则退回"下次活动才收到"，消息不丢，非保证送达。
- **`channel` 推送为研究预览**：仅 Anthropic 鉴权（不支持 Bedrock/Vertex），且**只有 CC 以 `--dangerously-load-development-channels` 启动**时推送才生效；不带标志时 `reply` 仍可用、推送静默丢弃。**默认 `DELIVERY_MODE=channel`（启用本插件即断言）→ 内容去重**，channel 已推消息不再经钩子重注入（缺标志未真送达者应设 `hooks` 或停用插件）；`channel` 自身从不 commit（投递仍由钩子独占）。机制随版本可能变。
- **subagent 非邻居**：经 Agent/Task 派生的子代理不触发会话级钩子、无 `.self`/别名、不注册 pid，故不能作为可寻址的独立通信方（至多借宿主身份单向代发）。决策为不加支持，边界与可行方案详见 [SUBAGENT.md](SUBAGENT.md)。
