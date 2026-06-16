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
test('选择 redis：未实现端口抛 P2+；KV/MESSAGES/LOCKS/LIVENESS 端口返回适配器', () => {
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'redis'
  __resetStores()
  // 未实现端口（WATCH，最后一个未实现）抛 P2+ 未实现。
  assert.throws(() => getWatchPort(), /P2\+ 未实现/)
  // 已实现端口（KV/MESSAGES/LOCKS/LIVENESS）同步返回 Redis 适配器对象（连接懒建，此处不触发 IO）。
  assert.equal(typeof getKvStore().get, 'function')
  assert.equal(typeof getMessageStore().publish, 'function')
  assert.equal(typeof getLockStore().tryCreate, 'function')
  assert.equal(typeof getLivenessStore().beat, 'function')
})
test('每端口覆盖优先于全局', () => {
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'fs'
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND_WATCH = 'redis'
  __resetStores()
  // WATCH 覆盖为 redis（P2+ 未实现）抛错；KV 仍走全局 fs 默认。
  assert.throws(() => getWatchPort(), /P2\+ 未实现/)
  assert.equal(typeof getKvStore().get, 'function')
})
