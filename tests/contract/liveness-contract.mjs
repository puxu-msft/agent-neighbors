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
}
