# Changelog

本项目以 **commit SHA** 版本化（`plugin.json`/`marketplace.json` 不写 `version`），无 tag 发布——每次提交即一个新版本（见 [README「版本与更新」](README.md#版本与更新)）。下表按**能力**归类记录演进，便于了解"现在有什么、变过什么"；逐特性的时点设计见 [`docs/archive/`](docs/archive/)。日期均为 2026-06。

格式参考 [Keep a Changelog](https://keepachangelog.com/)；分类：Added 新增 / Changed 变更 / Fixed 修复 / Security 安全。

---

## 核心能力（初始落地，06-12）

- **跨会话消息**：同一仓库内并发的 Claude Code 会话间**广播**与**点对点**通信。
- **file-per-message 存储**：广播 `broadcast/<ulid>.json`；私信 maildir `inbox/<别名>/{new,cur}`（移动表达已读）。
- **事件驱动自主投递**：SessionStart / PostToolUse / Stop 三钩子读未读并注入收件会话上下文，无需用户转述；Stop 在有未读时 `block` 续跑。
- **身份与发现**：SessionStart 生成可读别名（`.self`）；靠 `~/.claude/sessions` 进程注册表 + pid 验活判断在线。
- **作用域**：git 仓库锚定（从 git 根向 cwd 的第一个 `.claude`）。
- **零配置安装**：MCP 服务器 esbuild 打包为自包含 bundle，运行时零依赖。
- MCP 工具、ULID、原子写、广播游标等基础设施。

## 增强与演进（06-13）

### Added
- **协作 skill + `/neighbors` 手动命令**：多会话协作时自动加载，引导报状态/查重/协调。
- **目录 GC**（SessionStart 惰性触发）：广播水位线清理（全员已读才删，绝不删未读）、已读私信 `cur/` 7 天保留、**死会话**残留元数据 30 天清理（活/当前/近期会话与复用别名受保护）。
- **可配置项**（`userConfig` + 统一 `intOption` 防御式解析 + `.mcp.json` 转发；**约定 0=不限/关闭，opt-in，项目默认信任 AI Agent**）：
  - `CONTINUATION_CAP`（默认 0=不限）——Stop 自动续跑上限，防 ping-pong 烧 token，命中上限不丢未读。
  - `SCOPE`（默认 `worktree`）——`repo` 让同仓库所有 worktree 共享一个 neighbors 空间。
  - `BROADCAST_MIN_INTERVAL`（默认 0=不限）——广播最小间隔，过频被拒，点对点不受限。
  - `MESSAGE_MAX_CHARS`（默认 0=不限）——单条 body 字符上限，N>0 时超长被拒。
  - `STATUS_MAX_CHARS`（默认 0=不限）——状态字符上限（注入每个邻居 list），N>0 时超长被拒。
- **状态新鲜度**：`list` 每条状态附相对时间（`刚刚`/`N 分钟前`…）；**诚实状态**引导（任务转向/完成/收尾时更新）。
- **消息年龄与线程化**：`read`/投递每条标 `#编号`（ULID 末 6 位）与年龄；`reply_to` 显示 `↩#编号`（激活原休眠字段）。
- **全面时间信息**：消息与状态在 `list`/`read`/自动投递均标注**相对·绝对双时间**（如 `5 分钟前·06-15 14:32`），且各处附一个 fresh 的**"当前时间"锚点**；SessionStart 注入会话启动时间。让会话既能判断新旧、又能把相对时间绝对化（投递积压/续跑场景尤其有用）。纯时间渲染收敛到零依赖 `scripts/lib/timefmt.mjs`（`formatAge`/`clockOf`/`nowStamp`/`timeLabel`）。
- **注册表韧性降级**：注册表疑似因平台升级失效时，`list` 给显式提示（收发不受影响）。

### Changed
- **MCP 工具更名（破坏性）**：去 leaf 前缀 + server `neighbors`→`chat`。工具 id 由 `mcp__plugin_neighbors_neighbors__neighbors_send` 变为 **`mcp__plugin_neighbors_chat__send`**（及 `list`/`status`/`read`）。升级安装方需重装。
- **SHA 自动版本化**：移除固定 `version` 字段，改由 commit SHA 当版本——提交即新版本，无需手动 bump（根因：旧的固定 `0.1.0` 导致已安装副本静默卡旧）。
- **惰性创建**：会话只在实际写入时建文件/目录，不再留占位 inbox/status/游标。
- **存储模型**（设计期）：由按行追加 jsonl 改为 file-per-message（原子性 + 已读标记）。
- **依赖最新化与库采用**：`zod` 3.25→**4.4.3**（SDK 声明支持 `^4.0`）、`@modelcontextprotocol/sdk`→1.29.0、`esbuild`→0.28.1。
  - **ULID 改用官方 `ulid`**（`monotonicFactory`）替代手写实现——除规范合规外，**修正了时钟回拨下会产生更小 id 的隐患**（广播游标依赖 id 字典序）。仅 MCP 引用，库只进 MCP bundle。
  - **MCP 输入边界用 zod `.regex()` 收口别名**（`from`/`to`/`as`），与 handler 的 `assertAlias` 路径穿越防御互为纵深。
  - 评估后**不引入 write-file-atomic**：它是 CJS，打进 ESM bundle 会运行时崩（`Dynamic require`/`ERR_AMBIGUOUS_MODULE_SYNTAX`），而其 fsync 持久化对易逝协调消息收益边际；保留手写 `tmp`+`rename`（纯 `node:fs`，已原子）。`scripts/lib/*` 维持零依赖，钩子继续裸跑不打包。
  - 新增**执行级 bundle 冒烟测试**：从打包产物取 `buildServer` 经 MCP 协议实跑 `send`（字节比对测不出的运行时崩，此测能拦）。

### Fixed
- **ULID 同进程单调**：修复同毫秒消息乱序投递（含一处 flaky 测试根因）。
- **store 写原语自建目录**：惰性创建基础；`moveMessage` 建 `cur` 防私信无限重投。

### Security
- **路径穿越校验**：`from`/`to`/`as` 别名与 session_id 严格白名单（`assertAlias`/`assertSid`），防写出 neighbors 目录外。
- **消息体/状态上限（opt-in）**：`MESSAGE_MAX_CHARS`/`STATUS_MAX_CHARS` 可设上限防注入膨胀；**默认 0=不限**（项目默认信任 AI Agent，见上「可配置项」）。

### 工程
- CI（GitHub Actions）：Node 22/24 矩阵 + 测试 + bundle 一致性 + `npm audit`。
- 自包含 bundle + 一致性守卫测试（`tests/bundle-freshness.test.mjs`）。
- 测试覆盖充分（`node:test`，含执行级 bundle 冒烟与各 lib 的边界用例）。

## idle 唤醒 / 跨会话守望（06-15）

### Added
- **idle 唤醒（默认开）**：会话空闲（等待用户输入）时也能被邻居消息唤醒，补上"待命的邻居收不到叮"这一缺口。新增事件驱动 watcher（`scripts/watcher-run.mjs` + `scripts/lib/watch.mjs`）：以后台任务阻塞监听本会话未读（`fs.watch` 盯 `inbox/new`+`broadcast`），有未读即退出 → 触发 Claude Code 的 `task-notification` 唤醒 idle 会话 → 现有钩子投递内容。**唤醒走"后台任务完成"，内容走原投递路径**，职责分离、改动面小。
  - 机制源自对 Claude Code 内部统一注入模型的逆向（`queuedCommands` 队列 + `tN$` 渲染层 + `origin.kind`）：`task-notification` 是本地唯一可达的唤醒 kind；`peer`/`coordinator` 由服务端 CCR 注入、客户端不可伪造。研究存档见 `exp/notify-mechanism/`（方法矩阵、机制剖析 `SUMMARY.md` 与提取脚本入仓；逆向原始片段仅本地不入仓）。
  - **武装/re-arm**：SessionStart 注入首次武装指令；PostToolUse 在 watcher 未存活时节流提醒（默认 5 分钟一次）；每次唤醒后由 watcher 输出引导重启。pidfile 单例（`.watch/<sid>.pid`）防重复武装。
  - **降级**：re-arm 依赖会话主动重启 watcher，漏掉 = 优雅退回原状（消息不丢）；best-effort 的一声"叮"，非保证送达。
- **可配置项**（沿用 `userConfig` + `intOption`）：
  - `IDLE_WATCH`（**默认开**，能力开关，设 `0`/`false`/`off` 关）。
  - `IDLE_WATCH_TIMEOUT`（默认 `0`=不超时纯事件驱动；N>0 作保活脉冲，规避后台任务潜在时长上限）。

## 资源区段锁 · 心跳 · 同步请求（06-15）

> 详尽设计、5 路 audit + 3 路复审、A2 承重原语 POC 见 [`docs/archive/specs/2026-06-15-neighbors-coordination-sync-lock-design.md`](docs/archive/specs/2026-06-15-neighbors-coordination-sync-lock-design.md)。

### Added
- **资源区段锁（advisory，A2）**：`lock_acquire`/`lock_release`/`lock_list` 工具，认领路径前缀避让并发编辑（含子区段重叠冲突）。获取用 `wx` 原子建 + 重叠 verify-min 去重；偷陈旧锁用**捕获-rename（源独占）**——二者经并发 POC 实测（`exp/lock-poc/`，并据此推翻了一版会半数双持有的 `rename+读回校验`）。`wait` 返回武装 `--lock-free` watcher 的指令；唤醒（lock-maybe-free）只表示"可再试"、须再 `lock_acquire` 确认 ✅ 才算持有。
- **心跳与三态存活（寄生 `.self`，不另起目录）**：`beat_ts`/`state` 字段；`aliveState` 给 ENGAGED/AMBIGUOUS/DEAD（beat 新鲜度 × pid 验活）。活动期 hook 打拍、等待期 transient watcher tick 打拍；驱动锁租约**自动续约**（持有者活动即续，DEAD 或超 `LOCK_HOLD_TTL` 遗弃则可回收）与请求 `responder-gone` 早退。**天花板**：心跳证进程存活，非"循环在推进"（空闲≡卡死，进程层同态）。
- **同步请求/应答**：`send(expects_reply:true)` 标记 + 返回 `--reply-to` 武装指令；transient reply watcher 扫 `new∪cur`（防 PostToolUse `commit()` 移走应答漏判），应答到达 / 超时 / 对端下线唤醒。
- **一般化条件 watcher**：`watch.mjs` 抽出业务无关 `runCondition`（注入谓词 + 周期 tick 驱动早退/打拍）；ambient 未读 watcher 在其上重建、行为/why 不变、保持空闲零开销。
- **配置**：`HEARTBEAT_TTL`(30)/`LOCK_HOLD_TTL`(1800)/`LOCK_WAIT_TIMEOUT`(120)/`REQUEST_DEFAULT_TIMEOUT`(300)/`MAX_TRANSIENT_WATCHERS`(4)。**liveness 类兜底超时强制非 0**（0=挂死，与"限制类 0=关"约定相反，单列一类）。
- **承重原语 POC** 入仓（`exp/lock-poc/`，含 `wx`/`mkdir`/`rename-源`/`fs.watch-unlink` 实测）。

### Changed
- **时间渲染精简**：去掉"几分钟前"相对形式，`list`/`read`/投递统一渲染**精简绝对时间**「[YYYY-]MM-DD HH:MM:SS」（含秒；仅 1/12 月跨年边界带年份）；移除 `formatAge`；watcher 触发行仍用 ISO 日志戳。
- **唤醒输出自带内容**：watcher 触发时 peek 未读/应答进自身 stdout（不 commit），使 task-notification 唤醒后读 output 即见"谁/说了什么"。

### Security
- 锁资源单点 `canonicalizeResource`（白名单 + `normalize` 后验逃逸）+ 分段边界重叠（`src/au` 不撞 `src/auth`）；`lockId=sha256(canonical).slice(16)` 哈希文件名免穿越；`lock_release` 校验 `from==holder_alias`；锁/心跳依赖本地 POSIX FS 原子 `O_EXCL`+`rename`（NFS/overlay/WSL DrvFs 不保证）。

### 设计过程（值得记录）
- 方案经五视角 audit（架构/并发/活性/安全/API）+ 三路心跳复审，逐版收敛：v1→v4 砍掉死锁检测器/独立心跳目录/全员常态打拍等过度设计；活性复审揪出"纯事件驱动致 `*-gone` 早退空头支票"，促成周期 tick。**承重锁原语经 POC 推翻了一版设计选择**（`rename+读回校验` 实测半数双持有 → 改捕获-rename）。

## 工具面收敛 · 诊断旁路（06-15）

### Changed
- **锁工具合并**：`lock_acquire`/`lock_release` 收敛为单一 `lock(op="acquire"|"release", …)`——二者同风险等级、是 matched pair，合为**一个授权单元**省去重复授权（per-tool 批准场景）。只读 `lock_list` 保持独立，守住"放行读、把关写"的权限边界。注册工具 7→6。内部 `lockAcquireText`/`lockReleaseText` 降为私有模块函数，使 `handlers` 键 ≡ 已注册工具名（`plugin-assets` 漂移防护的真值不变）。

### Added
- **stderr 诊断旁路**：`lock`/`send` 把详情（持有者、状态、ttl、`expects_reply`、消息 id/长度…）写 `process.stderr` → Claude Code 收进 MCP server 日志（`--debug` 可见、落盘），**0 模型上下文 token**；给模型的 `content` 维持精简单行。默认开，`NEIGHBORS_DIAG=0` 静音（测试用）。⚠️ 严格只写 stderr——stdout 是 JSON-RPC 通道。

## idle 唤醒生命周期硬化 · 退出标签实情（06-15）

> 多数源于一次独立对抗审计 + 一个受控退出实验（`exp/exit-class/`）：揪出 transient/ambient 共享 pidfile 的误删、单例 check-then-act 竞态、watcher 孤儿可永存，**并证伪了"SessionEnd 优雅终止能消除 killed 卡片"这个建在假阳性上的方案**。

### Removed
- **移除 SessionEnd 优雅终止（A 方案，曾试图把退出终态 killed→completed）**：经受控实验证伪——harness 给已跟踪任务的终态标签**取决于"谁结束任务"，非退出码**：会话拆除时由 harness 自己停止任务（"was stopped"）→ 一律 `killed`，叶子被钩子弄成 `exit 0` 对其分类**不可见**（同一 subject：会话存活期手动触发 on-session-end → `completed`，真实拆除 → `killed`，进程侧 `caught=SIGTERM exit=0` 一字不差）。先前"A 验证生效"是**会话存活期手动跑 on-session-end** 的假阳性。故移除 `on-session-end.mjs` 钩子；其 pidfile 清理职责已被 `claimWatchPid`（夺取陈旧）+ orphan-guard（≤120s 自清）覆盖。**结论：idle 唤醒会在主动退出时留一张 `killed` 卡片，是该能力的固有成本**——唤醒机制要求常驻的已跟踪任务，而 harness 对"拆除时仍存活的此类任务"一律记 killed，无法消除。

### Changed
- **单例 pidfile 原子认领**：`watcherLive 检查 → 写入` 两步合一为 `claimWatchPid`（`wx`/O_EXCL 原子认领：空则建、存活持有者认输、死/坏持有者夺取，wx 仲裁并发夺取），闭合致同会话重复 ambient watcher 的 check-then-act 竞态；复用已 POC 验证的 `wx` 原语。

### Fixed
- **transient 误删 ambient 的 pidfile**：watcher 全模式信号处理器原在所有模式 `clearWatchPid(sid)`，而 transient（`--reply-to`/`--lock-free`）与 ambient 共用同一 sid 的 pidfile——被信号终止的 transient 会抹掉**仍存活的** ambient 的 pidfile → 下次 `watcherLive` 误判未武装 → 叠加单例竞态起重复 ambient。改为**仅 ambient 模式清自己的 pidfile**。
- **watcher 孤儿可永存**：ambient watcher 原仅靠外部杀手终止；若终止信号被进程包装层（如 Volta shim）拦下不转发、或无外部杀手及时终止，真 node 叶子成孤儿、`fs.watch` 挂到 `IDLE_WATCH_TIMEOUT`（默认 `0`=永不）。新增 60s 低频 **orphan-guard**：父会话不在 PID 注册表（`activeSessions` 验活，**连续 2 拍**防瞬时抖动误杀；注册表疑似失效则保守不杀）→ `why=session-gone` 静默自终止。孤儿上界从 ∞ 收敛到 ≤120s，idle 仍近零开销（每分钟一次轻量注册表查 + 顺带兜 `fs.watch` 漏边沿）。

## 钩子武装 idle 唤醒（asyncRewake）· `channel` 实时推送（研究预览）（06-15）

### Added
- **钩子武装 idle 唤醒（`hook` 模式，默认）**：新增 `scripts/idle-rewake.mjs`——Stop + SessionStart 钩子以 `asyncRewake:true`（`hooks/hooks.json`）后台运行，阻塞监听本会话未读，结束时**真有未读 → `exit 2`** 触发 Claude Code 的 asyncRewake 唤醒该 idle 会话，**超时/孤儿/无别名/重复/无未读 → `exit 0`**（不唤醒）。**peek-only**：只"叫醒"、绝不 commit——正式投递+commit 仍由生命周期钩子（SessionStart/PostToolUse/Stop）**唯一拥有**，下一个动作的 PostToolUse 注入真正内容。单例认领复用 `claimWatchPid`（`wx`）。
  - **取代 agent 自武装**：相比旧路径，关掉了"开了会话却从没 prompt"的冷启动缺口，并消除"agent 忘记 re-arm / 重启时被杀"的脆弱性——武装现由钩子 asyncRewake 自动完成，无需 agent 介入。
  - **诚实告知（尚未实地联测）**：asyncRewake 能否真正唤醒一个**确已 idle** 的会话是**按设计验证、但尚未 live 联测**的；不奏效时以 `IDLE_WAKE_MODE=agent` 回退。`hook` 模式要求带 asyncRewake 的 Claude Code 版本（约 2.1.80+ 时代）。
- **`channel` 实时推送服务器（研究预览）**：新增独立 MCP 服务器 `mcp/channel-server.mjs`（与 `chat` 并存、非替代），声明 Claude Code `claude/channel` 能力，把同项目邻居发来的新消息**实时 PUSH** 进本会话上下文（`<channel source="channel">` 事件），并提供两向 `reply` 工具（`to`/`body`/可选 `reply_to`；`from` 由服务器从 `CLAUDE_CODE_SESSION_ID` 解析后注入，底层复用 `chat` 的 `handlers.send`）。用独立游标 `.cursors/<sid>.chan.json`（`chancursor.mjs`）追踪已推 id，**从不 commit**（消息投递仍由生命周期钩子独占）；与钩子投递共存为"至多一次重复显示"，`DELIVERY_MODE` 去重开关列为未来跟进。
  - **门控（诚实声明）**：研究预览，仅 Anthropic 鉴权（不支持 Bedrock/Vertex），自定义插件默认不在 channels 白名单——**只有 CC 以 `--dangerously-load-development-channels plugin:neighbors@neighbors-marketplace`（或 `server:channel`）启动时推送才生效**；不带该标志时服务器仍连、`reply` 仍可用，但推送被**静默丢弃**（预期行为）。`neighbors-server`（`chat`）**不被替代**——`channel` 依赖它、只加"推送 + 回复"，完整工具面仍在 `chat`。
- **可配置项**：`IDLE_WAKE_MODE`（默认 `hook`；`agent` 回退到旧版 agent 自武装 watcher，`CLAUDE_PLUGIN_OPTION_IDLE_WAKE_MODE`）。`IDLE_WATCH=0` 仍完全停用 idle 唤醒（两模式均不生效）。

### Changed
- **构建产物增至两个**：`scripts/build-bundle.mjs` 改为按 `ENTRIES` 逐入口构建，现同时产出 `mcp/neighbors-server.bundle.mjs` 与 `mcp/channel-server.bundle.mjs`；`.mcp.json` 新注册 `channel` 服务器（与 `chat` 并列）。
- **旧版 watcher 武装提醒收敛到 `agent` 模式**：`on-session-start.mjs` 的首次武装指令与 `on-post-tool-use.mjs` 的节流 re-arm 提醒现仅在 `IDLE_WAKE_MODE=agent` 时注入；默认 `hook` 模式下钩子 asyncRewake 自动武装，不再向 agent 注入武装文案。

---

## `channel` 投递硬化：默认去重 · `_order` 游标（06-16）

### Changed
- **`channel` 默认开内容去重（启用即断言）**：`neighbors-channel` 插件 `DELIVERY_MODE` 默认 `auto`→`channel`。启用本插件即断言「本会话用 channel 实时推送投递」，故默认抑制重复——channel 已推送的消息不再经生命周期钩子（PostToolUse/Stop）重复注入，消除"同一邻居消息既以 `<channel>` 事件、又以 📨 钩子注入显示两次"；仍 `commit` 推进读状态、不丢。先前「至多一次重复显示」+「`DELIVERY_MODE` 去重为未来跟进」就此收口。`on-stop`/`on-post-tool-use` 两处去重门控（`channelMode==='channel'`）**零改**——只翻默认值。自动检测推送落地不可行（fire-and-forget、接收侧无 hook 在 agent 消费 `<channel>` 时触发），故以「插件启用」作 Tier1 断言；未正确启动 channel（缺 `--dangerously-load-development-channels`）者应设 `DELIVERY_MODE=hooks` 或停用插件，以免去重抑制实际未送达的消息。
- **`channel` 推送游标 `id`→`_order` 令牌（跨机正确，P6.2b）**：`chancursor.channelPushed` 区间判定、`channel-server.pump` 游标推进/排序、init 基线全部由 `msg.id` 改 MessageStore 的 `_order` 令牌（与 `deliver` 投递路径一致）；init 基线经 `getMessageStore().maxId()` 端口化（修 Redis 抽象泄漏）。FS 下 `_order===id` → 行为零变化、旧游标零迁移；Redis 下 `_order=seq`（服务端 INCR 单权威）→ 跨机抗 ULID 内嵌墙钟偏移错序。

### Fixed
- **`channel` 广播惊群（`m.wake` 防惊群在推送路径失效）**：`channel-server.pump` 推广播时不检查 `m.wake`，`channel` 投递模式下所有广播（含 advisory）都经推送唤醒所有 idle 会话——`hasUnread` 已有的 `m.wake` 防惊群（广播默认不唤醒、仅 `wake:true` 才唤醒 idle）在 channel 推送路径**完全失效**（channel 推送=唤醒 idle 不可分：接收侧无 hook、推送即触发回合）。修复：抽 `broadcastShouldWake(m)=!!(m && m._order!=null && m.wake)` 共享谓词（`deliver.mjs`，`hasUnread` + `pump` 复用、单点化防 `!m.wake` 散写漂移）；`pump` 仅推 `wake:true` 广播（`wake:false` 不推不醒，由钩子在会话活动时经 `collectUnread` 投递、不丢），广播游标水位 `maxB` 推进**与 wake 解耦**（命门：必须无条件越过 `wake:false` 广播，否则游标卡死、后续 `wake:true` 区间错乱）；`channelPushed` 对 `wake:false` 广播恒返 false，化解单值游标无法表达"稀疏跳过"的丢消息冲突。私信经 channel 正确唤醒 idle（让位对私信安全）。经 Plan subagent 对抗设计 + scarlet-heron/crimson-fox 两 owner 确认 + 对抗复审，425/425 绿。

## 区段锁增强：op/path 双命名空间 · 订阅 · 原子交接（06-17）

### Added
- **op/path 双独立命名空间**：锁目标二选一——`path`（仓库相对路径，分段前缀级联冲突，`src/auth` 与 `src/auth/login` 冲突）或 `op`（扁平精确名，仅同名冲突、不级联）；**跨命名空间永不冲突**。`canonicalizeTarget({op,path})→{ns,canonical}` 在 handler 边界强制恰一（挡空串/双填/全空）。`conflict` ns 感知；`lockId` 非对称（path=`sha256(canonical)` 与旧版字节相同→既有 path 锁零迁移孤儿，op=`sha256('op:'+name)`，两空间永不撞）；Redis `ACQUIRE_LUA` 的 conflict 同步 ns 感知，真 Redis ns-parity oracle 守漂移。
- **锁订阅**：`lock(action="subscribe"|"unsubscribe")`；`acquire wait:true` 冲突时自动订阅。订阅存储挂 LockStore（FS=`locksub/<id>/<sid>.json`、Redis=HASH，FIFO by ts），FS↔Redis 经共享契约 parity。`lock_list` 显示活订阅者；`gcLockSubs`（SessionStart）清 DEAD 订阅者（刻意只滤 DEAD，空闲长等者不丢订阅）。
- **释放通知 + 原子交接**：`release(notify="all"|"one")`。`all`（默认）释放 + 清订阅，等待者各经 `lockFree` 谓词唤醒重抢；`one` 把锁**原子交接**给一个订阅者（`to` 指定或 FIFO）——FS `read 验 lease → atomicWriteJson 原子替换`（不删-再建、锁文件全程存在→无空窗）、Redis `HANDOFF_LUA` 单段强原子（换 lease + 重置 acquired_ts + 清 note）。被交接者经新谓词 `lockHeldByMe` 唤醒、醒来即持有，**绝不重抢**（`lockHandedToYou` 与 `lockReacquireWarning` 反语义、独立）。交接目标按 sid 复核 `.waits` 有活 lock-free wait（排除别名回收幽灵）；失败/无目标 → 退化 `all`。

### Changed
- **工具 schema**：`lock` 的 `op`（acquire/release）选择器改名 `action`（acquire/release/subscribe/unsubscribe）；目标参 `op`/`path` 二选一；`release` 加 `notify`/`to`。`wait` 链全程带 `ns`（wait 记录、`lockFree(ns,canonical)`、`armLockWait`、watcher-run `--lock-ns`）。`armLockWait` 返回 `{armed,reason}`（cap/agent/no-sid 可辨）。`settleWaits` 的 `.resolved` 区分 `handed`/`maybe-free`/`timeout`，`on-post-tool-use` 按 outcome 分流（handed→已持有 / freed→重抢）。
- **向后兼容**：旧锁/旧 wait 无 `ns` 字段一律视作 `path`（`?? 'path'` 默认贯穿全部读 ns 站点 + Lua），消除升级期双授；path 锁 lockId 字节不变 → 零孤儿。无需清库。

实现分 4 阶段提交，每阶段独立绿 + 独立对抗复审；全套 548/548 绿（含 FS+Redis 锁/订阅/交接 parity、op/跨域/旧锁兼容、notify all/one、handed/freed outcome）。

## 合并 `neighbors-channel` 进 `neighbors`（留两 server）· 删冗余 `reply` 工具（06-17）

### Changed
- **`channel` 由独立插件并入核心 `neighbors` 插件**：原 `neighbors-channel` 插件删除，`channel` server 移入 `plugins/neighbors/mcp/channel-server.mjs`，单个 `neighbors` 插件的 `.mcp.json` 同时注册 `chat`+`channel` 两 server（仍两进程，故障隔离不变）。`marketplace.json` 收为单插件。动机：用户给 CC 打补丁使 channel 推送恒落地、不再需手动启用标志，独立插件的三条理由（门控 opt-in / 研究预览 / "装插件即去重断言"）全部消失，独立插件只剩 userConfig 重复声明 + 两步安装的成本。
- **`DELIVERY_MODE` 由「插件存在即断言」转为旋钮，默认 `channel`**：合并后单 `neighbors` 插件 `plugin.json` 默认 `channel`（原核心 `auto` / 原 channel 插件 `channel` 的分歧消失），`.mcp.json` 转发给 channel server。`on-stop`/`on-post-tool-use` 去重门（`channelMode==='channel'`）**零改** → 去重行为完全保持。

### Removed
- **`reply` 工具删除（折叠进 `send`）**：`reply` 是 `chat.send` 的严格子集（参数仅少 `expects_reply`，底层同走 `send-core.sendMessage`），两 server 并存时纯属重复工具面。删除后 `channel` server 退化为**纯推送泵、零工具**（不广播 `tools` 能力），回复邻居一律走 `chat` 的 `send`。`messages.mjs` 的 `descReply` 随之移除；`channelInstructions` 文案改「用 send 工具」。

全套 561/561 绿（含合并后单 `.mcp.json` 双 server 边界、零工具 server 不协商 tools 能力、channel bundle 新路径 install-by-copy 自包含、`DELIVERY_MODE` 默认 channel）。

---

## `read` 工具重构为 `query`：渠道分离 · 双模式分页 · 富过滤（06-17）

### Changed
- **`read` 重命名为 `query` 并大幅增强（破坏性）**：原只读历史工具 `read({ as, channel: "all"|"broadcast"|"inbox", limit })` 替换为 `query`。能力扩展——`channel`（`broadcast` | `inbox` **二选一、不再混查**，去掉 `all`）；`as` 视角（留空=自己，填别名=看该邻居信箱，`unanswered` 亦以其为"应回复者"基准）；过滤 `sender`（按发件人）/ `unanswered`（求回应且 `as` 尚未回复的，近期 triage 辅助、best-effort 受 GC 影响）/ `contains`（正文子串、大小写不敏感）；**双模式分页**——游标 `before`/`after`（按 `#编号` 锚点，内部按存储 `_order` 排序，FS/Redis 皆正确）或偏移 `offset`，`limit`≤100，仍有更多时尾附下一页锚点。skill `allowed-tools`、persona、`commands`、`ARCHITECTURE`/`README` 文档同步更名。

### Fixed
- **`query` 走存储抽象、修掉旧 `read` 的 FS-only 缺陷**：旧 `read` 直接 `listMessages(broadcastDir())` 读 FS 目录、绕过 `getMessageStore()`，在 Redis 消息后端下读到空——`query` 改用 `getMessageStore().list(...)`，两后端均正确。过滤+排序+分页纯逻辑抽出为 `common/lib/querycore.mjs`（无 IO、可用 id≠`_order` 合成数组做独立 oracle 单测）。

全套 564/564 绿（含 `querycore` 纯核独立 `_order` oracle、`unanswered` 的 GC 假阳性回归、游标边界/互斥、bundle 经真 MCP client 验证暴露 `query`、`read` 彻底消失）。

## 存储默认后端迁移至 Redis · 启动期 fail-fast（06-17）

### Changed
- **默认后端 fs→redis（破坏性）**：`backendFor` 全局默认翻转为 redis（主路径，跨机·原生 pub/sub 实时推送）；FS 降为**二等公民**——零依赖单机回退，须显式 `STORAGE_BACKEND=fs`。**改变了"零依赖、拷贝即装"语义**：没跑 redis 服务的用户须装 redis 或在配置选 fs。
- **`STORAGE_BACKEND`/`REDIS_URL` 升为 userConfig 旋钮**：`plugin.json` 声明（CC 自动注入到 MCP server + 钩子）+ `.mcp.json` 两 server 显式转发（双保险），不再须手动 export。

### Added
- **启动期 fail-fast 健康检查**（`assertBackendReady` + `lib/backend-guard`）：配为 redis 但连不上时，MCP server `connect` 前非零终止、hook 入口快速 `exit 0` 退出——避免带病运行逐操作报错，及 redis 不可达时 watch 端口退化纯轮询、`timeoutMs=0` 永久挂起。
- **测试默认钉 fs**（`tests/_setup.mjs` + `bunfig.toml` + `package.json --import`）：领域/契约测试经预加载默认走零依赖 fs（避免默认翻 redis 后 ~30 个内部走端口的领域测试误连 redis）；redis 端口正确性仍由 `contract/redis-*` 显式覆盖。

## 存储后端配置合并：`STORAGE_BACKEND` 单旋钮吃 scheme（06-18）

### Changed
- **合并 `STORAGE_BACKEND` + `REDIS_URL` 为单旋钮**：删除独立 `REDIS_URL`，redis 连接地址内联进 `STORAGE_BACKEND` 的 scheme——`fs`（文件后端）/ `redis`（默认，连本地 `redis://127.0.0.1:6379`）/ `redis://host:port` / `rediss://...`（连指定地址·TLS）。消除"redis 说两遍"的冗余，保持显式（`fs` 仍明写、非空字符串隐式），scheme 自描述且对未来后端（如 `postgres://`）可扩展。`backendFor` 规范化为 `'fs'|'redis'`（非 fs 即 redis，下游 `pick`/`assertBackendReady`/`find-session` 契约不变）；新增 `conn.redisUrl()` 从取值解析地址（含 `://` 用之、否则默认本地）。`plugin.json` 删 `REDIS_URL` userConfig、`.mcp.json` 删其转发。两 runtime 576/576 绿（含 scheme 解析 oracle 单测）。

## 运行时依赖范式 C′：删 bundle · 默认 bun · bootstrap 主动确保（06-17/06-18）

> 此节记录「自包含分发」从 **esbuild bundle** 迁到 **运行时依赖（C′）** 的整段演进——`06-12`/`06-13` 段落里「MCP 服务器 esbuild 打包为自包含 bundle」「bundle 一致性守卫测试」等表述自此被取代。

### Changed
- **构建/安装范式改造为 C′（`decb51f`）**：废弃 esbuild 自包含 bundle，改为「marketplace cache 整拷源码 + 运行时把第三方依赖装进 `${CLAUDE_PLUGIN_DATA}/node_modules`」。`common/lib/**` 物理并入 `plugins/neighbors/lib/**`、`package*.json` 入插件——**消除一切穿出 plugin root 的引用**（cache 拷不到的根因）。删 **44 个派生物（2 bundle + 42 `scripts/lib/` 镜像）+ 构建步骤 + `bundle-freshness` 测试**：源即唯一真值，改 `lib/*`/`mcp/*` 直接提交、无派生物需重建。MCP server 入口**三段拆分**：`*-server.mjs`=`node:` 零依赖 bootstrap → `mcp/_deps.mjs`=`createRequire` shim 解析 SDK/zod（命门：裸 ESM `import` 两 runtime 都不走 `NODE_PATH`，须 `createRequire().resolve` + `import(fileURL())`）→ `*.impl.mjs`=真实现。依赖由首位 SessionStart 钩子 `scripts/ensure-deps.mjs` `npm ci --omit=dev` 装入（pid+TTL 自愈锁 + lockfile-hash 哨兵，只装一次；失败清半成品 + 非零退出）。钩子真零第三方（`ulid` vendor 进 `lib/vendor/`、`redis` 懒加载）。567/567 绿。
- **默认运行时 node→bun，兼容 node（`fc8d9a0`）**：MCP server 与钩子默认用 **bun**（启动更快）；userConfig `RUNTIME`（默认 `"bun"`、可设 `"node"`），`.mcp.json`/`hooks.json` 的 `command` 用 `${user_config.RUNTIME}`——零配置即 bun、设 `node` 整体切回。依赖解析从 `NODE_PATH` 改为**锚定 `${CLAUDE_PLUGIN_DATA}` 走标准 `node_modules` 树查找**（实测 **bun 的 `createRequire().resolve` 不认 `NODE_PATH`**、node 认；锚定树查找则 node+bun 双通，且对进程启动后才建的目录也命中），`.mcp.json` 删 `NODE_PATH`。带探测+回落防误锚（dev/test 安全）。依赖安装仍用 npm（单一 lockfile，两 runtime 解析一致；运行时只决定 JS 怎么执行）。`bun test` 完整跑现有 `node:test` 套件、零重写；CI 加 `test-bun` × `test-node` 矩阵。

### Fixed
- **bootstrap 改主动确保者，根治冷装 / 竞态导致的 MCP server 启动硬失败（`dab8993`）**：旧 bootstrap 是**被动 waiter**——轮询依赖哨兵 28s 等不到即 `exit(1)`（CC 报 `MCP error -32000: Connection closed`）。lockfile 变更后（如 redis 升一等依赖改 `package-lock`、哨兵 key 变），SessionStart 钩子若未在 CC 连接预算内写出新哨兵（**并发竞态真实**，N=13 自然实验 Δ 双向跨零实证），则 `chat`/`channel` 双双硬失败、**会话内零前进、死锁到要人手动跑 ensure-deps**。改为**主动确保**：安装逻辑单点化进 **`mcp/_ensure-deps-core.mjs`**（`node:` 零依赖共享核心，可注入 install 以便单测不跑真 npm），bootstrap `ensureDepsReady()` 缺哨兵时**自己装**（复用钩子同一把 pid+TTL 锁；他人正装则等其完成），钩子降级为**预热**。**需依赖的进程＝生产依赖的进程，竞态不再是正确性依赖**；常态 npm cache 热数秒就绪，冷装超 CC ~30s 连接硬上限时本次让位、由钩子（独立进程）后台装完写哨兵 → 下次连接**确定性自愈**（不再要人介入）。

全套 586/586 绿（含主动装 / 已就绪秒启 / 等锁超时 / 安装失败清理 / 死 pid 残锁 self-heal 接管 五态），真机端到端：全空 `${CLAUDE_PLUGIN_DATA}` 目录下 bootstrap 自装依赖、`chat`+`channel` 双 server 存活。

---

## 全面改名：概念「同伴」· 产品「intercom」（06-22）

> **本节之前所有条目里的 `neighbors`（产品名）、`邻居`（会话概念）、`plugins/neighbors/`、`NEIGHBORS_*`、`neighbors-server.mjs`、键前缀 `peer:`/`neighbors:` 等，均为改名前的历史表述，未回写。** 现状一律以本节为准：产品名 **intercom**、会话概念 **同伴/peer**、键前缀 **`intercom:{<ns>}:`**。

### Changed
- **会话概念 `邻居`→`同伴`（英文 `neighbor`→`peer`）**：代码标识符（`noNeighbors`→`noPeers` 等）、面向用户/agent 的文案、注释、活文档、记忆库统一改用「同伴」表示「同项目并发协作的另一个 Claude 会话」；英文代码标识符用 `peer`。键前缀曾随此从 `neighbors:` 改为 `peer:`（过渡态）。
- **产品名 `neighbors`→`intercom`（layer-2，整插件）**：
  - 目录 `plugins/neighbors/`→`plugins/intercom/`；MCP server 文件 `neighbors-server[.impl].mjs`→`intercom-server[.impl].mjs`（server 名 `chat`/`channel` 不变）。
  - `plugin.json`/`package.json`/`marketplace.json` 名→`intercom`；marketplace `source`→`./plugins/intercom`、`neighbors-marketplace`→`intercom-marketplace`。
  - env `NEIGHBORS_*`→`INTERCOM_*`；MCP 工具前缀 `mcp__plugin_neighbors_chat__*`→`mcp__plugin_intercom_chat__*`；skill `neighbors-coordination`→`intercom-coordination`；命令 `/neighbors:neighbors`→`/intercom:intercom`。
  - **Redis 键前缀 `peer:{<ns>}:`→`intercom:{<ns>}:`**（产品数据命名空间）；fs 后端数据目录 `.claude/neighbors/`→`.claude/intercom/`。
  - 内部标识符 `neighborsScope`/`neighborsDir[For]`→`intercom*`；诊断 tag `[neighbors …]`→`[intercom …]`；`.claude/settings.json` enabledPlugins/allowlist、`.github/workflows/ci.yml`、`scripts/reload-plugins.sh` 同步。
  - **保留**：仓库目录名 `neighbors`（本地 checkout 路径，未在本次范围）、`docs/archive/**`·`docs/superpowers/**` 历史快照、记忆库 `docs/memory/*.md` 文件名（冻结防断 `[[]]` 链）与其产品散文（recall 层）。

升级须知：本次改了插件名 + marketplace 名，须**重新 `add`/`load` 为 `intercom@intercom-marketplace`**（等同一次插件重装）。480 测试绿。

---

## 合并 `channel` 推送泵进 `chat` 为单一 MCP server · 存活收口单 beat 源（06-24）

> **推翻 06-17「合并 `neighbors-channel`（留两 server）」的「留两 server」决定**：当时合并插件但保留 `chat`+`channel` 两进程；本次进一步把两进程合一。

### Changed
- **`channel` 推送泵并入 `chat` 单一 MCP server**：删除独立 `channel` server 与其入口 `mcp/channel-server.mjs`、`.mcp.json` 的 `channel` 条目。`chat` server 现于构造期声明 `experimental.claude/channel` 能力（与 `registerTool` 自动声明的 `tools` 能力 SDK-merge 并存），`runStdio` 在 `connect` 后 fire-and-forget `armChannelPump(server, sid)` 武装推送泵。`channel-server.impl.mjs` 退化为泵引擎模块（导出 `pump`/`subscribeKeyspace`/`armChannelPump`，不再自建/连接 server）。**server 名仍 `chat`，工具名 `mcp__plugin_intercom_chat__*` 零变化**。动机：beat（存活）与推送泵从此同源——`online`/ENGAGED 诚实反映「合并 server 活＝能收 `wake:true` 推送」，消解了 beat 信号在「能收推送」与「能动手」两问题间的过载（该过载本源于原两进程可独立故障）。参照实现：claude-relay 单 server 即 `tools` + `claude/channel` 并存。门控 server 粒度白名单从 `server:channel`→`server:chat`。
- **移除 `on-post-tool-use` 的活动 beat**：合并后 `startBeatLoop`（~15s）是唯一续命存活源；钩子再按工具活动续命会在「server 死、CC 仍跑别的工具」时把会话假续成 ENGAGED（实则收不到推送），破坏合并刚换来的诚实。删除后 ENGAGED 只由合并 server 的 beat 驱动；SessionStart 的 `register` 播种保留（身份引导 + 一次性自过期冷启种子，非续命）。`UserPromptSubmit` 钩子早已不 beat，本次收口最后一个漏网点。
- **已知降级（未变 + 新增）**：① server 独立 beat 永新鲜 → 卡死会话仍被判 ENGAGED（`LOCK_HOLD_TTL` 兜底）；② 「server 死、CC 活」仅降到 AMBIGUOUS（本机 pid 快路径仍视活）——要做到「pump 死→真 offline」需叠加「记 server PID + 读取侧 `process.kill` 校验」，列为 follow-up（未实现）。

526 测试全绿（新增「合并 server 同时协商 tools + claude/channel」真 SDK 握手断言）；过独立对抗复审（SDK 源码确认 `registerCapabilities` 为 merge、武装段与原 `runChannel` 字节等价、错误隔离完备）。

## 存活二态化 · sid 身份 · 版本化别名注册表 · status/beat 重排（06-24）

> **兑现上一条「存活收口单 beat 源」遗留的 follow-up**（删 AMBIGUOUS、消「server 死 CC 活假活」）。一次到位的最佳方案重构，非打补丁：存活、别名、锁 holder、status/beat 存储布局全部按合并后现实重排。机制 6 个 commit：`7529415`（存活二态 + sid 化查询）/ `8dccec3`（beat 拆子键）/ `3fea64d`（status 并入 self）/ `8904645`（别名 HASH + version）/ `93f6d96`（锁 holder → sid）/ `89d8f0f`（展示层收尾）。

### Changed
- **存活三态 → 二态（ONLINE/DEAD）**：删 `AMBIGUOUS` 中间态与「本机活 PID 救活陈旧 beat」路径。合并 server 每 15s 必 beat（含推送泵），beat 陈旧 ⟺ server 死，无「空闲所以 beat 稀疏」——故「本机活 PID + 陈旧 beat」不再保守视活，直接 `DEAD`（核心语义反转）。`aliveStateFromRec`：本机进程注册表 PID 死 → 即时 `DEAD`（保留快路径）；否则纯按单一窗口 `LIVENESS_TTL` 判 `ONLINE`/`DEAD`。存活查询全部按 sid（`aliveStateBySid`/`lastBeatBySid`）。
- **旋钮收敛**：删 `HEARTBEAT_TTL`/`SESSION_DEAD_TTL` 双阈值 → 单一 `LIVENESS_TTL`（默认 45s ＝ 3 个 15s beat 容差，env-only、强制非 0）；删 `LOCK_HOLD_TTL`（锁回收被存活窗口吸收）；删 `state`(active/waiting) 死字段。
- **beat 拆独立子键** `session:self:<sid>:beat`（裸服务端 epoch-ms 数值，专用 TIME Lua 写——写分离、读合并）：消除「通用 kvbase RMW 绝不碰 beat_ts」铁律，使 status RMW 进 self 物理碰不到 beat。
- **status 并入 self 主记录**（`status_text`/`status_ts` 字段）：删独立 `session:status:<sid>` 键族；`setStatus` RMW patch self、`getStatus` 直读 self；GC 删序去掉 `deleteStatus` 步（status 随 self 由 `purgeSelf` 一并清）。self 主记录耐久无 TTL（靠 30 天 `gcDeadSessions`）。
- **别名统一进 HASH `<prefix>aliases`**（field=别名名 → `{version,sid,claimed_ts}`，一名一活跃版本）：删分散的 `alias:<别名>` 键族。`version`（单调递增）取代随机 lease 做 CAS 守卫（claim 落 1、抢占 preempt 落 +1、释放 `releaseIfVersion` 仅当 version 仍符才删）。`gcAliasClaims` 改 HGETALL → 按 sid 判死 → version 守卫 HDEL，比原「逐键 release」简化一个数量级。
- **锁 holder 收口到 sid**：锁记录 holder 从裸别名 → `{holder_sid（身份）, holder_alias（展示快照）}`，acquire/release/handoff/reentrant 一切相等判定按 `holder_sid`；reclaimable 判据合一为 `aliveStateBySid(holder_sid)===DEAD`。**根除别名复用导致的锁假活 bug**（别名被死者用过又被新会话回收时，按别名查存活会查到新会话「活」→ 死者锁假活不回收；按 sid 查死者 sid 仍 `DEAD` → 正确回收）。`list` 锁区块存活态值域随之二态（ONLINE/DEAD）。

### 已知取舍（已认账）
- 锁回收随存活窗口（~45s）而非旧 `LOCK_HOLD_TTL` 宽窗——但 idle-but-alive 持有者仍每 15s beat → 在线 → 不回收；只有 server 真死才 ~45s 后回收（「能协调才配持锁」）。
- 卡死会话在二态下亦判 `ONLINE`/`DEAD`（取决于 beat），不再为「pid 活但卡死」单列一态——心跳证进程存活、非「循环在推进」。
- 保留本机 PID 快路径 ＝ 保留对 `~/.claude/sessions` 未文档化格式的依赖（用户选定，换本机崩溃即时判死）。

### 死工具清理
- 删 `scripts/migrate-fs-to-redis.mjs` 及其测试：FS→Redis 一次性迁移工具，FS 后端早已删除（Redis 唯一后端）、其迁移的源后端不复存在，且本次重构后它调用的 `ports.alias.claim`/lease 等 API 已删、运行即崩；不接任何 MCP/钩子/package.json 入口。

## 存活重构收尾：plugin config 暴露 · 锁止血网 · 死路径清理 · 旧格式迁移脚本（06-24）

> 上条存活/别名重构的配套收尾批次。

### Changed
- **高级运维旋钮暴露进 plugin config（userConfig）**：`LIVENESS_TTL`/`LOCK_WAIT_TIMEOUT`/`ROOM_RETENTION_FLOOR_S`/`ROOM_HARD_CAP_S`（及新增的 `LOCK_MAX_HOLD_TTL`）原本只在 config.mjs 用 `CLAUDE_PLUGIN_OPTION_` 读、未在 `plugin.json` 声明（不进 CC 插件配置 UI）；现声明进 userConfig，UI 可见可调（config.mjs 代码零改动，只补 manifest + `.mcp.json` 转发 MCP-server 读的那批）。仍 env-only 的只剩内部/锚定项（`INTERCOM_NAMESPACE`/`PROJECT_DIR`/`DIAG`）。`LANG` 有意未暴露（en 译文全 null、双语未实装）。
- **「进程活 ≠ 循环在推进」记为未来必做设计**：修正 ARCHITECTURE §10.1 一处错述（原「卡死会话也判 DEAD」——实则 server 进程活、beat 照打 → 判 `ONLINE`）；记录 self 将预留 idle/busy 字段（当前恒 NULL，无从判断）作与存活正交的第二轴，待「主循环推进」可信信号设计后填充。

### Added
- **`LOCK_MAX_HOLD_TTL`（锁绝对最长持有时长，userConfig，默认 0=关）**：堵「server 活但 Claude 循环卡死/被遗弃的持有者永久占锁」这一死锁窟窿（§10.1 天花板）。`reclaimable` 加一条**与存活解耦**的判据（持锁超 N 秒即回收，不论 holder 在线，复用 `acquired_ts`、与 per-lock `ttl_s` 独立并存）。默认 0：它是分不清「卡死」与「活跃慢工」的钝器（缺 busy/idle 信号），默认开会误伤慢持有者——故 opt-in，description 诚实交代。
- **`scripts/migrate-redis-format.mjs`（一次性 Redis 旧格式→新格式迁移）**：从「重构前」升级的部署用它把旧数据迁到新 schema——self 的 `beat_ts` 字段→`:beat` 子键 + 删 `state` + 加 `version` + 合并旧 `session:status` 键、`alias:<名>` 分散键→`aliases` HASH（version 取代 lease）、`lock` 的 `holder_alias`→反查落 `holder_sid`（查不到即删失效锁）。幂等、默认 dry-run（`--apply` 才写）、仅当前 namespace SCAN（绝不 KEYS/flushDb）。

### Removed
- **`acquireViaScan` FS 时代死路径**：Redis 适配器恒有 `acquireExclusive`、Redis 唯一后端 → scan 回退分支永不可达。删函数+条件分支+死 `keyOf`+死注释，`lockAcquire` 走单一原子路径（`withKeyLock` 仅从 locks.mjs 移除，`mutex.mjs` 仍被 deliver/channel-server 用）。

## 房间投递统一为单游标 · `wake` 降为纯打断标志 · `list` 加「待处理消息」块（06-25）

> **推翻房间「双水位拆两键」设计**：原 per-(会话,房间) 双水位 `room:cur:chan|hook` 按 `wake` 把投递分轨到两条轨道（channel 投 wake:true、钩子投 wake:false），是「`wake` 身兼打断 + 路由」职责缠绕的产物。本次把双水位塌缩成一个共享游标、解开 `wake` 的双职。

### Changed
- **双水位 → 单一共享游标 `room:cur:<sid>:<rid>`**：channel（实时泵）与钩子（生命周期补课）**共享**一个 `scanPending(sid)` 取数 + 一个游标，各经 `advanceWatermark`（**同语义原子单调 max** Lua）推进。`wake` **降为「值不值得打断空闲 agent」的纯标志、不再是路由键**。二者互补——
  - **钩子（`collectPending`，原 `collectUnread`）投一切未读**（两类 wake），越过一切、**兜底 channel 漏投的 wake:true**（零 stranding）；
  - **channel pump WAKE GATE**：本批含 ≥1 可投 wake:true 才投、且投**整批**（搭便车 wake:false 积压）；批内全 wake:false → **no-op**（不投、不前进游标、不 claim），故裸 wake:false 不唤醒空闲 agent、留给钩子。
- **去重语义据实改为「稳态零重复 + 并发窗口最坏重一次」**（原宣称「按 wake 轴互斥、零重叠、无去重层」）：稳态下游标已推进 / 私信已 claim → 另一面不再重扫；但二者是 emit-before-commit（绝不丢）的两个投递面，并发扫同一条尚未推进的消息时最坏重复投递一次，落在系统既有「最坏重复一次、绝不丢」容忍内。私信靠 maildir 逐条 `claim`（按自身 wake）跨面去重。
- **GC `gcRooms`**：活成员水位从 `min(room:cur:chan, room:cur:hook)` 改为单游标 `readWatermark`。
- **RoomStore 水位 API**：双 `read/write{Chan,Hook}Watermark`+`deleteWatermarks` → `readWatermark`/`advanceWatermark`（原子 max）/`writeWatermark`（裸写，测试/基线）/`deleteWatermark`；`addMemberWithBaseline` 写单游标基线（一键）。

### Added
- **`list` 第四区块「待处理消息」（只读）**：一站式概览新增未读私信计数 + 未读房间消息计数 + 其中期待回应数 + 最近 3 条（经 `queryLine` 渲染、带 `#短号`，便于与自动投递对账判重复）。**纯只读、绝不动游标 / 不 claim**（与 `query` 同纪律——游标推进唯一权威是 channel/钩子投递），可反复调用幂等；空则整块略。底层 `collectUnreadSummary(sid)` 复用 `scanPending`（投递统一后水到渠成）。

### Migration
- **`readWatermark` 自愈迁移**：单游标键缺失 → 回退 `min(旧 chan, 旧 hook)`、经**原子单调 max** 播种新单键（非裸 set，防与并发 advance 竞态回退）、删旧对、回读。不依赖部署次序；水位 best-effort/可重建，最坏一次性有界重投 `(min,max]` 间隙、绝不丢。

全套 561/561 绿（新增 advanceWatermark 原子 max 不回退、迁移回退、唤醒门 no-op、piggyback、跨面稳态不重投、`list` 待处理块只读/计数/最近 3 上限 等不变量；全仓旧双水位/分轨测试迁移到新语义）。过独立对抗复审（修 M1 迁移原子播种 + L1 残留 claim 按自身 wake；H1 跨面并发最坏重一次据实记入契约）。

## 投递改 claim-then-emit · 契约由 at-least-once 翻转为 at-most-once（06-25）

> **承上条单游标统一的收尾抉择**：上条把 channel/钩子两面收口到一个共享游标后，二者仍是 emit-before-commit（先投后推进），并发同扫一条未推进消息时最坏**重复投递一次**（at-least-once，绝不丢）。本次据「`pushOne` reject 罕见≈断连（channel 未启用是静默 resolve、非 reject），且 `withKeyLock` 仅进程内、无法跨「MCP-server 进程的 pump」与「独立钩子进程」串行化」的事实，把投递翻转为 **claim-then-emit**：每条**先经 Redis 原子 CAS 认领、抢到才投**。

### Changed
- **emit-before-commit → claim-then-emit（跨进程去重唯一可行机制）**：`advanceWatermark` 改为**原子 CAS**（`if order>cur then set;return won else lost`），私信 `claim` 本就单胜出返赢/输。pump 与钩子对每条**先认领**（房间 advanceWatermark / 私信 claim）、**只有赢家 emit、输家跳过**——两个进程的两个投递面抢同一条时由 Redis CAS 仲裁出唯一投递者，**绝不重复**。
- **契约翻转 at-least-once → at-most-once**：代价是认领者若随后 emit 失败（`pushOne` reject，或进程崩在认领与 emit 之间），该条**已认领却未投出 → 丢失**（游标已推进/已移 cur，另一面 CAS 已输不补、单调游标不可回退）。权衡：reject 罕见且≈会话终态，选「**绝不重**」优于「绝不丢」；消息仍在房间史、可 `query` 补读。
- **`pushOne` 注释纠错**：原注释「未启用 channel → 抛」**错误**；实测 SDK `notification()` 写入 stdout 即 resolve、不等 CC 渲染——**CC 未启用 channel 是静默丢弃式 resolve、非 reject**，仅真传输故障（管道断≈断连）才 reject。
- **`on-stop` 投递顺序修正（复审 HIGH）**：原 `commit()`→`bumpChain()`→emit，若 `bumpChain` 这个网络写 reject 会跳 catch、exit 0 而**不投出已认领批次 → 丢**（at-most-once 下比 `pushOne` reject 更常见的丢失面）。改为 `commit()`→**emit**→`bumpChain()`（best-effort），续跑计数掉一次无害、绝不吞掉已投出的 block。续跑上限 defer 路径仍在 `commit()` 之前返回 → 不认领、不丢。

全套 562/562 绿（新增 advanceWatermark CAS 赢/输、两面 commit 同批 CAS 去重、`pushOne` reject 现为丢失（原重投测试反转为 at-most-once）、claim-then-emit 源断言 等）。过独立对抗复审（SOUND；修 HIGH：on-stop bumpChain 排到 emit 之后、best-effort）。

## ping-gated beat · online 诚实反映 channel 健康（06-25）

> **强化 06-24「合并 `channel` 推送泵进 `chat`、存活收口单 beat 源」的同源主张**：那次合并断言「beat 与推送泵同进程 → online 诚实反映可收推送」，但**只靠同进程同寿推断、未证 channel 真通**——beat 写 Redis、推送写 stdout，若 server→client stdout 管道 wedged（CC 停读），beat 照跳 → 同伴谎报 ONLINE、其 advisory 锁永不回收。本次用后台实验钉死「真实 CC 即便 idle 也 ~2ms 应答 `server.ping()`、背压下 SDK request 在 timeout 准时 reject」（证据见 `exp/channel-liveness/FINDINGS.md`），据此把 beat 改为 **ping-gated**：每拍先 `server.ping()` 证 channel 通才打。

### Changed
- **beat 改为 ping-gated**（`startBeatLoop(server, sid)`）：每拍先 `channelHealthy(server)`——`server.ping()`（与 `pushOne` 走同一条 server-stdout→CC-stdin 管道）通才 `beat(sid)`。wedged channel → ping 在 `CHANNEL_PING_TIMEOUT_MS`（默认 5000ms）准时 reject（SDK timeout timer 在 `transport.send` 之前 armed，`dist/esm/shared/protocol.js`）→ 跳过本拍 → 连续 ~3 拍（45s `LIVENESS_TTL` 窗口）后会话如实翻 `DEAD`，presence/锁回收/GC 自动跟随。**下游零改动**——既有 `freshness < livenessTtl` 二态逻辑直接吸收。
- **新增 `channelHealthy(server, timeoutMs)`**（`channel-server.impl.mjs`）：真 zod schema `z.object({}).passthrough()`（经 `_deps` 的 `z`，非手搓 shim——SDK 经 `safeParse(resultSchema,…)` 自由函数按 z3/z4 分派校验）；`try → true / catch → false`（超时/断连/任何错均视不健康）。
- **新增 userConfig `CHANNEL_PING_TIMEOUT_MS`**（默认 5000ms，§13）：登记进选项表；`intOption` `>0` 守卫。

### 已知取舍
- **精度边界**：ping 证「传输层在读、管道可排空＝推送送得到」（**能收推送**轴），**不证** Claude 主循环在推进（**能动手**轴——idle CC 照样 ~2ms 应答 ping）。§10.1 天花板就此**收窄到仅「能动手」轴**：「channel wedged」子轴已诚实，「主循环卡死但 channel 通」仍判 ONLINE（idle/busy 字段仍恒 NULL）。
- **锁松弛**：channel wedged 但进程活的持有者 45s 后翻 DEAD → 其锁被回收（消灭「stdout 不通却永久持锁」的死锁，自动化 `LOCK_MAX_HOLD_TTL` 钝器的 channel 子轴）；代价是 at-most-one-holder 松弛——wedged 持有者若恢复仍以为持锁、而锁已被同伴接走（分区双持窗口）。本轮仅文档化（§10.1），`lockHeldByMe` 恢复后重核列为未来加固。
- `beat()` 自身仍非超时保护（Redis `eval` 理论上可挂）——pre-existing、与本次正交。

### 工程
- 单次慢 ping 不误判健康会话离线：45s/3-beat 窗口本就需 ~3 连续失败才翻 DEAD（固有 3-strike 容差），故 5000ms 单样本门 + 此窗口已足，无需显式 K-of-M 状态。

全套 575/575 绿（新增 mcp-beat 健康/不健康/恢复三态 + channelHealthy 布尔契约 + **必做背压集成测试**：真 `Server`+`PassThrough`，CC 停读→ping 在 ~timeout reject→false，验 timer 独立于 send 的 drain 阻塞、且 `PING_OK` 真 schema 走通真 SDK `safeParse`）。过独立对抗复审（3 blocker：真 schema 非手搓 shim、5000ms+45s 窗口吸收单次慢 ping、背压集成测试必做——均已并入）。

## 启动优化：Redis 客户端命令路径 Bun-native（06-25）

> **每个钩子进程（尤其每次工具调用都触发的 `PostToolUse`）最大的启动成本是加载 redis 客户端包**——实测 ~78–160ms，远超真正的 connect+probe（~18ms）。分两步削：① `redis` umbrella → `@redis/client`（绕开 eager-load 的 bloom/graph/json/search/time-series 五个无用子模块）；② bun（默认 runtime）命令路径改用 Bun **内置** `Bun.RedisClient`（加载 0ms、原生 Zig、connect+首命令 ~0.6ms）。每进程 redis 成本 **~96ms → ~1ms**；`on-post-tool-use` 端到端 **~150–200ms → ~40ms**。npm/GitHub 调研无现成 shim 可复用（见 `exp/bun-native-redis/FINDINGS.md`），故自写薄 shim。

### Changed
- **`redis` umbrella → `@redis/client`（`331a208`）**：唯一 import 站点（`conn.mjs`）改直接依赖 node-redis 核心子包；umbrella 顶层 eager-require 了 bloom/graph/json/search/time-series（一律不用），`@redis/client.createClient` 与之等价。整株移除 umbrella，冷装 `npm ci` 少装 ~1.4MB。每进程省 ~30–40ms。
- **命令客户端按 runtime 选（`7b0cbc1`）**：`conn.mjs::getRedisClient()` —— bun → 内置 `Bun.RedisClient`（经新 shim `lib/bun-redis-compat/`）；node → `@redis/client`。所有 storage 适配器经此取客户端 → **bun 上钩子（纯命令、零 pub/sub）不加载任何 redis npm 包**。shim 把 RESP3-vs-RESP2 返回形状归一（`hSetNX/hExists/sIsMember/expire`→bool、`exists`→数字、`zRangeWithScores`→`[{value,score}]`、`time()`→Date），适配器零改、双 runtime 等价。
- **keyspace pub/sub 走 `getKeyspaceSubscriber()`（恒 `@redis/client`）**：Bun 原生 pub/sub **不支持模式订阅 `pSubscribe`**，而 pump 需 `room:*:z` 模式订阅；故 keyspace 订阅连接不走 Bun-native，改用 node-redis（仅 server 侧 pump 一次性加载）。pump（`channel-server.impl.mjs`）的 `base.duplicate()` → `await getKeyspaceSubscriber()`（命令仍走 `base`）；`watch.mjs` 不改（只 exact subscribe、Bun 原生支持）。

### Added
- **`lib/bun-redis-compat/`**：自包含、零项目内部依赖（仅 `import 'bun'`）的 **node-redis 兼容 `createClient` over `Bun.RedisClient`**（`1e4f694`）。带 README + package.json + 自有差分测试，**面向未来抽成独立可发布包**（当前 vendored 在 plugin 内、相对 import，符合「拷贝即跑、零安装」部署模型，非 npm workspace）。

**两 runtime 全套绿**（落地时 bun 572、node 562 pass；现 main 叠加同伴 ping-gated beat 后更高——具体总数随测试增减漂移，故此处只记不变量：**node 下恒跳过 8 个 shim 差分用例**——`Bun.RedisClient` 不可用）。`bun test` 让全套 contract 测试**实际跑在 shim 上**＝对 `@redis/client` 的全量忠实性 oracle；`npm run test:node` 守 node 兜底路径。两步均过独立对抗复审（无真 bug；nit：补 `pUnsubscribe`、`time()` 等 node-redis 表面）。与并发同伴 crimson-bear 的 pump rewrite（`ab66774` ping-gated beat）正交共存、seam 完好。

## `query` 时间区间过滤 · 时间标签总是显示全年份（06-25）

> `query` 此前只能按条目（`sender`/`contains`/`unanswered`）与 `#编号`游标翻页，无法按时间检索。新增 `since`/`until` 两个时间轴参数，用**标准时间（ISO 8601）**表达「某日以后」「某几天之间」。配套把时间标签渲染放开为**总是显示全年份**（原仅 1/12 月跨年边界带年份）。

### Added
- **`query(since, until)` 时间区间过滤（`39ba2c3`）**：标准时间 ISO 8601；裸日期按**本地含整日**——`since="2026-06-25"` 取本地当天 `00:00:00`、`until` 取当天 `23:59:59`，**闭区间**；带 `Z`/`±offset` 的完整时间戳按其绝对语义。可与 `sender`/`contains`/游标 AND 叠加。非法时间串 / `since>until` 各报清晰错误。边界解析由新纯函数 `timefmt.parseTimeBound(str,{end})` 提供（零依赖、独立可测；裸日期溢出如 `2026-02-31`/`2026-13-45` 判非法）。

### Changed
- **时间标签总是显示全年份（`39ba2c3`）**：`timefmt` 去掉 `yearNeeded`（原仅 `now` 处 1/12 月才带年份），`list`/`query`/投递/状态统一渲染 `YYYY-MM-DD HH:MM:SS`（含秒、含全年份）。`clockOf`/`timeLabel` 不再需 `nowMs` 入参（旧调用多余实参被忽略、无副作用）。

## `list` 系列 markdown 层级化 · `list_room_members`→`query_room`（含成员存活态）（06-25）

> `list`/`list_rooms`/`query_room`/`query` 的返回从扁平「头：\n- 行」纯文本改为 **markdown 层级**（`##` 顶层标题 + `###` 子区块 + `- ` 列表项 + 行内 `**粗体**`/`` `代码` ``/`_斜体_`），态势概览一眼可扫。同时把只读成员工具 `list_room_members` 更名 `query_room` 并给每个成员标注在线/离线态——填上「`list` 只看在线、看不到房间全员」的缺口。

### Changed
- **`list` 系列 markdown 层级渲染（`23e1b4f` + 文档 `30ee830`）**：四区块（在线同伴/待处理消息/活动资源锁/我的房间）改 `###` 子标题 + 列表项；顶层 `## <标题> · <时间>` 承载 fresh 当前时间锚点。
- **`list_room_members` → `query_room`（`23e1b4f`）**：读房间全员成员集（含离线、非在线过滤），每成员标注在线/离线态（复用 `aliveStateBySid`，与锁/同伴区块同口径）。`allowed-tools` 白名单同步（`plugin-assets` 测试强制其 === handler 键集）。

## 房间写工具合并进 `manage_room` · 「解散」改 open/close 语义（06-25）

> 房间写从两个工具（`manage_room` + `update_room_members`）合并为**单一 `manage_room`**，与 `lock`（4 动作合一）/`list`（吸收 `lock_list`）/`query`（3 渠道）的合并范式一致。同时把误导词「解散」全面更正为 **open/close（关闭/重开）**——`closed` 只禁新发、成员/历史/查询全保留且可逆，本就是「关闭」而非「解散」（不散成员、不删历史；真删只有保留期 GC）。

### Changed
- **`update_room_members` 合并进 `manage_room`**：`manage_room(room, description?, closed?, add?, remove?)` 单一房间写工具；一次调用可组合多项增量（先确保房间存在并应用 description/closed，再按序 add/remove 成员），结果由 `roomManaged` 汇总成一句（如建房+拉人原子完成）。成员-only 调用对不存在的房间自动建房（manage=确保房间处于目标状态）。工具数 9→8。
- **房间「解散」改 open/close 语义**：`closed:true`=关闭（仅禁新发、成员/历史/查询不受影响、可逆），`closed:false`=重开；列表标记「已解散」→「已关闭」、「项目室不可解散」→「项目室不可关闭」、结果文案与代码注释全仓统一。`closed` 参数名保留（技术上即「关闭新消息入口」，是 GitHub issue 式标准词）。

### Removed
- **`update_room_members` 工具**（能力已并入 `manage_room`；`allowed-tools` 白名单与工具注册同步去除）。

## 房间存储 members SET→HASH · `query_room` 折入 `list_rooms` · `manage_room` 强制描述（06-27）

> 收口「房间工具一致性」一轮:① 正向成员存储从纯 SET 升级为 HASH（field=sid → JSON `{join_ts,...}`），为承载 per-成员属性打地基（join_ts 现，role/muted/last_read… 未来）；审计确认旧 SET 只用 5 个非集合代数 op、HASH 是其严格超集。投递游标 `room:cur:<sid>:<rid>`（每条消息原子 CAS 的热路径）**刻意保持独立、不并入成员 HASH**（冷属性 vs 热游标，访问模式相反）。② 撤 `query_room`，功能折进 `list_rooms`（工具 8→7），与 `lock`/`list`/`query` 的合并范式一致。③ `manage_room` 建房强制 `description`，堵死成员-only typo 自动建空房。

### Added
- **成员 record 携带 `join_ts`**：`addMemberWithBaseline` 内单一来源取 `Date.now()`（所有 `addMember` 路径自动带，含创建者自动加入 / `__project__` auto-join）；`memberRecords(rid)` 一次 `HGETALL` 拿全员 sid+join_ts。
- **`list_rooms` 成员选项 `members`**：`none`（默认，只 `成员 在线/总` 计数）/ `online`（只展开在线成员）/ `all`（展开全员含离线，每成员标在线/离线 + 加入时间，**在线优先排序**）；`room=<名>` → 单房全员名册（忽略 as/search，等价旧 `query_room`）。提速:一次 `listFresh` 算 presence + 成员 `HGETALL` + 跨房 `Promise.all`；目录房间过多且展开 → 成本闸只给计数 + 收窄尾注。
- **成员在线/总计数（②）**：`list`/`list_rooms` 房间行显示 `成员 3/5 在线`（复用从 `send-core` 提取到 `room.mjs` 的共享 `roomPresence`，与发送回执 `<online>/<count>` 口径单一来源）。
- **`bun-redis-compat` 补 `hKeys`/`hLen`**（+ 契约测试）：members HASH op 在默认 bun runtime 所需。

### Changed
- **正向 `room:<rid>:members` SET → HASH**：成员 op 1:1 换（`HSETNX`/`HKEYS`/`HLEN`/`HEXISTS`/`HDEL`，`HSETNX`-returns-1 探新增语义同旧 `SADD`）；`addMemberWithBaseline` 单 EVAL 原子性保持。反向 `room:member:<sid>` 仍 SET（纯索引）；watermark 仍独立键。
- **`manage_room` 建房强制 `description`**（缺则抛 `roomNeedsDescription`）：使「描述必填」成真，并堵死「成员-only 调用 typo 自动建空房」footgun。`add` 已在房者不报错、结果标「已在房中」（④.3）。

### Migration
- **`room:<rid>:members` SET→HASH 是类型变更**：进程级一次性守卫 `ensureMembersMigrated` 在首个成员 op 前跑 TYPE-guarded 原子 Lua（幂等、race-safe；旧成员 `join_ts=0`→展示「—」）。WRONGTYPE 不会暴露给消费者。

### Removed
- **`query_room` 工具**（能力折入 `list_rooms({room, members})`；`allowed-tools`/工具注册/文档同步去除，工具数 8→7）。

## 别名接管 `takeover`/`release` · 1 sid:N alias · 版本族谱审计（06-30）

设计见 [`docs/archive/specs/2026-06-25-alias-takeover-design.md`](docs/archive/specs/2026-06-25-alias-takeover-design.md)；机制见 [ARCHITECTURE §6a](docs/ARCHITECTURE.md)。一次研讨 + 两轮三路对抗审查 + 一致性审计定稿，7 阶段 TDD 落地（工具数 7→9）。

### Added
- **`takeover(alias, to, force?)` 工具**：把一个**离线持有**的别名重指到一个**在线**会话（自己或第三方），使未来 `send(to=alias)` 路由到它。**仅重路由、零迁移**——旧消息留老 sid 信箱、`query(as=old_sid)` 读。谓词：持有者 DEAD（默认须过 60s 启动宽限，`force` 越宽限）+ `to` 在线门 + self no-op + 单发不循环 + 非 force 持名上限 4。在线持有者**绝不可夺**（即便 force）。
- **`release(alias)` 工具**：主动让出一个自有别名（讨回的 ONLINE 侧）；version 守卫仅释自有名。
- **1 sid:N alias**：会话除主名外可持多名；`names` 子键 `session:self:<sid>:names`（独立 HASH，field=名→`{acquired_ts, source, by, version}`，`source`∈system/taken/transferred）。
- **`send` 加 `from`**：以自己持有的某个别名发送（仅自有、含接管来的，不可冒充；reply 默认被回复消息的 `.to`、否则主名）。
- **`status` 加 `primary`**：把主名设为自有名（经 `setPrimary` RMW、不抹状态文本）。
- **版本族谱（=历史+审计，持久）**：每别名一条 append-only `aliases:hist:<name>`（在 claim/preempt 同 EVAL 内 RPUSH `{version,sid,ts,by}` + LTRIM 200，`by`=服务器注入发起者 sid）；不随别名/会话 GC 删，与消息 30 天断崖解耦。
- `AliasStore`：`preempt`/`claimIfAbsent` 含族谱、新增 `reaffirm`（不涨版 CAS）/`listHistory`；`SessionStore`：`names` HASH 端口 + `setPrimary`（RMW 保状态）。

### Changed
- **resume 1:N 对账（`registerSession` 重写）**：先 beat 标 ONLINE（防对账窗口被并发 takeover 夺名脑裂），再逐名 version-CAS `reaffirm`——被夺名 HDEL + 写本会话信箱「被夺通知」（只通知本人、不广播）；主名被夺则幸存名转正、全无则补新名（≥1 名不变量）。
- **`send` 在线判定改按持有者 sid**（`aliveStateBySid(toSid)`，非 `onlineAliases` 主名集扫描）→ 被接管名的回执也正确报在线。

### Security
- takeover 授予发起者对该离线别名所有**未来** p2p 私信的重路由+截获（intercept-future，区别于 `query(as=)` 读旧信的 read-past）——信任仓库模型下接受，以版本族谱（`by` + version→sid）审计兜底；`from`/`by` 恒服务器注入真实 sid、不可冒充。

## channel 自检探针：会话静默自知实时接收能力（07-09）

> 对 §10.1「channel 落地不可被动检测」天花板的**正向侧补强**——不追求被动确定性检测（已证不可行），而给运行中的会话一条主动、自证式的正向能力确认。设计见 [`docs/specs/2026-07-09-channel-self-probe-design.md`](docs/specs/2026-07-09-channel-self-probe-design.md)、机制见 [ARCHITECTURE §8.1](docs/ARCHITECTURE.md)。

### Added
- **channel 自检探针**：SessionStart 请求 server 朝本会话发一条纯正向 `<channel>` 自检（`⟦intercom:channel-ready⟧`），让会话静默自知实时接收是否就绪；收到即自证、没收到不推论；不落 store、不改投递路径。
- **触发链（跨进程）**：SessionStart 钩子 `requestSelfProbe(sid)` 落耐久 Redis 标记 `selfprobe:<sid>`（`SET ts EX 3600`，自过期、无 death-GC 项）→ 常驻 `chat` server 在 `armChannelPump` **arm-read 一次 + 搭 2s 轮询兜底**（`makeSelfProbeChecker`）感知 → `pushSelfProbe` 发纯 `notifications/claude/channel` 诊断通知（content `selfProbeReady()`）。
- **poll-only + 进程内去重**：探针**不扩展 `subscribeKeyspace`**（正确性靠 2s 轮询，keyspace 仅延迟优化、刻意未接线）；去重是进程内 `lastProbeTs` 严格 `>` 比较（一会话一 server 进程），防 arm-read 与轮询双发，无需 Redis CAS。
- **正向-only + 诚实边界**：无 SessionStart 上下文注入 → 收不到的会话天然不做负向推断；正向信念 sticky（会话中途不可撤销），「保守默认」保证仅适用 never-received 情形。零投递路径交互（不碰 pump/游标/claim/self-skip、不占 `query`/`list` 未读）。

## 统一 runtime 探测包装 · MCP server 启动自注册兜底（07-10）

> 修复一次真机根因：会话在 intercom 里完全隐身 + 收不到 channel-ready，逐层排除 patch/channel 后定位为**插件钩子层集体瘫痪**——`hooks.json` 四钩子 command 自 `fc8d9a0`（06-17）改用 `${user_config.RUNTIME}`，而 **CC 展开 hooks command 里的 `${user_config.RUNTIME}` 时不回落 userConfig `default`**，未显式设 RUNTIME 时 command 报 `"RUNTIME" isn't set`、四钩子全废（transcript 铁证）。插件重装重置 userConfig 后即触发。机制/设计见 [ARCHITECTURE §6/§14](docs/ARCHITECTURE.md)、[`docs/plan-hook-runtime-and-server-selfregister.md`](docs/plan-hook-runtime-and-server-selfregister.md)。

### Fixed
- **runtime 选择解耦 CC 变量展开**：新增统一包装 `scripts/run.sh`，**hooks 四钩子 + `.mcp.json` mcp server 都经它**选 runtime——`$CC_PLUGIN_RUNTIME` → `$CLAUDE_PLUGIN_OPTION_RUNTIME`（均须**非空 + `command -v` 可解析**才采纳，挡住空串/未展开字面量/无效值，绝不 `exec ""`）→ 探测 `bun` → `node` → `exec`（保 fd0/1/2、PID 不变、透传退出码/env/argv）。**探测是 default 唯一真源、env 是校验过的可选覆盖**。不再裸用 `${user_config.RUNTIME}`。顺带修 **node-only 机器 mcp server 启动**（原 mcp.json default=bun 会挂）。
- **可靠的统一 runtime 覆盖**：`CC_PLUGIN_RUNTIME`（settings.json `env`，hooks 与 mcp 进程都继承，对「CC 是否注入 user_config 到 hook env」免疫）。`.mcp.json` env 段补 `CLAUDE_PLUGIN_OPTION_RUNTIME: ${user_config.RUNTIME}`，让显式设的 RUNTIME 对 mcp 生效。

### Added
- **MCP server 启动自注册兜底（第二道防线）**：`runStdio` connect 后 fire-and-forget `ensureRegisteredAndProbe(sid)`——寿命≈会话、必启动、已注入 sid 的 MCP server **主动确保注册**（`resolveAlias` 先等在途 SessionStart 2s→自愈复用别名、single-flight 去重），再仅当 selfprobe 标记为空才 arm channel-ready（S1 去重）。补上「从不调工具的被动会话 + 钩子挂了」这个原本二触发点（SessionStart 钩子 / 首次需别名工具调用）皆不发生的隐身洞。

### Changed
- **run.sh 做成跨插件共享包装（byte-identical）**：override env 从 `INTERCOM_RUNTIME` 迁为**共享约定 `CC_PLUGIN_RUNTIME`**（一次设定管本仓库所有采纳约定的插件的 hooks+server；per-plugin 细粒度仍走各自 `CLAUDE_PLUGIN_OPTION_RUNTIME`），run.sh 做成完全 plugin-agnostic（通用诊断标签）。同款包装已同步到姊妹插件 **codex-subagent**（原裸 `${user_config.RUNTIME}`、同款 bug）。marketplace 插件自包含、不能引用共享副本，故各带一份**拷贝**；新增 drift 测试断言所有 `plugins/*/scripts/` 包装 byte-identical（改一处忘同步即红）。
- **包装升级 `run.sh`(sh) → `run-js.sh`(bash)**：改用 `bash` + `shopt -s execfail`——`command -v` 命中却 present-but-**unrunnable** 的 runtime（损坏/错架构 ENOEXEC）时,execfail 令失败的 `exec bun` **穿透**到 node 而非杀壳（POSIX sh 无此、会死;实测 sh exit 127 vs bash 落 node），加无入口实参守卫（`exit 0` 防裸 REPL 挂死）+ `set -u`。仓库根 `scripts/canonical-run-js.sh` 为唯一真源,两插件各带 byte-identical 拷贝;`tests/run-js-sync.test.mjs` 比对 canonical（缺失 OR 漂移即红），`tests/run-js.test.mjs` 行为测试覆盖 execfail 穿透 + entry-guard。命名 `run-js.sh` 更达意（选 JS runtime）。

### 已知 / follow-up
- **跨进程双认领（冷启动主路径）已根治（`59e928c`+`ca0cd34`）**：`registerSession` 开头加 redis per-sid 哨兵 `SET register:<sid> <token> NX EX 10`——抢到者挑名注册、没抢到者短等 winner `writeSelf` 后复用其**新**别名（快照 pre 只认 ≠pre 写入），释放用 **fencing-token compare-and-delete**（只删自己 token,防慢 winner 误删下一代哨兵）、EX 兜底崩溃,与同进程 single-flight 正交叠加,杜绝「server 自注册 vs SessionStart 钩子并发各挑一名→会话留 2 合法次名」。`tests/register-sentinel.test.mjs` 并发注册→1 别名（revert 哨兵→2,非空成立）。**残余**：winner 恰在 writeSelf 前崩溃的窄窗口仍有良性双认领。Windows 原生 CC 下 `bash` 包装可用性仍为 backlog（均见 [`docs/deferred-backlog.md`](docs/deferred-backlog.md)）。
