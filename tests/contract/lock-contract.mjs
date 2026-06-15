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
}
