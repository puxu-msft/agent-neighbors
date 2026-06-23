# Neighbors —— 同项目跨会话消息插件 设计文档（v2.1）

> ⚠️ **已归档·时点快照(仅供溯源)。** 这是初版插件设计：file-per-message FS 存储（广播 `broadcast/<ulid>.json` + maildir 私信）、esbuild bundle 分发、`neighbors_*` 工具名、`~/.claude/sessions` PID 注册表发现。
> **现状：部分沿用、大部被取代——**核心概念（跨会话广播/点对点、三钩子事件驱动投递、可读别名、惰性创建、GC、在线发现降级）沿用至今，但**存储已整体迁至 Redis 单后端（FS 后端连同 file-per-message/maildir/游标已删除）、打包从 esbuild bundle 改为无 bundle（npm ci 装进 `${CLAUDE_PLUGIN_DATA}`）、产品改名 `intercom`/server `chat`、工具 `neighbors_*`→去前缀、`read`→`query`、`lib/` 落到 `plugins/intercom/lib/`**。当前实现以 [`ARCHITECTURE.md`](../../ARCHITECTURE.md) 为准，演进史见 [CHANGELOG](../../../CHANGELOG.md)。
> 已被取代的命名/机制：`neighbors_send/list/status/read`、`broadcast/<ulid>.json`+maildir、esbuild bundle、广播游标。

- 状态：设计待评审
- 日期：2026-06-12
- 作者：xp（与 Claude 协作）
- 分发形式：Claude Code Plugin + Plugin Marketplace（单仓库同时承载）

> **版本演进**
> - v1：append-only jsonl + 自维护 roster。
> - v2：改为 **file-per-message**（广播 `broadcast/<ulid>.json` + 游标；私信 maildir `inbox/<别名>/{tmp,new,cur}` + new→cur 标记已读）；目录式 roster + SessionEnd。
> - **v2.1（本版）**：① neighbors 目录按 **git 仓库锚定**（同 repo 子目录/worktree 共享）；② 活跃发现改为**直接读 `~/.claude/sessions/<pid>.json` 进程注册表**（pid 验活 + 作用域过滤），**取消自维护 roster 与 SessionEnd 钩子**（liveness 即进程真值，无僵尸）。用户已确认充分利用该注册表、可接受其跨版本脆弱性。两处核心算法均经临时真实环境实测通过。

---

## 1. 背景与目标

### 1.1 问题

同一项目下常并行多个 Claude Code 会话（多终端 / 多标签 / 多 worktree），彼此隔离无法协作。诉求：同步进展/约定；多会话**无人值守**互相协作；既能"私聊"特定会话（点对点），也能"群发"（广播）。

### 1.2 目标

1. 项目级、跨会话消息通道，基于共享 ~~`.claude/neighbors/` 目录~~（现：Redis 单后端，键前缀 `intercom:{<ns>}:`；FS 目录已删）。
2. **广播**与**点对点**两种模式平级。
3. 消息投递**事件驱动、自主**：收件会话在其会话进行过程中（不依赖用户输入）随时收到；支持无人值守协作。
4. 会话可被**寻址**：每会话有可读别名；活跃发现基于平台进程注册表。
5. 标准 Claude Code 插件 + marketplace 分发。
6. 每会话可随时更新"正在做什么"的任务简述，供其他会话查看。

### 1.3 非目标

- 不跨机器；作用域 = 同一 neighbors 目录（见 §3.1：git repo 锚定到 repo 级，非 repo 锚定到项目目录）。
- 不做加密、鉴权、ACL（同作用域会话彼此信任）。
- 不做长期归档/检索/UI 面板。
- 不做分布式一次性投递保证；本地"幂等、不重复"语义。
- 不实现人工命名会话（自动别名）。
- **不追求对 Claude Code 内部格式（`~/.claude/sessions`）的强跨版本兼容**：用户接受平台升级可能短暂破坏发现功能、待插件跟进（见 §11）。

### 1.4 关键设计决策（已确认）

| 决策点 | 选择 | 来源 |
|--------|------|------|
| 寻址模型 | 广播 + 点对点平级 | 用户 |
| 投递时机 | 事件驱动、自主 | 用户 |
| 投递机制 | PostToolUse 注入 + Stop 钩子 block 续跑 | 平台推导 |
| 发送方式 | MCP 工具 | 用户 |
| 续跑终止 | 以"是否存在他人未读"为唯一收敛点，**忽略 stop_hook_active 作为上限** | 审计 H1 + 用户"无上限" |
| 抑制无意义往返 | 注入文案提醒"无需行动则勿回复" | 用户 |
| 会话状态简述 | `status/<别名>.json`，list 呈现 | 用户 |
| 别名 | 自动 `形容词-动物`；作对外地址，session-id 作内部主键 | 用户 |
| 实现语言 | Node.js（ESM）；MCP 依赖 `@modelcontextprotocol/sdk`+`zod`，其余零依赖 | 默认 |
| 存储模型 | ~~file-per-message：广播 `broadcast/<ulid>.json`；私信 maildir~~（现：Redis 单后端，FS 后端已删） | v2 |
| 广播读跟踪 | 每会话 ULID 游标，commit 单调推进 | v2 + 审计 |
| 私信读跟踪 | maildir `new→cur` 移动标记已读 | 用户（v2） |
| **neighbors 目录锚定** | git repo：从 git root 向 startDir 找首个含 `.claude` 的目录（无则 git root）；非 repo：CLAUDE_PROJECT_DIR | 用户（v2.1） |
| **活跃发现** | 读 `~/.claude/sessions/<pid>.json` 注册表（pid 验活 + 同作用域过滤）映射 sid→别名经 `.self`；**取消自维护 roster 与 SessionEnd** | 用户（v2.1） |
| 写并发 | 原子建文件（tmp+rename）+ 删除，无 append/锁 | v2 |

### 1.5 审计与验证记录

- claude-code-guide：核实钩子字段、MCP 无 session_id、插件/marketplace 结构、`~/.claude/sessions` 进程注册表（pid→sessionId→cwd，未文档化、带版本号）。
- ecc:architect：ULID 游标（C1）、删除 ppid（H2/M1）、stop_hook_active 语义（H1）。
- ecc:code-reviewer（轮次1/2）：`node --test` 用法、MCP SDK API 验证、别名兜底、截断安全、游标单调性、比较器。
- **实测验证（v2.1）**：git 锚定 5 场景、PID 注册表发现+作用域+验活，均在临时真实 git 仓库/伪造注册表下 PASS。

---

## 2. 平台事实核查

> claude-code-guide 对照 2026-06-09 文档 + 本机实测。

1. **SessionStart 钩子** stdin：`session_id`、`cwd`、`source`、`model`；经 `hookSpecificOutput.additionalContext`（`hookEventName:"SessionStart"`）或 stdout 注入。
2. **PostToolUse 钩子** stdin：`session_id`、`tool_name`、`tool_input`、`tool_response`、`cwd`；经 `additionalContext` 注入；不能阻断工具。
3. **Stop 钩子** stdin：`session_id`、`stop_hook_active`；顶层 `{"decision":"block","reason":"..."}` 续跑。
4. **MCP 服务器不接收 session_id**；可读 `CLAUDE_PROJECT_DIR` 等（`.mcp.json` 变量替换并注入子进程环境）。身份靠 Claude 携带 `from`（§6）。
5. **环境变量**：`CLAUDE_PROJECT_DIR`、`CLAUDE_PLUGIN_ROOT`、`CLAUDE_PLUGIN_DATA`、`CLAUDE_CONFIG_DIR`（重定位 `~/.claude`）。
6. **进程注册表 `~/.claude/sessions/<pid>.json`**（未文档化，带 `version` 字段）：每个运行中的 claude 进程一份，含 `{pid, sessionId, cwd, ...}`。是区分"活跃 vs 已结束"的唯一可靠来源。`~/.claude` 受 `CLAUDE_CONFIG_DIR` 重定位。
7. **会话 id 稳定性**：resume/clear/compact 不变；仅 fork 新生。
8. **transcript**：`~/.claude/projects/<编码cwd>/<sid>.jsonl`（本设计未使用，活跃发现已由注册表覆盖）。
9. **插件结构**：`.claude-plugin/plugin.json`（`name` 必填）+ `marketplace.json`（仓库根）；组件目录与 `.mcp.json` 在插件根；`hooks/hooks.json`；`${CLAUDE_PLUGIN_ROOT}` 需引号。`plugin.json` 必须显式 `version`。

---

## 3. 系统架构总览

```
   外部（Claude Code 内部，只读）                项目作用域（neighbors 锚定目录）
   ~/.claude/sessions/<pid>.json   ──┐          <锚>/.claude/neighbors/
     {pid,sessionId,cwd,...}         │ 活跃发现   ├── broadcast/{.tmp/, <ulid>.json}   广播
   (受 CLAUDE_CONFIG_DIR 重定位)     │ +验活     ├── inbox/<别名>/{tmp,new,cur}/<ulid>.json  私信(maildir)
                                     └────────►  ├── status/<别名>.json               任务简述
                                                 ├── .self/<sid>.json                 sid→别名
                                                 └── .cursors/<sid>.json              广播游标
        ┌──────────────────────────┐      ┌──────────────────────────┐
        │  会话 A (amber-fox)        │      │  会话 B (jade-owl)         │
        │ Hooks: SessionStart 注入   │      │ Hooks: ...                │
        │  PostToolUse 投递          │      │                           │
        │  Stop 有未读则 block       │      │                           │
        │ MCP: send/list/status/read│      │ MCP: ...                  │
        └──────────────────────────┘      └──────────────────────────┘
```

- **数据面**：neighbors 目录下的文件（消息/状态/自述/游标），原子建文件 + rename + 删除。
- **发现面**：`~/.claude/sessions` 进程注册表（活跃真值）+ `.self`（sid→别名映射）。无自维护 roster。
- **发送面**：MCP 服务器；**接收面**：三钩子（SessionStart / PostToolUse / Stop）。

### 3.1 neighbors 目录解析（作用域锚定）

`startDir = NEIGHBORS_PROJECT_DIR（MCP）| CLAUDE_PROJECT_DIR（钩子）| cwd`。

- 若 `git -C startDir rev-parse --show-toplevel` 成功得 `gitRoot`：从 `gitRoot` 沿路径向 `startDir` 逐级查找，**取第一个（最靠近 gitRoot）含 `.claude` 子目录的目录**为锚；若一路无现成 `.claude`，锚定到 `gitRoot`。neighbors 目录 = `<锚>/.claude/neighbors`。
  - 效果：同一 repo 内任意子目录启动的会话解析到同一 repo 级 neighbors 目录 → 跨子目录/跨 worktree（当 `.claude` 在公共根时）互为邻居。
- 否则（非 git）：`<startDir>/.claude/neighbors`。
- 实现：`lib/paths.mjs` 提供 `neighborsDirFor(startDir)` 核心 + `neighborsDir()` 包装（用 env 推导 startDir），按 startDir **记忆化**（每进程最多一次 `git` 调用）；`NEIGHBORS_DIR` 环境变量若已设置则直接采用（留作 CLAUDE_ENV_FILE 缓存口，§12）。
- 一致性：钩子与 MCP 都以 `CLAUDE_PROJECT_DIR`（=`NEIGHBORS_PROJECT_DIR`）为 startDir，解析一致。
- **两个会话互为邻居** 的精确定义：`neighborsDirFor(各自 cwd)` 相等。活跃发现据此过滤（§4.3）。

---

## 4. 数据模型

### 4.1 会话身份与别名

每会话 SessionStart 分配 `形容词-动物` 别名（如 `amber-fox`），以**当前活跃别名**去重（碰撞加序号）。别名是对外地址；`session_id` 仅作内部主键（`.self`/游标文件命名）。

### 4.2 消息文件（`broadcast/<ulid>.json`、`inbox/<别名>/new|cur/<ulid>.json`）

文件名即 `<id>.json`（id 为 ULID，按文件名字典序即时间序）。ULID 在**同一进程内单调**（同毫秒自增随机分量），故同一会话连续快速发送的消息保证按发送顺序投递；跨进程同毫秒回退到时间前缀+随机，不保证全局序（可接受，符合 §11）。内容：

```json
{"id":"01JZ...","ts":"2026-06-12T08:01:02.345Z","from":"amber-fox","to":"broadcast","body":"...","reply_to":null}
```

写入：先写 `<channel>/tmp/<ulid>.json`（广播为 `broadcast/.tmp/`），`rename` 到目标目录（出现即完整）。无 append/锁/行长上限。

### 4.3 活跃会话发现（替代自维护 roster）

不再维护 `roster/`。活跃邻居由以下推导：

1. `activeSessions()`：读 `${CLAUDE_CONFIG_DIR||~/.claude}/sessions/*.json`，解析 `{pid, sessionId, cwd}`，以 `process.kill(pid,0)` 验活（EPERM 视为存活）。
2. `onlineAliases()`：对每条活跃记录，若 `neighborsDirFor(记录.cwd) === neighborsDir()`（同作用域）且 `.self/<sid>.json` 存在 → 取其 `alias`。返回别名集合（含 sid、加入时间）。

特性：liveness = 进程真值，无僵尸；崩溃自动消失（pid 不再存活）。容错：注册表目录缺失/记录损坏/格式漂移 → 该条跳过，最坏"发现不到邻居"（用户可接受，§11）。

### 4.4 身份自述（`.self/<session_id>.json`）

```json
{"alias":"amber-fox","session_id":"<sid>","ts":"..."}
```

由 SessionStart 写。提供 `session_id → alias` 映射：钩子有 sid（投递、显示）、发现层把活跃 sid 映射为别名。不含 pid（无 ppid 回退）。

### 4.5 广播读游标（`.cursors/<session_id>.json`）

```json
{"broadcast":"01JZ..."}
```

仅广播需游标（多读者，无单一已读态）。投递：`listMessages(broadcast/)` → 取 `id>游标` 且 `from!=自己` → 注入 → 游标置 `max(本批最大, 当前持久值)` **单调推进**（防并发回退重投）。私信不用游标（§4.6）。

### 4.6 私信 maildir（`inbox/<别名>/{tmp,new,cur}/`）

私信单一消费者，用文件位置表达已读：发送方写 `tmp/<ulid>.json` 后 `rename` 进 `new/`（未读）；收件会话投递时读 `new/` → 注入 → 逐个 `rename` 进 `cur/`（已读）。未读 = `readdir(new/)`（O(未读)）；`cur/` 留存历史供 `neighbors_read`。选"移动"而非"后缀改名"：列 `new/` 只扫未读。幂等：两路投递重复 `rename` 时一成一 ENOENT 跳过，最坏重复注入一次，绝不丢。

### 4.7 会话状态简述（`status/<别名>.json`，原子覆盖）

```json
{"alias":"amber-fox","text":"正在实现 src/auth.ts 的登录流程","ts":"..."}
```

按别名命名（MCP 用 `from` 更新）。原子覆盖只存最新。`neighbors_list` 联 `onlineAliases()` 呈现每个活跃邻居的状态。SessionStart 以初始文案创建。

---

## 5. 组件详细设计

### 5.1 SessionStart 钩子

stdin（`session_id`、`source`）。流程：
1. `ensureDirs()`（建 broadcast/.tmp、status、.self、.cursors）。
2. `alias = readSelf(sid)?.alias`。若有（resume/clear/compact 重入）→ 复用，`ensureInbox(alias)`，**保留既有游标**。
3. 若无（首次）→ `generateAlias(onlineAliases().map(别名))`、`writeSelf`、`ensureInbox`、`setStatus(初始)`、`writeCursor(broadcast=maxId(broadcast/))`（只收加入后广播）。
4. 经 `additionalContext` 注入身份与用法（工具说明 + "无需行动则勿回复"）。

无 rosterJoin —— 上线由进程注册表体现，本会话的注册表项由 Claude Code 自身维护。

### 5.2 PostToolUse 钩子

stdin（`session_id`）。`aliasForSession(sid)`；无则退出。`collectUnread(sid,alias)` → `{messages, commit}`（广播 `id>游标` 且非自己 + 私信 `new/` 非自己，按 id 排序）。有消息 → `commit()`（单调推进游标 + 私信 new→cur）+ 经 `additionalContext` 注入 `formatMessages`（附自律提醒）。无则退出。

### 5.3 Stop 钩子

stdin（`session_id`、`stop_hook_active`）。`collectUnread`；**有消息** → `commit()` + 顶层 `{"decision":"block","reason": formatMessages + "若需行动则处理，无需回应则可直接结束，不要为了回复而回复。"}`；**无消息** → 放行。

循环语义：**以"是否存在他人未读"为唯一续跑判据，忽略 stop_hook_active 作为上限**（兑现无人值守续跑）。未读只统计他人消息，单会话无法自造未读，无单边自旋；ping-pong 风险已接受（§11），靠自律文案 + Esc 缓解。该选择同时修复"续跑期间到达消息被丢弃"。

### 5.4 MCP 服务器（`neighbors`）

stdio，依赖 `@modelcontextprotocol/sdk`。工具：
- **`neighbors_send({from,to,body,reply_to?})`**：生成 `id`/`ts`。`to=="broadcast"` → 写 `broadcast/<ulid>.json`；否则校验 `to` 在 `onlineAliases()` 中（活跃）后 `ensureInbox(to)` 并写 `inbox/<to>/new/<ulid>.json`（经其 tmp）。`from` 必填，缺失即明确报错（§6）。
- **`neighbors_list()`**：`onlineAliases()` 联 `status/<别名>.json` 呈现别名 + 任务简述（Claude 用自身别名过滤掉自己）。
- **`neighbors_status({from,text})`**：原子覆盖写 `status/<from>.json`。
- **`neighbors_read({as?,channel?,limit?})`**：查看广播 + 自己 `inbox/<as>/new+cur` 最近消息，**不移动、不推进游标**。

---

## 6. 身份传播

约束：MCP 拿不到 session_id（§2.4）。**唯一路径——Claude 携带身份**：SessionStart 注入别名，`neighbors_send`/`neighbors_status` 的 `from` 必填。删除 ppid 回退（与信任模型矛盾、平台不可靠、误投风险）。已接受限制：`from` 依赖 Claude 长程后正确回填；漏填则服务器明确报错由 Claude 重填。

---

## 7. 并发、原子性与一致性

### 7.1 原子写
所有写入 = 写临时文件 → `fs.renameSync` 原子替换。无 append/PIPE_BUF/锁/行长上限。临时文件与目标同目录/文件系统（私信 tmp 在 `inbox/<别名>/tmp/`，广播 tmp 在 `broadcast/.tmp/`，JSON 覆盖用 `<file>.tmp.<pid>` 同目录）。

### 7.2 读跟踪与幂等
- 广播：ULID 游标，`commit` 取 `max` 单调推进，幂等。
- 私信：maildir `new→cur` 移动，重复 ENOENT 跳过，幂等。
- 两路投递（PostToolUse/Stop）最坏重复注入一次，绝不丢/乱序。

### 7.3 故障与陈旧状态
- 活跃发现 = 进程注册表 + pid 验活 → **无僵尸**（崩溃进程自动不再存活）。注册表记录损坏/格式漂移 → 跳过该条；整目录读不到 → 退化为"无邻居"（可接受，§11）。
- 半写文件：tmp+rename 杜绝；`readdir` 单文件解析失败跳过。
- 目录增长：`broadcast/` 与 `inbox/<别名>/cur/` 长期累积。**已实现惰性 GC（`lib/gc.mjs`，SessionStart best-effort 触发）**：广播按"所有活跃会话游标最小值"水位线删除全员已读消息（任一活跃会话游标为 null 或无活跃会话则不删，绝不丢未读）；`cur/` 按 mtime 保留期（默认 7 天）清理。**残留行为**：一个进程已死、后又 `--resume` 的会话，可能错过它离线期间被 GC 的广播（广播是最终一致的多消费者通道，可接受）；**私信永不丢**——`gcInboxCur` 只清 `cur/`（已读），从不碰 `new/`（未读）。
- `.self`/`status`/`inbox` 在会话结束后残留（不再有 SessionEnd 清理）→ 不显示于 `neighbors_list`（pid 不活），无害；其深度清理仍留待 §12。

### 7.4 Windows/WSL
`rename` 跨平台较可靠，但仍要求 neighbors 目录位于 Linux 原生文件系统（WSL 勿置 `/mnt/c`）。注册表 `~/.claude/sessions` 与 `kill(pid,0)` 同理需本机 Linux 语义。写入 README。

---

## 8. 仓库与打包结构

```
neighbors/
├── package.json
├── .claude-plugin/{plugin.json, marketplace.json}
├── hooks/hooks.json                    # SessionStart / PostToolUse / Stop（三钩子）
├── .mcp.json
├── scripts/
│   ├── on-session-start.mjs
│   ├── on-post-tool-use.mjs
│   ├── on-stop.mjs
│   └── lib/
│       ├── ulid.mjs
│       ├── paths.mjs                   # neighborsDir/neighborsDirFor(git 锚定) + ensureDirs/ensureInbox + 各路径
│       ├── store.mjs                   # writeMessage/listMessages/moveMessage/atomicWriteJson/readJson/maxId
│       ├── cursor.mjs                  # 广播游标
│       ├── aliases.mjs                 # 词表
│       ├── identity.mjs                # generateAlias / self 读写 / aliasForSession
│       ├── sessions.mjs                # claudeConfigDir / activeSessions(pid 验活) / onlineAliases(作用域过滤+映射)
│       ├── status.mjs                  # setStatus/getStatus/listWithStatus
│       └── deliver.mjs                 # collectUnread→{messages,commit} / formatMessages
├── mcp/neighbors-server.mjs
├── tests/
└── README.md
```

无 `on-session-end.mjs`、无 `roster` 相关。`hooks.json` 三钩子；`.mcp.json` 经 `env.NEIGHBORS_PROJECT_DIR=${CLAUDE_PROJECT_DIR}` 注入。

---

## 9. 端到端流程示例

1. A 启动 → 注册表自动有 A 进程项；SessionStart 写 `.self`、别名 `amber-fox`、广播游标=当前最大、注入身份。
2. B 启动 → `jade-owl`。
3. A `neighbors_list` → 读注册表得活跃同作用域会话（含 B），映射别名 + 状态。
4. A `neighbors_send({from:"amber-fox",to:"jade-owl",body:"请审查"})` → 校验 jade-owl 活跃 → 写 `inbox/jade-owl/new/<id>.json`。
5. B 某次工具调用后 PostToolUse 读 `new/` → 注入 → 移入 `cur/`，B 审查。
6. B 回信；A 欲停止 → Stop 见 `inbox/amber-fox/new/` 有文件 → block 注入 → 移入 cur，A 续修。
7. 双方无新消息 → 各自 Stop 放行停止。
8. 会话进程退出 → 注册表项消失 → 自动从 `neighbors_list` 中下线（无需 SessionEnd）。

---

## 10. 测试策略

- **单元（lib）**：ulid；paths（`neighborsDirFor` git 锚定 5 场景 + ensureDirs/ensureInbox）；store（原子写/列目录/move/maxId/readJson）；cursor；identity（别名生成去重、self）；sessions（伪造注册表 + pid 验活 + 作用域过滤 → onlineAliases）；status（覆盖 + list 联表）；deliver（广播游标 + 私信 new→cur、单调游标、formatMessages 提醒）。
- **组件（钩子）**：构造 stdin 驱动三钩子，断言 stdout/exit 与副作用（.self/游标/状态写入、new→cur 移动、Stop 的 decision:block）。
- **集成（双会话）**：经伪造注册表登记两会话 → A 广播 / A 私信 B / B 回信 / Stop 续跑 / 平静停止，断言投递正确不重复收敛。
- **幂等/竞态**：重复投递幂等、不丢不乱序；resume 保留广播游标。
- **并发**：多进程并发写广播目录 → 文件数正确、无半写、id 唯一。
- 覆盖率 ≥ 80%（测试经 `CLAUDE_CONFIG_DIR` 指向临时目录伪造注册表，`pid=process.pid` 表活、大数 pid 表死）。

---

## 11. 风险与权衡

| 风险 | 说明 | 缓解 |
|------|------|------|
| ping-pong 烧 token | block 无上限 | 仅他人未读才 block，平静即收敛；自律文案；Esc；未来可选上限 |
| MCP 无 session_id | 服务器不知自己是谁 | Claude 携带 `from`（必填），漏填报错 |
| **注册表跨版本脆弱** | `~/.claude/sessions` 未文档化、带版本号，平台升级可能改格式 | 用户接受；防御式解析（坏记录跳过），最坏退化为"发现不到邻居"，待插件跟进；不影响消息收发本身（收发只依赖 neighbors 目录文件） |
| 目录增长 | broadcast/ 与 inbox cur/ 累积 | **已实现 GC**：广播水位线（全员已读才删，绝不丢未读）+ cur/ 按 7 天保留期；SessionStart 惰性触发 |
| 残留 .self/status/inbox | 无 SessionEnd 清理 | 不显示于 list（pid 不活），无害；深度清理留待 §12 |
| 跨平台 | WSL/跨界路径、kill(pid,0) 语义 | 要求 Linux fs，写入 README |
| 历史淹没新会话 | 新会话补历史 | 广播游标置当前最大；新别名 inbox 天然空；resume 保留游标 |

> 注意：消息**收发**完全基于 neighbors 目录文件，不依赖注册表；注册表仅用于"谁在线/可投递"的发现。即便注册表失效，已知别名间的 p2p 仍可投递（只是 `neighbors_send` 的在线校验会拒绝），广播不受影响。

---

## 12. 后续可选增强（不在首版）

- `userConfig`：续跑上限、是否回显自己广播、节流间隔。
- 用 `CLAUDE_ENV_FILE` 在 SessionStart 缓存 `NEIGHBORS_DIR`，免去热钩子每进程一次 git 调用。
- 目录 GC 深化：清死会话的 `.self/status/inbox`（注意与 resume 的取舍）；广播 GC 增加按时间的保留下限，使离线后短期内 resume 的会话仍能拿到广播。（广播水位线 GC 与 `cur/` 保留期**已实现**，见 §7.3。）
- `/neighbors` 斜杠命令；以 skill 提供用法；已读回执、@提及。
