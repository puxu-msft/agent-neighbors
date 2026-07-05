# Neighbors 跨 worktree 作用域 实现计划

> ⚠️ **已归档·时点快照(仅供溯源)。** 加 opt-in `SCOPE=repo`，使同一 git 仓库的多 worktree 会话共享一个 neighbors 空间，当时默认仍是 `worktree`。
> **现状：能力沿用、默认已反转——** `SCOPE` 配置仍在（ARCHITECTURE §4/§13），但**默认值已从 `worktree` 翻转为 `repo`**（同仓库所有 worktree/克隆/机器共享是当前主路径，跨机协作；`worktree` 降为 opt-in）。锚定实现也从 FS 目录迁到 Redis（同伴等价 ⟺ namespace 相同，namespace=git 根提交哈希）；esbuild bundle 已删（Task 3 的 `npm run build`/`.bundle.mjs` 不再适用）。当前实现以 [`ARCHITECTURE.md`](../../ARCHITECTURE.md) 为准，演进史见 [CHANGELOG](../../../CHANGELOG.md)。

> REQUIRED SUB-SKILL：subagent-driven-development。TDD。显式路径跑测试。

**Goal:** 加 opt-in `SCOPE=repo`，使同一 git 仓库的多 worktree 会话共享一个 neighbors 空间；~~默认 `worktree`（现行为）不变~~（现：默认已反转为 `repo`，`worktree` 成 opt-in）。

**Spec:** `docs/archive/specs/2026-06-13-neighbors-worktree-scope-design.md`（已评审修订，含 CRITICAL-1 的 `.mcp.json` 转发 + 双侧 opt-in）

**关键**：`paths.mjs` 改 → 必 `npm run build` 重建 bundle；`.mcp.json` 加 `${user_config.SCOPE}` 转发保证 MCP 一致。

---

## Task 1: config.neighborsScope + plugin.json.SCOPE

**Files:** Modify `scripts/lib/config.mjs`、`.claude-plugin/plugin.json`、`tests/config.test.mjs`

- [ ] **Step 1: 扩测试** —— 在 `tests/config.test.mjs`：import 增 `neighborsScope`（from config）；追加：

```javascript
test('neighborsScope 防御式解析', () => {
  const K = 'CLAUDE_PLUGIN_OPTION_SCOPE'
  delete process.env[K]; assert.equal(neighborsScope(), 'worktree')
  process.env[K] = 'repo'; assert.equal(neighborsScope(), 'repo')
  process.env[K] = 'REPO'; assert.equal(neighborsScope(), 'repo')
  process.env[K] = ' repo '; assert.equal(neighborsScope(), 'repo')
  process.env[K] = 'worktree'; assert.equal(neighborsScope(), 'worktree')
  process.env[K] = 'xyz'; assert.equal(neighborsScope(), 'worktree')
  delete process.env[K]
})
test('plugin.json 声明 SCOPE 与解析器一致', () => {
  const p = JSON.parse(readFileSync('.claude-plugin/plugin.json', 'utf8'))
  const c = p.userConfig?.SCOPE
  assert.ok(c, 'userConfig.SCOPE 必须存在')
  assert.equal(c.type, 'string')
  assert.equal(c.default, 'worktree')
})
```

- [ ] **Step 2: 运行确认失败** — `node --test tests/config.test.mjs` → FAIL

- [ ] **Step 3: 实现 config** —— 在 `scripts/lib/config.mjs` 追加：

```javascript
export function neighborsScope() {
  return (process.env.CLAUDE_PLUGIN_OPTION_SCOPE ?? '').trim().toLowerCase() === 'repo' ? 'repo' : 'worktree'
}
```

- [ ] **Step 4: 改 plugin.json** —— 在 `userConfig` 增 `SCOPE`（保留 CONTINUATION_CAP）：

```json
    "SCOPE": {
      "type": "string",
      "title": "作用域 (Scope)",
      "description": "neighbors 作用域：\"worktree\"（默认，按当前工作树/目录锚定）或 \"repo\"（同一 git 仓库的所有 worktree 共享一个 neighbors 空间，需各参与 worktree 都设为 repo）。",
      "default": "worktree"
    }
```
（加在 `CONTINUATION_CAP` 项之后，注意逗号。）

- [ ] **Step 5: 运行确认通过** — `node --test tests/config.test.mjs` → PASS
- [ ] **Step 6: Commit**
```bash
git add scripts/lib/config.mjs .claude-plugin/plugin.json tests/config.test.mjs
git commit -m "feat: userConfig.SCOPE 声明与 neighborsScope() 解析"
```

---

## Task 2: paths.mjs gitCommonRoot + neighborsDirFor 分流

**Files:** Modify `scripts/lib/paths.mjs`、`tests/paths.test.mjs`

- [ ] **Step 1: 扩测试** —— 在 `tests/paths.test.mjs`：import 增 `writeFileSync`（node:fs，与现有 mkdtempSync/existsSync/mkdirSync/realpathSync 一起）；`execFileSync` 已在。`beforeEach` 增 `delete process.env.CLAUDE_PLUGIN_OPTION_SCOPE`（避免串味）。追加：

```javascript
function makeRepoWithWorktree() {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'repo-')))
  execFileSync('git', ['-C', repo, 'init', '-q'])
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'a@b.c'])
  execFileSync('git', ['-C', repo, 'config', 'user.name', 't'])
  writeFileSync(join(repo, 'f'), 'x')
  execFileSync('git', ['-C', repo, 'add', '.'])
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'init'])
  const wt = join(realpathSync(mkdtempSync(join(tmpdir(), 'wt-'))), 'feature')
  execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', wt, '-b', 'feature'])
  return { repo, wt }
}

test('SCOPE=repo：worktree 与主仓库锚定到同一 repo 根', () => {
  const { repo, wt } = makeRepoWithWorktree()
  process.env.CLAUDE_PLUGIN_OPTION_SCOPE = 'repo'
  const expected = join(repo, '.claude', 'neighbors')
  assert.equal(neighborsDirFor(wt), expected)
  assert.equal(neighborsDirFor(repo), expected)
  delete process.env.CLAUDE_PLUGIN_OPTION_SCOPE
})

test('SCOPE 默认(worktree)：worktree 锚自身', () => {
  const { wt } = makeRepoWithWorktree()
  assert.equal(neighborsDirFor(wt), join(wt, '.claude', 'neighbors'))
})

test('SCOPE=repo 但非 git → 回退默认 startDir', () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  process.env.CLAUDE_PLUGIN_OPTION_SCOPE = 'repo'
  assert.equal(neighborsDirFor(d), join(d, '.claude', 'neighbors'))
  delete process.env.CLAUDE_PLUGIN_OPTION_SCOPE
})
```

- [ ] **Step 2: 运行确认失败** — `node --test tests/paths.test.mjs` → SCOPE=repo 用例 FAIL（当前忽略 scope）

- [ ] **Step 3: 实现 paths** —— 编辑 `scripts/lib/paths.mjs`：
  (a) import 行：
```javascript
import { mkdirSync, existsSync, realpathSync } from 'node:fs'
import { join, relative, sep, dirname } from 'node:path'
import { execFileSync } from 'node:child_process'
import { neighborsScope } from './config.mjs'
```
  (b) 在 `gitRoot` 之后加 `gitCommonRoot`：
```javascript
// repo 作用域锚点：git 公共目录（worktree 指向主仓库 .git）的父 = 仓库根，主检出与所有 worktree 一致。
function gitCommonRoot(dir) {
  try {
    const cd = execFileSync('git', ['-C', dir, 'rev-parse', '--path-format=absolute', '--git-common-dir'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    return cd ? realpathSync(dirname(cd)) : null
  } catch { return null }
}
```
  (c) `neighborsDirFor` 顶部按 scope 分流：
```javascript
export function neighborsDirFor(startDir) {
  if (neighborsScope() === 'repo') {
    const root = gitCommonRoot(startDir)
    if (root) return join(root, '.claude', 'neighbors') // repo 作用域：仓库公共根，整库共享（不走 firstClaudeAlong）
    // 非 git → 落到默认逻辑
  }
  const root = gitRoot(startDir)
  if (root) return join(firstClaudeAlong(root, startDir) || root, '.claude', 'neighbors')
  return join(startDir, '.claude', 'neighbors')
}
```
  (d) `neighborsDir()` 记忆化键含 scope（为测试确定性；生产 scope 每进程常量）：
```javascript
export function neighborsDir() {
  if (process.env.NEIGHBORS_DIR) return process.env.NEIGHBORS_DIR
  const start = envStartDir()
  const key = `${neighborsScope()}|${start}`
  if (!_cache.has(key)) _cache.set(key, neighborsDirFor(start))
  return _cache.get(key)
}
```

- [ ] **Step 4: 运行确认通过** — `node --test tests/paths.test.mjs` → PASS（既有 + 新 3）
- [ ] **Step 5: Commit**
```bash
git add scripts/lib/paths.mjs tests/paths.test.mjs
git commit -m "feat: neighborsDirFor 支持 repo 作用域（git 公共根锚定，跨 worktree 共享）"
```

---

## Task 3: .mcp.json 转发 SCOPE + 重建 bundle

**Files:** Modify `.mcp.json`、`mcp/neighbors-server.bundle.mjs`

- [ ] **Step 1: 改 .mcp.json** —— env 块加 `CLAUDE_PLUGIN_OPTION_SCOPE`：
```json
{ "mcpServers": { "neighbors": { "command": "node", "args": ["${CLAUDE_PLUGIN_ROOT}/mcp/neighbors-server.bundle.mjs"], "env": { "NEIGHBORS_PROJECT_DIR": "${CLAUDE_PROJECT_DIR}", "CLAUDE_PLUGIN_OPTION_SCOPE": "${user_config.SCOPE}" } } } }
```
- [ ] **Step 2: 校验 JSON** — `node -e "JSON.parse(require('fs').readFileSync('.mcp.json','utf8'));console.log('ok')"`
- [ ] **Step 3: 重建 bundle** — `npm run build`（paths.mjs+config.mjs 改 → bundle 须更新）。
- [ ] **Step 4: 全量回归** — `node --test "tests/**/*.test.mjs" 2>&1 | grep -E 'ℹ (tests|pass|fail)'` → 全 PASS（含 bundle 一致性：重建后绿）。预期 79 + config 2 + paths 3 = 84。
- [ ] **Step 5: Commit**
```bash
git add .mcp.json mcp/neighbors-server.bundle.mjs
git commit -m "feat: .mcp.json 转发 SCOPE 给 MCP（保证 hook/MCP 作用域一致）；重建 bundle"
```

---

## Task 4: 文档

**Files:** Modify `README.md`、`docs/ACCEPTANCE.md`

- [ ] **Step 1: README** —— 在「## 配置（可选）」加一项：
```markdown
- `SCOPE`（字符串，默认 `worktree`）：`worktree` 按当前工作树/目录锚定；`repo` 让**同一 git 仓库的所有 worktree** 共享一个 neighbors 空间。注意：跨 worktree 互通需**每个参与 worktree 的会话都设为 `repo`**（混合作用域只部分互通）。
```
- [ ] **Step 2: ACCEPTANCE** —— 在保留项区加：
```markdown
- [ ] 跨 worktree（设 `SCOPE=repo`）：在同一 repo 的两个 worktree 各开会话，`neighbors_list` 能互见、互发可达。并确认 MCP 子进程确有 `CLAUDE_PLUGIN_OPTION_SCOPE`（`/proc/<mcp-pid>/environ` 或权限提示）。
```
- [ ] **Step 3: Commit**
```bash
git add README.md docs/ACCEPTANCE.md
git commit -m "docs: 记录 SCOPE 作用域选项与跨 worktree 验收"
```

---

## 计划自检

- **Spec 覆盖**：neighborsScope 防御解析 + plugin.json（Task1）、gitCommonRoot + 分流 + 记忆化键（Task2，实测 worktree）、.mcp.json 转发 + bundle 重建（Task3，CRITICAL-1）、文档含双侧 opt-in（Task4）。
- **向后兼容**：默认 worktree → neighborsScope 返 worktree → neighborsDirFor 走原逻辑，既有 paths 用例不变；config 加项不破。
- **bundle**：paths/config 改 → 必重建，一致性测试 + CI 守护。
- **MCP 一致**：实测 env 合并（MCP 继承 CLAUDE_PLUGIN_*）+ .mcp.json `${user_config.SCOPE}` 显式转发双保险。
- **占位符**：无。
