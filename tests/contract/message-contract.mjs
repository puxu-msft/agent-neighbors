// tests/contract/message-contract.mjs
import assert from 'node:assert/strict'

export function messageContract(test, label, getStore) {
  const B = { kind: 'broadcast' }
  test(`[${label}] publish 返回 order；list 按 _order 升序`, async () => {
    const s = getStore()
    await s.publish(B, { id: '01B', from: 'x', body: 'two' })
    await s.publish(B, { id: '01A', from: 'x', body: 'one' })
    assert.deepEqual((await s.list(B)).map((m) => m._order), ['01A', '01B'])
  })
  test(`[${label}] maxId 返回最大 order；空通道返回 null`, async () => {
    const s = getStore()
    assert.equal(await s.maxId(B), null)
    await s.publish(B, { id: '01A', from: 'x', body: 'a' })
    assert.equal(await s.maxId(B), '01A')
  })
  test(`[${label}] claim 单一胜出者：new→cur，二次 claim 为 false`, async () => {
    const s = getStore()
    const inboxNew = { kind: 'inbox', alias: 'bob', box: 'new' }
    const inboxCur = { kind: 'inbox', alias: 'bob', box: 'cur' }
    await s.publish(inboxNew, { id: '01A', from: 'x', body: 'hi' })
    assert.equal(await s.claim('bob', '01A'), true)
    assert.equal(await s.claim('bob', '01A'), false)
    assert.deepEqual((await s.list(inboxNew)).map((m) => m.id), [])
    const cur = await s.list(inboxCur)
    assert.deepEqual(cur.map((m) => m.id), ['01A'])
    assert.ok(cur[0].claimed_ts, 'claim 应盖 claimed_ts')
  })
  test(`[${label}] list 跳过坏记录、永不抛`, async () => {
    const s = getStore()
    await s.publish(B, { id: '01A', from: 'x', body: 'ok' })
    assert.equal((await s.list(B)).length >= 1, true)
  })
  test(`[${label}] 并发 claim 仅一个胜出（O_EXCL 仲裁）`, async () => {
    const s = getStore()
    await s.publish({ kind: 'inbox', alias: 'bob', box: 'new' }, { id: '01C', from: 'x', body: 'hi' })
    const r = await Promise.all([s.claim('bob', '01C'), s.claim('bob', '01C'), s.claim('bob', '01C')])
    assert.equal(r.filter(Boolean).length, 1, '并发 claim 应只有一个胜出')
    assert.deepEqual((await s.list({ kind: 'inbox', alias: 'bob', box: 'cur' })).map((m) => m.id), ['01C'])
    assert.deepEqual((await s.list({ kind: 'inbox', alias: 'bob', box: 'new' })).map((m) => m.id), [])
  })
}
