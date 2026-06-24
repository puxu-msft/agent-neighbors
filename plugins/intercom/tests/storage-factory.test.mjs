// tests/storage-factory.test.mjs
// 阶段1 Redis 单后端收口后：后端恒为 redis，无 fs/选择语义。保留对「恒 redis + 各端口返回适配器 +
// 单例稳定 + STORAGE_BACKEND 作 redis 地址内联旋钮」的断言。
// R3：公开端口为 Session/Alias/Message/Room/Lock/Watch（KvStore 降内部基座、LivenessStore 并入 SessionStore）。
import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { getSessionStore, getAliasStore, getMessageStore, getLockStore, getWatchPort, backendFor, __resetStores } from '../lib/storage/index.mjs'
import { redisUrl } from '../lib/storage/redis/conn.mjs'

beforeEach(() => {
  delete process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND
  __resetStores()
})
// bun 单进程跑全套时恢复测试基线 redis，避免污染后续文件。
after(() => {
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'redis'
  __resetStores()
})
test('恒 redis：backendFor 返回 redis，各端口返回适配器，单例稳定（连接懒建，此处不触发 IO）', () => {
  assert.equal(backendFor('KV'), 'redis')
  const a = getSessionStore(); const b = getSessionStore()
  assert.equal(a, b)
  assert.equal(typeof getMessageStore().post, 'function')
  assert.equal(typeof getLockStore().tryCreate, 'function')
  assert.equal(typeof getSessionStore().beat, 'function')
  assert.equal(typeof getAliasStore().claimIfAbsent, 'function')
  assert.equal(typeof getWatchPort().waitForChange, 'function')
})
test('STORAGE_BACKEND 单旋钮吃 scheme：url 形式 → redisUrl 取内联地址；非 url（含旧 fs 值）→ 默认地址', () => {
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'redis://myhost:6380'
  assert.equal(backendFor('KV'), 'redis')
  assert.equal(redisUrl(), 'redis://myhost:6380')
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'rediss://secure:6390' // TLS scheme 同归 redis
  assert.equal(backendFor('KV'), 'redis')
  assert.equal(redisUrl(), 'rediss://secure:6390')
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'redis' // 无 url → 默认本地地址
  assert.equal(backendFor('KV'), 'redis')
  assert.equal(redisUrl(), 'redis://127.0.0.1:6379')
  delete process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND // 未设 → 默认 redis + 默认地址
  assert.equal(backendFor('KV'), 'redis')
  assert.equal(redisUrl(), 'redis://127.0.0.1:6379')
})
