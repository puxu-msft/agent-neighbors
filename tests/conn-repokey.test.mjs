// tests/conn-repokey.test.mjs
// P6.4 跨机 repoKey：redisPrefix 的 namespace 派生（显式 > git 根提交哈希 > local）。纯函数，无需 Redis。
import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { redisPrefix, __resetRepoKey } from '../common/lib/storage/redis/conn.mjs'

const saved = {}
beforeEach(() => {
  saved.ns = process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE
  saved.pd = process.env.NEIGHBORS_PROJECT_DIR
  __resetRepoKey()
})
afterEach(() => {
  if (saved.ns === undefined) delete process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE
  else process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE = saved.ns
  if (saved.pd === undefined) delete process.env.NEIGHBORS_PROJECT_DIR
  else process.env.NEIGHBORS_PROJECT_DIR = saved.pd
  __resetRepoKey()
})

test('显式 namespace → 前缀用之（不派生 git，部署级覆盖）', () => {
  process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE = 'my-deploy'
  assert.equal(redisPrefix(), 'neighbors:{my-deploy}:')
})

test('未设 + git 仓库 → 前缀用根提交哈希（16 hex，跨克隆/跨机稳定）', () => {
  delete process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE
  process.env.NEIGHBORS_PROJECT_DIR = process.cwd()
  __resetRepoKey()
  const root = execFileSync('git', ['-C', process.cwd(), 'rev-list', '--max-parents=0', 'HEAD'], { encoding: 'utf8' })
    .trim().split('\n').filter(Boolean).pop().slice(0, 16)
  assert.equal(redisPrefix(), `neighbors:{${root}}:`)
  assert.match(redisPrefix(), /^neighbors:\{[0-9a-f]{16}\}:$/)
})

test('未设 + 非 git 目录 → local 兜底', () => {
  delete process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'nogit-')))
  __resetRepoKey()
  assert.equal(redisPrefix(), 'neighbors:{local}:')
})

test('空白 namespace（仅空格）→ 视为未设，回退派生', () => {
  process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE = '   '
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'nogit2-')))
  __resetRepoKey()
  assert.equal(redisPrefix(), 'neighbors:{local}:')
})
