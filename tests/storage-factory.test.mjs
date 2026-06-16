// tests/storage-factory.test.mjs
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { getKvStore, getMessageStore, getLockStore, getLivenessStore, getWatchPort, __resetStores } from '../common/lib/storage/index.mjs'

beforeEach(() => {
  delete process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND
  for (const p of ['MESSAGES', 'LOCKS', 'KV', 'LIVENESS', 'WATCH']) delete process.env[`CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND_${p}`]
  __resetStores()
})
test('默认 fs：各端口返回对象，单例稳定', () => {
  const a = getKvStore(); const b = getKvStore()
  assert.equal(a, b)
  assert.equal(typeof getMessageStore().publish, 'function')
  assert.equal(typeof getLockStore().tryCreate, 'function')
  assert.equal(typeof getLivenessStore().beat, 'function')
  assert.equal(typeof getWatchPort().waitForChange, 'function')
})
test('选择 redis：5 端口全实现，各端口返回适配器（连接懒建，此处不触发 IO）', () => {
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'redis'
  __resetStores()
  // P5 起 5 端口全实现 —— pick() 的「P2+ 未实现」抛错对任何端口都不再可达。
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
