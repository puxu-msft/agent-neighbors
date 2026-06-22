// tests/contract/liveness-contract.mjs
import assert from 'node:assert/strict'

// seed(sid, alias): 由各后端在 beat 前播种 .self（FS = writeSelf；Redis 阶段同义）。
// seed 可能是 async（FS writeSelf 现为 async）→ 一律 await，确保 .self 在 beat 前落盘。
export function livenessContract(test, label, getStore, seed) {
  test(`[${label}] beat 后 freshness 接近 0；无记录返回 null`, async () => {
    const s = getStore()
    assert.equal(await s.freshness('s1'), null)
    await seed('s1', 'alice')
    await s.beat('s1', { state: 'active' })
    const age = await s.freshness('s1')
    assert.equal(typeof age, 'number')
    assert.equal(age >= 0 && age < 2000, true)
  })
  test(`[${label}] listFresh 枚举已 beat 会话（含 alias + ageMs）`, async () => {
    const s = getStore()
    await seed('s1', 'alice'); await s.beat('s1')
    const fresh = await s.listFresh()
    const rec = fresh.find((r) => r.sid === 's1')
    assert.ok(rec, '应枚举到 s1')
    assert.equal(rec.alias, 'alice')
    assert.equal(typeof rec.ageMs, 'number')
  })
  test(`[${label}] beat 在 .self 未播种时为 no-op`, async () => {
    const s = getStore()
    await s.beat('ghost')
    assert.equal(await s.freshness('ghost'), null)
  })
  test(`[${label}] register：原子建记录 + 即时 beat_ts（无单独 beat 即 freshness≈0；根因消除 seed-then-crash 孤儿）`, async () => {
    const s = getStore()
    assert.equal(await s.freshness('s1'), null)
    await s.register('s1', { alias: 'alice', session_id: 's1', ts: '2020-01-01T00:00:00.000Z', state: 'active' })
    const age = await s.freshness('s1')
    assert.equal(typeof age, 'number')
    assert.equal(age >= 0 && age < 2000, true, 'register 即建 fresh beat_ts')
    const rec = (await s.listFresh()).find((r) => r.sid === 's1')
    assert.ok(rec, 'register 后 listFresh 应见之')
    assert.equal(rec.alias, 'alice')
    assert.equal(typeof rec.ageMs, 'number')
    assert.equal(rec.ts, '2020-01-01T00:00:00.000Z', 'listFresh 发射 seed ts（供 gc 对无-beat 记录 ts 兜底回收）')
  })
  test(`[${label}] register：覆盖刷新（resume 再调 → beat_ts 仍新鲜）`, async () => {
    const s = getStore()
    await s.register('s1', { alias: 'alice', session_id: 's1', state: 'active' })
    await s.register('s1', { alias: 'alice', session_id: 's1', state: 'active' }) // resume
    const age = await s.freshness('s1')
    assert.equal(age >= 0 && age < 2000, true, 'resume 刷新 beat_ts → 仍新鲜')
  })
}
