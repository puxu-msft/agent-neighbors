# Neighbors P2 设计：跨 worktree 作用域（opt-in SCOPE）

> ⚠️ **已归档·时点快照(仅供溯源)。** 当时定了 opt-in `SCOPE`：默认 `worktree`（按工作树锚定），`repo`（opt-in）让同 git 仓库所有 worktree 共享一个空间。
> **现状：概念沿用、默认已反转——**`SCOPE` 旋钮与 repo/worktree 两作用域语义沿用至今，但 **`SCOPE` 默认已从 `worktree` 翻转为 `repo`**（现 `repo` 为默认跨机协作主路径、`worktree` 改为 opt-in 隔离；见 ARCHITECTURE §4/§13）——故本文通篇「默认 worktree、repo 纯 opt-in」的论断已颠倒。此外 FS 路径细节（`.claude/neighbors/`→Redis namespace=git 根提交哈希）、`neighbors-server.bundle.mjs`+`npm run build`（已无 bundle）、产品名（`neighbors`→`intercom`）均被取代。当前实现以 [`ARCHITECTURE.md`](../../ARCHITECTURE.md) 为准，演进史见 [CHANGELOG](../../../CHANGELOG.md)。
> 已被取代的命名/机制：默认 `SCOPE=worktree`（现 `repo`）、`neighborsScope`/`neighborsDirFor`（现 `intercom*`）、bundle 重建。

- 状态：设计待评审
- 日期：2026-06-13
- 关联：主设计 `2026-06-12-neighbors-design.md` §3.1（作用域锚定）、`config.mjs`（userConfig）

## 1. 目标

让同一 git 仓库的多个 **worktree** 中的会话可选地**互为邻居**。

现状：`neighborsDirFor` 用 `git rev-parse --show-toplevel`（**工作树**根）锚定 → 两个 worktree 的 toplevel 不同 → 不同 neighbors 目录 → **不互通**。这对"用 worktree 并行开发同一 repo"的场景不便。

**opt-in** `SCOPE`：
- ~~`"worktree"`（**默认**，现行为）：按当前工作树/目录锚定。~~（现：`worktree` 为 opt-in 隔离，非默认。）
- ~~`"repo"`：锚定到 git 仓库公共根（`git rev-parse --git-common-dir` 的父目录）→ 同 repo 所有 worktree 共享一个 neighbors 空间。~~（现：`repo` 为**默认**，跨机协作主路径。）

默认不变，纯加项。

## 2. 平台事实（已实测验证）

- `git -C <dir> rev-parse --path-format=absolute --git-common-dir`：
  - 主检出 → `<repo>/.git`；linked worktree → **主仓库的** `<repo>/.git`。
  - 其父目录（`dirname`）= 主仓库根；主检出与所有 worktree **一致**。
- **userConfig 值如何到达 MCP（实测，纠正评审 CRITICAL-1 前提）**：本会话直接读运行中 MCP 子进程 `/proc/<pid>/environ` 证实——`.mcp.json` 的 `env` 块是**合并**而非替换：MCP 子进程同时含**继承的** `CLAUDE_PLUGIN_ROOT`/`CLAUDE_PLUGIN_DATA`（不在 `.mcp.json` 里）与显式的 `NEIGHBORS_PROJECT_DIR`。故 `CLAUDE_PLUGIN_*` 家族确实到达 MCP 子进程（与官方 guide"导出给 MCP/LSP 子进程"一致）。
- **但 SCOPE 影响路径解析、跨 hook+MCP 必须一致**，故额外用 `.mcp.json` 的 `${user_config.SCOPE}` 文档化替换**显式转发**，使 MCP 无论继承与否都拿到，杜绝 split-brain（§3.6）。UPPER_SNAKE key `SCOPE`，值大小写不敏感解析。

## 3. 设计

### 3.1 plugin.json 增 `userConfig.SCOPE`

```json
"SCOPE": {
  "type": "string",
  "title": "作用域 (Scope)",
  "description": "neighbors 作用域：\"worktree\"（默认，按当前工作树/目录锚定）或 \"repo\"（同一 git 仓库的所有 worktree 共享一个 neighbors 空间）。",
  "default": "worktree"
}
```
（`type` 无 enum；脚本侧解析 `"repo"` 特判，其余皆按 `worktree`。）

### 3.2 解析 `scripts/lib/config.mjs`

```javascript
export function neighborsScope() {
  return (process.env.CLAUDE_PLUGIN_OPTION_SCOPE ?? '').trim().toLowerCase() === 'repo' ? 'repo' : 'worktree'
}
```
防御式：未设/空/未知 → `worktree`（= 现行为，安全降级；旧版 Claude Code 忽略 userConfig 亦然）。

### 3.3 `scripts/lib/paths.mjs` —— neighborsDirFor 支持 repo 作用域

新增 `gitCommonRoot` + 在 `neighborsDirFor` 顶部按 scope 分流：

```javascript
import { mkdirSync, existsSync, realpathSync } from 'node:fs'
import { join, relative, sep, dirname } from 'node:path'
import { execFileSync } from 'node:child_process'
import { neighborsScope } from './config.mjs'

function gitCommonRoot(dir) {
  try {
    const cd = execFileSync('git', ['-C', dir, 'rev-parse', '--path-format=absolute', '--git-common-dir'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    return cd ? realpathSync(dirname(cd)) : null
  } catch { return null }
}

export function neighborsDirFor(startDir) {
  if (neighborsScope() === 'repo') {
    const root = gitCommonRoot(startDir)
    if (root) return join(root, '.claude', 'neighbors') // repo 作用域：锚定仓库公共根；同 repo 全 worktree 共享
    // 非 git → 落到默认逻辑
  }
  const root = gitRoot(startDir)
  if (root) return join(firstClaudeAlong(root, startDir) || root, '.claude', 'neighbors')
  return join(startDir, '.claude', 'neighbors')
}
```
（`gitRoot`/`firstClaudeAlong` 保持不变。）

**repo 作用域语义**：直接用仓库公共根 `/.claude/neighbors`，**不走** `firstClaudeAlong`（worktree 的 cwd 本就不在主仓库根之下；"repo 作用域"语义即整库共享、忽略子 `.claude`）。

### 3.4 记忆化键含 scope（`neighborsDir()`）

```javascript
export function neighborsDir() {
  if (process.env.NEIGHBORS_DIR) return process.env.NEIGHBORS_DIR
  const start = envStartDir()
  const key = `${neighborsScope()}|${start}` // scope 影响结果，纳入键
  if (!_cache.has(key)) _cache.set(key, neighborsDirFor(start))
  return _cache.get(key)
}
```

### 3.5 一致性 + MCP/bundle

- 钩子继承 + MCP 显式转发（§3.6）都经 `CLAUDE_PLUGIN_OPTION_SCOPE` 拿到同 scope → 解析一致。
- `paths.mjs` 被打进 MCP bundle → **改后必 `npm run build` 重建**，bundle 一致性测试（`tests/bundle-freshness.test.mjs`，CI 守护）保证。
- `gitCommonRoot` 每进程内由 `neighborsDir()` 记忆化（最多一次额外 git 调用）；`neighborsDirFor` 直接调用（如 sessions 的 `onlineAliases` 作用域比较）会按需调 git——repo 作用域下各活会话 cwd 都解析到同一 repo 根，跨 worktree 互相可见，正是目标。

### 3.6 `.mcp.json` 显式转发 SCOPE（CRITICAL-1 修复）

在 MCP 的 `env` 块增一项，用文档化的 `${user_config.SCOPE}` 替换把配置值显式注入 MCP 子进程：

```json
{ "mcpServers": { "neighbors": { "command": "node",
  "args": ["${CLAUDE_PLUGIN_ROOT}/mcp/neighbors-server.bundle.mjs"],
  "env": {
    "NEIGHBORS_PROJECT_DIR": "${CLAUDE_PROJECT_DIR}",
    "CLAUDE_PLUGIN_OPTION_SCOPE": "${user_config.SCOPE}"
  } } } }
```
即便平台不继承 `CLAUDE_PLUGIN_OPTION_*`，此显式转发也保证 MCP 与钩子解析同一 scope。未配置时 `${user_config.SCOPE}` 取默认 `worktree`（或空 → `neighborsScope()` 防御式回退 worktree），安全。

### 3.7 双侧 opt-in 要求（HIGH-1）

跨 worktree 互通要求**参与的每个 worktree 会话都设 `SCOPE=repo`**：会话只把 `.self` 写到**自己解析的** neighbors 目录；`onlineAliases` 在"我们解析出的目录"里找对端 `.self`。若对端是 worktree 作用域，它的 `.self` 落在自己工作树目录、我们在 repo 根找不到 → 静默丢弃（不崩溃），即不互通。**混合作用域只部分互通**——README/文档须明示。

## 4. 文件与改动

```
neighbors/
├── .claude-plugin/plugin.json     # 增 userConfig.SCOPE
├── .mcp.json                      # 增 env.CLAUDE_PLUGIN_OPTION_SCOPE=${user_config.SCOPE}（CRITICAL-1）
├── scripts/lib/config.mjs         # 增 neighborsScope()
├── scripts/lib/paths.mjs          # 增 gitCommonRoot + neighborsDirFor 分流 + 记忆化键含 scope
├── mcp/neighbors-server.bundle.mjs# 重建（paths 改）
├── tests/                         # config + paths(worktree) 用例
└── README.md / spec               # 注作用域选项 + 双侧 opt-in 要求
```
**不改**：hooks/deliver/store/cursor/identity/status 逻辑、hooks.json。`gc.mjs` 代码不改，但 repo 作用域下 `gc()` 在钩子内会作用于 repo 根的共享命名空间（更宽、仍保守，绝不丢未读）——属预期（MEDIUM-1）。

> 记忆化键含 scope（§3.4）主要为**测试确定性**（同进程内测试切换 SCOPE + 复用 startDir 时避免缓存串味）；生产中 scope 每进程常量，纯属防御。`neighborsDirFor` 本身不记忆化，无串味。
> realpath 一致性（MEDIUM-3）：两个作用域的 git 分支都 realpath（show-toplevel 由 git 解析、gitCommonRoot 显式 `realpathSync`）；非 git 回退分支两作用域均不 realpath（与现状一致，不引入新不对称）。

## 5. 测试

- `tests/config.test.mjs`：`neighborsScope()` —— 未设→worktree、`"repo"`→repo、`"REPO"`→repo、`" repo "`→repo、`"worktree"`→worktree、`"xyz"`→worktree。
- `tests/paths.test.mjs`：**真实 worktree** 场景（`git init` + 配 user + commit + `git worktree add`）：
  - `SCOPE=repo` 时 `neighborsDirFor(worktreeDir) === neighborsDirFor(mainRepo) === join(realpath(mainRepo), '.claude/neighbors')`。
  - `SCOPE` 未设（worktree）时 `neighborsDirFor(worktreeDir) === join(realpath(worktreeDir), '.claude/neighbors')`（工作树自身）。
  - `SCOPE=repo` 但**非 git 目录** → 回退默认 `startDir/.claude/neighbors`（不抛错）。
  - 每断言设/删 `process.env.CLAUDE_PLUGIN_OPTION_SCOPE`；用 `realpathSync` 规避 tmp 符号链接；`git -C repo config user.email/name` 本地配置（CI 无全局 user 也能 commit）。
- `tests/config.test.mjs` 增：plugin.json 声明 `SCOPE` 且 type=string、default="worktree"（与解析器一致守护）。
- 回归：既有 paths/config 用例全绿（默认 worktree 不变）；bundle 一致性重建后绿。

## 6. 风险 / 权衡

| 项 | 说明 | 处理 |
|---|---|---|
| 默认行为变化 | 不应改 | 默认 `worktree` = 现行为；`repo` 纯 opt-in |
| MCP 拿不到 SCOPE（split-brain） | hook repo / MCP worktree → 读写不同目录 | 实测 env 合并、MCP 继承 CLAUDE_PLUGIN_*；再加 `.mcp.json` `${user_config.SCOPE}` 显式转发兜底（§3.6） |
| 双侧 opt-in | 仅一侧 repo 不互通 | 文档明示需全部参与 worktree 设 SCOPE=repo；失败为静默丢弃非崩溃（§3.7） |
| repo 作用域 gc | gc 在共享命名空间运行 | 预期；水位线仍要求全活会话非 null，保守不丢未读（MEDIUM-1） |
| repo 作用域忽略子 `.claude` | monorepo 子包各自 `.claude` 在 repo 作用域下被合并 | 即"整库共享"语义，文档说明；要分隔则用默认 worktree |
| 非 git 下 SCOPE=repo | gitCommonRoot 返 null | 回退默认 startDir 逻辑，不抛错 |
| git 版本 | `--path-format=absolute` 需 git 2.31+（2021） | 失败则 catch→null→回退默认；记录 |
| bundle 漂移 | paths 改 | 重建 + 一致性测试 + CI |
| 记忆化跨 scope | 同进程 scope 变 | 记忆化键含 scope；且 scope 实为每进程常量 |
| onlineAliases 作用域比较开销 | repo 作用域下每活会话 cwd 多一次 git | 活会话少、bounded；可接受 |
