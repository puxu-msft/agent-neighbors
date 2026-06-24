// tests/contract/lock-contract.mjs
import assert from 'node:assert/strict'

export function lockContract(test, label, getStore) {
  test(`[${label}] tryCreate 首建为 true，存在则 false`, async () => {
    const s = getStore()
    assert.equal(await s.tryCreate('L1', { lease: 'a', holder: 'x' }), true)
    assert.equal(await s.tryCreate('L1', { lease: 'b', holder: 'y' }), false)
  })
  test(`[${label}] read / list`, async () => {
    const s = getStore()
    await s.tryCreate('L1', { lease: 'a', resource: 'r1' })
    assert.equal((await s.read('L1')).resource, 'r1')
    assert.deepEqual((await s.list()).map((x) => x.id), ['L1'])
    assert.equal(await s.read('nope'), null)
  })
  test(`[${label}] remove 仅持有者（lease 匹配）可释放`, async () => {
    const s = getStore()
    await s.tryCreate('L1', { lease: 'a' })
    await s.remove('L1', 'wrong')
    assert.notEqual(await s.read('L1'), null)
    await s.remove('L1', 'a')
    assert.equal(await s.read('L1'), null)
  })
  test(`[${label}] steal 防 ABA：lease 不匹配不删（删的是观测到的那一代）`, async () => {
    const s = getStore()
    await s.tryCreate('L1', { lease: 'gen1' })
    await s.steal('L1', 'gen0')
    assert.notEqual(await s.read('L1'), null)
    await s.steal('L1', 'gen1')
    assert.equal(await s.read('L1'), null)
  })
  test(`[${label}] steal 幂等：对不存在的 id 无害`, async () => {
    const s = getStore()
    await s.steal('ghost', 'x')
  })
  // ── 锁订阅（subscribe/unsubscribe/listSubscribers/listSubLockIds）──
  test(`[${label}] subscribe/listSubscribers：登记 + FIFO 序（按 ts）`, async () => {
    const s = getStore()
    await s.subscribe('L1', { alias: 'bob', sid: 's2', ts: 200 })
    await s.subscribe('L1', { alias: 'amy', sid: 's1', ts: 100 })
    const subs = await s.listSubscribers('L1')
    assert.deepEqual(subs.map((x) => x.sid), ['s1', 's2'], 'FIFO：早 ts 优先')
    assert.equal(subs[0].alias, 'amy')
  })
  test(`[${label}] subscribe 同 sid 幂等覆盖（不重复）`, async () => {
    const s = getStore()
    await s.subscribe('L1', { alias: 'amy', sid: 's1', ts: 100 })
    await s.subscribe('L1', { alias: 'amy', sid: 's1', ts: 150 })
    assert.equal((await s.listSubscribers('L1')).length, 1)
  })
  test(`[${label}] unsubscribe：移除指定 sid，其余保留；空后 listSubLockIds 不含该 id`, async () => {
    const s = getStore()
    await s.subscribe('L1', { alias: 'amy', sid: 's1', ts: 100 })
    await s.subscribe('L1', { alias: 'bob', sid: 's2', ts: 200 })
    await s.unsubscribe('L1', 's1')
    assert.deepEqual((await s.listSubscribers('L1')).map((x) => x.sid), ['s2'])
    await s.unsubscribe('L1', 's2')
    assert.deepEqual(await s.listSubscribers('L1'), [])
    assert.ok(!(await s.listSubLockIds()).includes('L1'), '空订阅后该 id 不再列出')
  })
  test(`[${label}] listSubLockIds：列出有订阅者的锁 id；无则空`, async () => {
    const s = getStore()
    assert.deepEqual(await s.listSubLockIds(), [])
    await s.subscribe('L1', { alias: 'amy', sid: 's1', ts: 100 })
    await s.subscribe('L2', { alias: 'bob', sid: 's2', ts: 200 })
    assert.deepEqual((await s.listSubLockIds()).sort(), ['L1', 'L2'])
  })
  test(`[${label}] listSubscribers 未知 id → 空数组`, async () => {
    assert.deepEqual(await getStore().listSubscribers('nope'), [])
  })
  // ── 原子交接（handoff）── 阶段5 签名：handoff(id, lease, newHolderSid, newHolderAlias, newLease, newTs)。
  test(`[${label}] handoff：lease 匹配 → 改 holder_sid/holder_alias/lease/acquired_ts + 清 note；旧 lease 失效`, async () => {
    const s = getStore()
    await s.tryCreate('L1', { resource: 'r', ns: 'path', holder_sid: 'sx', holder_alias: 'x', lease: 'a', acquired_ts: 't0', note: 'mine' })
    const r = await s.handoff('L1', 'a', 'sy', 'y', 'b', 't1')
    assert.equal(r.handed, true)
    const rec = await s.read('L1')
    assert.equal(rec.holder_sid, 'sy', '身份落新 sid'); assert.equal(rec.holder_alias, 'y'); assert.equal(rec.lease, 'b'); assert.equal(rec.acquired_ts, 't1')
    assert.ok(!('note' in rec) || rec.note == null, 'note 已清')
    // 旧 lease 'a' 已失效：旧持有者用旧 lease remove 不动新锁
    await s.remove('L1', 'a')
    assert.ok(await s.read('L1'), '旧 lease remove 不应删掉交接后的锁')
    await s.remove('L1', 'b')
    assert.equal(await s.read('L1'), null, '新 lease 可释放')
  })
  test(`[${label}] handoff：lease 不符 → {handed:false}，记录不变`, async () => {
    const s = getStore()
    await s.tryCreate('L1', { resource: 'r', ns: 'path', holder_sid: 'sx', holder_alias: 'x', lease: 'a' })
    const r = await s.handoff('L1', 'WRONG', 'sy', 'y', 'b', 't1')
    assert.equal(r.handed, false)
    assert.equal((await s.read('L1')).holder_alias, 'x', '不变')
  })
  test(`[${label}] handoff：锁不存在 → {handed:false}（不复活幽灵锁）`, async () => {
    const s = getStore()
    const r = await s.handoff('ghost', 'a', 'sy', 'y', 'b', 't1')
    assert.equal(r.handed, false)
    assert.equal(await s.read('ghost'), null, '不应建出幽灵锁')
  })
}
