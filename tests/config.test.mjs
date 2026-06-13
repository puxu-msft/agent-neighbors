import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { continuationCap, neighborsScope, broadcastMinInterval } from '../scripts/lib/config.mjs'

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
  const p = JSON.parse(readFileSync('.claude-plugin/plugin.json', 'utf8'))
  const c = p.userConfig?.CONTINUATION_CAP
  assert.ok(c, 'userConfig.CONTINUATION_CAP 必须存在')
  assert.equal(c.type, 'number')
  assert.equal(c.default, 0)
})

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
  const p = JSON.parse(readFileSync('.claude-plugin/plugin.json', 'utf8'))
  const c = p.userConfig?.BROADCAST_MIN_INTERVAL
  assert.ok(c, 'userConfig.BROADCAST_MIN_INTERVAL 必须存在')
  assert.equal(c.type, 'number')
  assert.equal(c.default, 0)
})
