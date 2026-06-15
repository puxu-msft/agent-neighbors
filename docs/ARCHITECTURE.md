# Neighbors 架构（当前实现）

> 本文是**当前实现**的单一权威说明。`docs/archive/` 下的设计/计划是逐特性的**时点快照**（含已被取代的命名与方案），仅供溯源；与本文冲突时以本文为准。

## 1. 目标

让**同一仓库内并发运行的多个 Claude Code 会话**互相发消息（广播 + 点对点），并在会话**进行中自主投递**——无需用户转述。典型用途：多智能体并行改同一代码库时认领/避让编辑区段、交接、请求审查。

## 2. 总体结构

```
会话 A ──(MCP 工具 send)──▶  <锚>/.claude/neighbors/  ◀──(钩子读取并注入)── 会话 B
                              broadcast/ inbox/ status/ .self/ .cursors/
在线发现：~/.claude/sessions/<pid>.json（进程注册表，pid 验活）
```

- **写**：会话通过 MCP 工具 `send`/`status` 写入 neighbors 目录文件。
- **读/投递**：收件会话的**钩子**在 SessionStart/PostToolUse/Stop 时读未读消息并注入其上下文。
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
| `.self/<sid>.json` | sid→别名 映射 | SessionStart 登记，可达性来源 |
| `.cursors/<sid>.json` | 该会话广播已读水位 | 广播按游标推进；`.cont.json` 为续跑链计数 |

- **原子写**：先写 `tmp/` 再 `rename` 进目标目录（同卷原子）。
- **消息体**：`{ id(ULID), ts(ISO), from, to, body, reply_to }`。`body` 默认不限长度，可设 `MESSAGE_MAX_CHARS` 上限（§9，默认 0=不限，信任）。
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
| `send` | 发消息 | `to`=`"broadcast"` 或别名；`from` 必填；`reply_to` 可填对方消息 `#编号` 表线程；body 默认不限（可设 `MESSAGE_MAX_CHARS`）；广播受 `BROADCAST_MIN_INTERVAL` 限频 |
| `list` | 列在线邻居 | 每条附状态**相对·绝对双时间**（`5 分钟前·06-15 14:32`）+ 顶部"当前时间"锚点；注册表疑似失效时给降级提示 |
| `status` | 更新自身任务简述 | 原子覆盖；建议任务转向/完成时诚实更新 |
| `read` | 手动看广播+自己信箱历史 | 每条标 `#编号`、相对·绝对时间、`↩#回复号` + 顶部"当前时间"锚点；**不移动、不推进游标** |

- **线程化**：`read`/投递的每条消息前缀 `#xxxxxx`（ULID 末 6 位，`shortRef`）；有 `reply_to` 则显示 `↩#xxxxxx`。短号在同一视图内可对照（不解析父消息内容）。
- **时间信息**：消息（`ts`+ULID）与状态（`ts`）内部均带时间；对外 `list`/`read`/投递统一用 `timefmt.mjs` 渲染"相对·绝对"双时间，并各带一个 fresh 的"当前时间"锚点（取渲染时 `Date.now()`，不陈旧）；SessionStart 注入会话启动时间。

## 7. 钩子与投递（`scripts/on-*.mjs`、`deliver.mjs`、`hooks/hooks.json`）

- **SessionStart**：登记 `.self`（resume 刷新 mtime）、按需建广播游标、惰性 GC、注入身份文案（含别名、工具引导、**诚实维护状态**、自律提醒）。
- **PostToolUse**：`collectUnread` → 有未读则注入并 `commit`（推进广播游标 + 私信 `new→cur`）。
- **Stop**：无未读 → 放行并重置续跑链；有未读 → 投递并 `block` 续跑（注入消息 + 自律提醒）；受 `CONTINUATION_CAP` 约束（达上限则停下交还用户，未读留待下次活动投递，不丢）。
- **投递语义**：事件驱动；广播按 per-会话游标、私信按 maildir 移动；`rename` 幂等（重复投递最坏重复注入一次，绝不丢）。空闲（纯等用户）会话要到下次活动才收到——已知延迟权衡。

## 8. 垃圾回收（`scripts/lib/gc.mjs`，SessionStart 时 best-effort）

- **广播水位线**：所有活跃会话都已读的旧广播被清（绝不删未读）。
- **私信 `cur/`**：已读私信按 7 天保留期清理；未读（`new/`）永不清。
- **死会话**：进程已死且逾 30 天无任何启动 → 清其残留 `.self`/游标/状态/信箱；活会话、当前会话、近期会话、被复用别名均受保护。

## 9. 配置（`scripts/lib/config.mjs`；`plugin.json` userConfig + `.mcp.json` 转发）

**约定：项目默认信任 AI Agent，所有数值型限制默认 `0 = 不限/关闭`，均为 opt-in。** 数值项统一经 `config.mjs` 的 `intOption(key, def)` 防御式解析（空/非法/负 → 默认）。

| 键 | 类型 | 默认 | 作用 |
|---|---|---|---|
| `CONTINUATION_CAP` | number | `0`=不限 | Stop 无人介入时连续自动续跑上限；N>0 则每 N 跳停下交还用户，防 ping-pong |
| `SCOPE` | string | `worktree` | `repo` 让同仓库所有 worktree 共享一个 neighbors 空间 |
| `BROADCAST_MIN_INTERVAL` | number 秒 | `0`=不限 | 同一会话两次广播的最小间隔；过频被拒（提示等待），点对点不受限 |
| `MESSAGE_MAX_CHARS` | number | `0`=不限 | 单条消息 body 字符上限；N>0 时超长被拒（防注入膨胀） |
| `STATUS_MAX_CHARS` | number | `0`=不限 | 状态 text 字符上限（注入每个邻居 list）；N>0 时超长被拒 |

- 机制：userConfig 经 `CLAUDE_PLUGIN_OPTION_<KEY>` 环境变量到达钩子（继承）与 MCP（`.mcp.json` 的 `${user_config.KEY}` 显式转发——`SCOPE`/`BROADCAST_MIN_INTERVAL`/`MESSAGE_MAX_CHARS`/`STATUS_MAX_CHARS` 在 MCP 内生效故转发；`CONTINUATION_CAP` 仅钩子用，靠继承）。解析**防御式**：空/非法/越界 → 安全默认。

## 10. 打包与版本

- MCP 服务器打包为自包含单文件 `mcp/neighbors-server.bundle.mjs`（esbuild 内联 SDK/zod/lib）→ 运行时**零依赖**，无需 `npm install`。改 `mcp/*.mjs` 或 `scripts/lib/*` 后须 `npm run build` 重建并提交；`tests/bundle-freshness.test.mjs` + CI 守护一致性。
- **版本**：`plugin.json`/`marketplace.json` 不写 `version` → Claude Code 以 **commit SHA** 当版本，每次提交即新版本（详见根 README「版本与更新」）。

## 11. 约束与非目标

- `.claude/neighbors/` 与 `~/.claude/sessions/` 须在 Linux 原生文件系统（WSL 勿放 `/mnt/c`）——依赖 `rename` 原子性与 `process.kill` 验活。
- **信任模型**：同一用户、同一项目、协作（非对抗）。`from`/别名自报、可伪造；限频等是协作自律，非安全边界。
- **在线发现脆弱**：依赖未文档化的 `~/.claude/sessions` 格式；平台升级可能失效（§5 给显式降级），但收发不受影响。
- **空闲投递延迟**：见 §7。
