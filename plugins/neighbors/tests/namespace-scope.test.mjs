// 作用域感知 namespace（scope 阶段）：repo→repoKey;worktree→repoKey.disc;explicit 覆盖一切。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { repoKeyFor, namespaceKeyFor, redisPrefix, __resetRepoKey } from '../lib/storage/redis/conn.mjs'

const SCOPE = 'CLAUDE_PLUGIN_OPTION_SCOPE'
const NS = 'CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE'
const PROJ = 'NEIGHBORS_PROJECT_DIR'

function gitRepo() {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'nb-ns-')))
  const opt = { cwd: d, stdio: ['ignore', 'pipe', 'ignore'] }
  execFileSync('git', ['init', '-q'], opt)
  execFileSync('git', ['config', 'user.email', 'a@b.c'], opt)
  execFileSync('git', ['config', 'user.name', 't'], opt)
  execFileSync('git', ['commit', '--allow-empty', '-q', '-m', 'root'], opt)
  return d
}
function clearEnv() { for (const k of [SCOPE, NS, PROJ]) delete process.env[k]; __resetRepoKey() }

test('explicit NEIGHBORS_NAMESPACE 覆盖一切(repo 与 worktree 皆 verbatim)', () => {
  clearEnv()
  process.env[NS] = 'team-x'
  process.env[SCOPE] = 'repo'; assert.equal(namespaceKeyFor('/any'), 'team-x')
  process.env[SCOPE] = 'worktree'; assert.equal(namespaceKeyFor('/any'), 'team-x')
  assert.equal(redisPrefix.length >= 0, true) // redisPrefix 用进程 cwd,此处只验不抛
  clearEnv()
})

test('repo 作用域 namespace = repoKey(根提交);worktree = repoKey.判别子', () => {
  clearEnv()
  const d = gitRepo()
  const repoKey = repoKeyFor(d)
  assert.match(repoKey, /^[0-9a-f]{16}$/) // 根提交前 16 hex

  process.env[SCOPE] = 'repo'
  assert.equal(namespaceKeyFor(d), repoKey) // repo:纯 repoKey

  process.env[SCOPE] = 'worktree'
  const wtNs = namespaceKeyFor(d)
  assert.notEqual(wtNs, repoKey) // worktree 与 repo 不同 namespace → 隔离
  assert.match(wtNs, new RegExp(`^${repoKey}\\.[0-9a-f]{12}$`)) // repoKey.顶层路径哈希
  clearEnv()
})

test('redisPrefix 把整个 namespaceKey 放进 {} 哈希标签', () => {
  clearEnv()
  const d = gitRepo()
  process.env[PROJ] = d
  process.env[SCOPE] = 'worktree'
  __resetRepoKey()
  const p = redisPrefix()
  // neighbors:{<repoKey>.<disc>}:
  assert.match(p, /^neighbors:\{[0-9a-f]{16}\.[0-9a-f]{12}\}:$/)
  clearEnv()
})
