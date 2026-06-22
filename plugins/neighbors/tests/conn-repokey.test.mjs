// tests/conn-repokey.test.mjs
// P6.4 跨机 repoKey：redisPrefix 的 namespace 派生（显式 > git 根提交哈希 > local）。纯函数，无需 Redis。
import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { redisPrefix, __resetRepoKey, keyspaceDb, keyspaceChannelPrefix } from '../lib/storage/redis/conn.mjs'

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

// —— keyspace db 从 URL 解析（消除 __keyspace@0__ 硬编码）—— //
// keyspaceDb()/keyspaceChannelPrefix() 读 redisUrl() ← CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND；纯函数，无需 Redis。
const savedBackend = {}
function withBackend(value, fn) {
  savedBackend.v = process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND
  if (value === undefined) delete process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND
  else process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = value
  try { fn() } finally {
    if (savedBackend.v === undefined) delete process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND
    else process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = savedBackend.v
  }
}

test('URL 含 db path 段 → keyspace 通道用该 db（redis://h/3 → __keyspace@3__:）', () => {
  withBackend('redis://127.0.0.1:6379/3', () => {
    assert.equal(keyspaceDb(), 3)
    assert.equal(keyspaceChannelPrefix(), '__keyspace@3__:')
  })
})

test('URL 无 db path 段 → db 0（redis://h:6379 → __keyspace@0__:）', () => {
  withBackend('redis://127.0.0.1:6379', () => {
    assert.equal(keyspaceDb(), 0)
    assert.equal(keyspaceChannelPrefix(), '__keyspace@0__:')
  })
})

test('非 url 后端值（如 "redis"/"fs"/空）→ 回落默认本地地址 → db 0', () => {
  withBackend('redis', () => {
    assert.equal(keyspaceDb(), 0)
    assert.equal(keyspaceChannelPrefix(), '__keyspace@0__:')
  })
  withBackend(undefined, () => {
    assert.equal(keyspaceDb(), 0)
    assert.equal(keyspaceChannelPrefix(), '__keyspace@0__:')
  })
})

test('URL db 段非数字 → 安全回落 db 0', () => {
  withBackend('redis://127.0.0.1:6379/notanumber', () => {
    assert.equal(keyspaceDb(), 0)
    assert.equal(keyspaceChannelPrefix(), '__keyspace@0__:')
  })
})

test('非整数 db 段与 node-redis 同源:浮点向下取整(redis://h/3.0 → db 3,非误判成 0)', () => {
  // node-redis 用 Number(pathname.slice(1)) → 3，经 redis SELECT 落整数；keyspaceDb 须等同，否则静默漏通知。
  withBackend('redis://127.0.0.1:6379/3.0', () => {
    assert.equal(keyspaceDb(), 3)
    assert.equal(keyspaceChannelPrefix(), '__keyspace@3__:')
  })
  withBackend('redis://127.0.0.1:6379/15', () => {
    assert.equal(keyspaceDb(), 15) // 边界:redis 默认 16 库(0–15)
    assert.equal(keyspaceChannelPrefix(), '__keyspace@15__:')
  })
})
