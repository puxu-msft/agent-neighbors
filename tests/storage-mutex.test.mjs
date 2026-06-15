// tests/storage-mutex.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { withKeyLock } from '../common/lib/storage/mutex.mjs'

const tick = () => new Promise((r) => setTimeout(r, 5))

test('同一 key：交错调用被串行化（无重叠）', async () => {
  const events = []
  const job = (n) => withKeyLock('k', async () => { events.push(`s${n}`); await tick(); events.push(`e${n}`) })
  await Promise.all([job(1), job(2)])
  assert.deepEqual(events, ['s1', 'e1', 's2', 'e2'])
})
test('不同 key：可并发重叠', async () => {
  const events = []
  const job = (k, n) => withKeyLock(k, async () => { events.push(`s${n}`); await tick(); events.push(`e${n}`) })
  await Promise.all([job('a', 1), job('b', 2)])
  assert.equal(events.indexOf('s2') < events.indexOf('e1'), true)
})
test('回调抛错不会卡死后续同 key 调用', async () => {
  await assert.rejects(withKeyLock('x', async () => { throw new Error('boom') }), /boom/)
  const r = await withKeyLock('x', async () => 42)
  assert.equal(r, 42)
})
test('返回回调的返回值', async () => {
  assert.equal(await withKeyLock('r', async () => 7), 7)
})
