import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { continuationCap, neighborsScope, broadcastMinInterval, messageMaxChars, statusMaxChars, idleWakeMode } from '../lib/config.mjs'

// 测试已搬入 plugins/neighbors/tests/；dirname×2 = 插件根 plugins/neighbors，plugin.json 直接挂其下。
const CORE_PLUGIN_JSON = join(dirname(dirname(fileURLToPath(import.meta.url))), '.claude-plugin/plugin.json')

const K = 'CLAUDE_PLUGIN_OPTION_CONTINUATION_CAP'

test('continuationCap 防御式解析', () => {
  delete process.env[K]; assert.equal(continuationCap(), 0)
  process.env[K] = '5'; assert.equal(continuationCap(), 5)
  process.env[K] = '0'; assert.equal(continuationCap(), 0)
  process.env[K] = 'abc'; assert.equal(continuationCap(), 0)
  process.env[K] = '-3'; assert.equal(continuationCap(), 0)
  process.env[K] = '5.9'; assert.equal(continuationCap(), 5)
  process.env[K] = ' 7 '; assert.equal(continuationCap(), 7)
  process.env[K] = '999'; assert.equal(continuationCap(), 999)
  delete process.env[K]
})

test('plugin.json 声明 CONTINUATION_CAP 与解析器一致', () => {
  const p = JSON.parse(readFileSync(CORE_PLUGIN_JSON, 'utf8'))
  const c = p.userConfig?.CONTINUATION_CAP
  assert.ok(c, 'userConfig.CONTINUATION_CAP 必须存在')
  assert.equal(c.type, 'number')
  assert.equal(c.default, 0)
})

test('neighborsScope 防御式解析', () => {
  const K = 'CLAUDE_PLUGIN_OPTION_SCOPE'
  delete process.env[K]; assert.equal(neighborsScope(), 'repo')   // 默认 repo
  process.env[K] = 'repo'; assert.equal(neighborsScope(), 'repo')
  process.env[K] = 'REPO'; assert.equal(neighborsScope(), 'repo')
  process.env[K] = ' repo '; assert.equal(neighborsScope(), 'repo')
  process.env[K] = 'worktree'; assert.equal(neighborsScope(), 'worktree')   // 仅显式 worktree
  process.env[K] = 'WORKTREE'; assert.equal(neighborsScope(), 'worktree')
  process.env[K] = 'xyz'; assert.equal(neighborsScope(), 'repo')   // 未知 → 默认 repo
  delete process.env[K]
})
test('plugin.json 声明 SCOPE 与解析器一致', () => {
  const p = JSON.parse(readFileSync(CORE_PLUGIN_JSON, 'utf8'))
  const c = p.userConfig?.SCOPE
  assert.ok(c, 'userConfig.SCOPE 必须存在')
  assert.equal(c.type, 'string')
  assert.equal(c.default, 'repo')
})

test('broadcastMinInterval 防御式解析（秒；默认 0=不限）', () => {
  const K = 'CLAUDE_PLUGIN_OPTION_BROADCAST_MIN_INTERVAL'
  delete process.env[K]; assert.equal(broadcastMinInterval(), 0)
  process.env[K] = '30'; assert.equal(broadcastMinInterval(), 30)
  process.env[K] = '0'; assert.equal(broadcastMinInterval(), 0)
  process.env[K] = 'abc'; assert.equal(broadcastMinInterval(), 0)
  process.env[K] = '-5'; assert.equal(broadcastMinInterval(), 0)
  process.env[K] = ' 12 '; assert.equal(broadcastMinInterval(), 12)
  delete process.env[K]
})
test('plugin.json 声明 BROADCAST_MIN_INTERVAL 与解析器一致', () => {
  const p = JSON.parse(readFileSync(CORE_PLUGIN_JSON, 'utf8'))
  const c = p.userConfig?.BROADCAST_MIN_INTERVAL
  assert.ok(c, 'userConfig.BROADCAST_MIN_INTERVAL 必须存在')
  assert.equal(c.type, 'number')
  assert.equal(c.default, 0)
})

test('messageMaxChars / statusMaxChars 防御式解析（默认 0=不限）', () => {
  for (const [fn, K] of [[messageMaxChars, 'MESSAGE_MAX_CHARS'], [statusMaxChars, 'STATUS_MAX_CHARS']]) {
    const E = `CLAUDE_PLUGIN_OPTION_${K}`
    delete process.env[E]; assert.equal(fn(), 0, `${K} 默认 0`)
    process.env[E] = '500'; assert.equal(fn(), 500)
    process.env[E] = '0'; assert.equal(fn(), 0)
    process.env[E] = 'abc'; assert.equal(fn(), 0)
    process.env[E] = '-5'; assert.equal(fn(), 0)
    delete process.env[E]
  }
})
test('plugin.json 声明 MESSAGE_MAX_CHARS / STATUS_MAX_CHARS（number，default 0）', () => {
  const p = JSON.parse(readFileSync(CORE_PLUGIN_JSON, 'utf8'))
  for (const K of ['MESSAGE_MAX_CHARS', 'STATUS_MAX_CHARS']) {
    const c = p.userConfig?.[K]
    assert.ok(c, `userConfig.${K} 必须存在`)
    assert.equal(c.type, 'number')
    assert.equal(c.default, 0)
  }
})

test('idleWakeMode 防御式解析（默认 hook；仅 agent → agent；其余 → hook）', () => {
  const K = 'CLAUDE_PLUGIN_OPTION_IDLE_WAKE_MODE'
  delete process.env[K]; assert.equal(idleWakeMode(), 'hook')
  process.env[K] = 'agent'; assert.equal(idleWakeMode(), 'agent')
  process.env[K] = 'AGENT'; assert.equal(idleWakeMode(), 'agent')
  process.env[K] = ' agent '; assert.equal(idleWakeMode(), 'agent')
  process.env[K] = 'hook'; assert.equal(idleWakeMode(), 'hook')
  process.env[K] = 'xyz'; assert.equal(idleWakeMode(), 'hook')
  process.env[K] = ''; assert.equal(idleWakeMode(), 'hook')
  delete process.env[K]
})
