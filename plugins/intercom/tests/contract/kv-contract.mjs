// tests/contract/kv-contract.mjs
import assert from 'node:assert/strict'

// getStore: () => KVStore（每个 test 前已切换到隔离环境）
export function kvContract(test, label, getStore) {
  test(`[${label}] put/get 往返；get 缺失返回 null`, async () => {
    const s = getStore()
    assert.equal(await s.get({ ns: 'cursor', id: 's1' }), null)
    await s.put({ ns: 'cursor', id: 's1' }, { broadcast: '01A' })
    assert.deepEqual(await s.get({ ns: 'cursor', id: 's1' }), { broadcast: '01A' })
  })
  test(`[${label}] patch 字段合并，保留其它字段`, async () => {
    const s = getStore()
    await s.put({ ns: 'self', id: 's1' }, { alias: 'a', session_id: 's1' })
    await s.patch({ ns: 'self', id: 's1' }, { state: 'active' })
    assert.deepEqual(await s.get({ ns: 'self', id: 's1' }), { alias: 'a', session_id: 's1', state: 'active' })
  })
  test(`[${label}] casNumber 仅在期望值匹配时写入`, async () => {
    const s = getStore()
    await s.put({ ns: 'cursor', id: 's1' }, { broadcast: 5 })
    assert.equal(await s.casNumber({ ns: 'cursor', id: 's1' }, 'broadcast', 5, 9), true)
    assert.equal((await s.get({ ns: 'cursor', id: 's1' })).broadcast, 9)
    assert.equal(await s.casNumber({ ns: 'cursor', id: 's1' }, 'broadcast', 5, 1), false)
    assert.equal((await s.get({ ns: 'cursor', id: 's1' })).broadcast, 9)
  })
  test(`[${label}] incr 从缺失起算为 1，再增为 2`, async () => {
    const s = getStore()
    assert.equal(await s.incr({ ns: 'cont', id: 's1' }, 'n'), 1)
    assert.equal(await s.incr({ ns: 'cont', id: 's1' }, 'n'), 2)
  })
  test(`[${label}] delete 后 get 为 null`, async () => {
    const s = getStore()
    await s.put({ ns: 'status', id: 'a' }, { text: 'hi' })
    await s.delete({ ns: 'status', id: 'a' })
    assert.equal(await s.get({ ns: 'status', id: 'a' }), null)
  })
  test(`[${label}] list 枚举 namespace 下记录`, async () => {
    const s = getStore()
    await s.put({ ns: 'status', id: 'a' }, { text: 'x' })
    await s.put({ ns: 'status', id: 'b' }, { text: 'y' })
    const ids = (await s.list('status')).map((e) => e.id).sort()
    assert.deepEqual(ids, ['a', 'b'])
  })
  test(`[${label}] createIfAbsent：首建 true 落盘；已存在 false 不覆盖`, async () => {
    const s = getStore()
    assert.equal(await s.createIfAbsent({ ns: 'status', id: 'a' }, { v: 1, lease: 'L1' }), true)
    assert.deepEqual(await s.get({ ns: 'status', id: 'a' }), { v: 1, lease: 'L1' })
    assert.equal(await s.createIfAbsent({ ns: 'status', id: 'a' }, { v: 2, lease: 'L2' }), false)
    assert.equal((await s.get({ ns: 'status', id: 'a' })).v, 1) // 不覆盖既有
  })
  test(`[${label}] casDelete：缺失→false；字段不符→false 不删；匹配→删返回 true`, async () => {
    const s = getStore()
    assert.equal(await s.casDelete({ ns: 'status', id: 'ghost' }, 'lease', 'L1'), false) // 缺失早退
    await s.createIfAbsent({ ns: 'status', id: 'a' }, { v: 1, lease: 'L1' })
    assert.equal(await s.casDelete({ ns: 'status', id: 'a' }, 'lease', 'WRONG'), false) // 守卫不符
    assert.deepEqual(await s.get({ ns: 'status', id: 'a' }), { v: 1, lease: 'L1' }) // 未删
    assert.equal(await s.casDelete({ ns: 'status', id: 'a' }, 'lease', 'L1'), true) // 匹配→删
    assert.equal(await s.get({ ns: 'status', id: 'a' }), null)
  })
}
