// tests/storage-factory.test.mjs
import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { getKvStore, getMessageStore, getLockStore, getLivenessStore, getWatchPort, backendFor, __resetStores } from '../lib/storage/index.mjs'

beforeEach(() => {
  delete process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND
  for (const p of ['MESSAGES', 'LOCKS', 'KV', 'LIVENESS', 'WATCH']) delete process.env[`CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND_${p}`]
  __resetStores()
})
// bun 单进程跑全套时，本文件用例会残留 STORAGE_BACKEND/per-port（如 WATCH=redis）；统一恢复测试基线 fs，避免污染后续文件。
after(() => {
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'fs'
  for (const p of ['MESSAGES', 'LOCKS', 'KV', 'LIVENESS', 'WATCH']) delete process.env[`CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND_${p}`]
  __resetStores()
})
test('默认 redis：backendFor 返回 redis，各端口返回适配器，单例稳定（连接懒建，此处不触发 IO）', () => {
  assert.equal(backendFor('KV'), 'redis')
  const a = getKvStore(); const b = getKvStore()
  assert.equal(a, b)
  assert.equal(typeof getMessageStore().publish, 'function')
  assert.equal(typeof getLockStore().tryCreate, 'function')
  assert.equal(typeof getLivenessStore().beat, 'function')
  assert.equal(typeof getWatchPort().waitForChange, 'function')
})
test('显式选择 fs（二等回退）：backendFor 返回 fs，各端口返回 fs 适配器', () => {
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'fs'
  __resetStores()
  assert.equal(backendFor('KV'), 'fs')
  assert.equal(typeof getKvStore().get, 'function')
  assert.equal(typeof getMessageStore().publish, 'function')
  assert.equal(typeof getLockStore().tryCreate, 'function')
  assert.equal(typeof getLivenessStore().beat, 'function')
  assert.equal(typeof getWatchPort().waitForChange, 'function')
})
test('每端口覆盖优先于全局', () => {
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'fs'
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND_WATCH = 'redis'
  __resetStores()
  // WATCH 覆盖为 redis（已实现）返回 Redis 适配器；KV 仍走全局 fs 默认。
  assert.equal(typeof getWatchPort().waitForChange, 'function')
  assert.equal(typeof getKvStore().get, 'function')
})
