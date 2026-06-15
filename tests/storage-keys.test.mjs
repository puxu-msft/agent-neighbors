// tests/storage-keys.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { NS, kvKey, redisKey } from '../common/lib/storage/keys.mjs'

test('kvKey 接受已知 namespace + 非空 id', () => {
  assert.deepEqual(kvKey(NS.cursor, 's1'), { ns: 'cursor', id: 's1' })
})
test('kvKey 拒绝未知 namespace', () => {
  assert.throws(() => kvKey('bogus', 's1'), /namespace/)
})
test('kvKey 拒绝空 id', () => {
  assert.throws(() => kvKey(NS.self, ''), /id/)
})
test('redisKey 编码 prefix:kv:ns:id', () => {
  assert.equal(redisKey('neighbors:{abc}', 'cursor', 's1'), 'neighbors:{abc}:kv:cursor:s1')
})
