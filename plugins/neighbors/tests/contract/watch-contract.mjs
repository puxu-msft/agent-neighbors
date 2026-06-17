// tests/contract/watch-contract.mjs
import assert from 'node:assert/strict'

// makeTarget(): 返回一个可被 trigger() 触发变更的目标路径；trigger(): 制造一次变更使 predicate 翻真
export function watchContract(test, label, getPort, makeTarget, trigger) {
  test(`[${label}] 谓词预检为真 → preexisting`, async () => {
    const p = getPort()
    const { why } = await p.waitForChange({ targets: [], predicate: () => true, timeoutMs: 1000 })
    assert.equal(why, 'preexisting')
  })
  test(`[${label}] 超时 → timeout`, async () => {
    const p = getPort()
    const { why } = await p.waitForChange({ targets: [], predicate: () => false, timeoutMs: 80 })
    assert.equal(why, 'timeout')
  })
  test(`[${label}] onTick 返回字符串 → 以该原因早退`, async () => {
    const p = getPort()
    let n = 0
    const { why } = await p.waitForChange({ targets: [], predicate: () => false, tickMs: 250, timeoutMs: 5000, onTick: () => (++n >= 1 ? 'session-gone' : null) })
    assert.equal(why, 'session-gone')
  })
  test(`[${label}] 变更后谓词翻真 → change`, async () => {
    const p = getPort()
    const target = makeTarget()
    let ready = false
    const pr = p.waitForChange({ targets: [target], predicate: () => ready, tickMs: 250, timeoutMs: 5000 })
    setTimeout(() => { ready = true; trigger(target) }, 60)
    assert.equal((await pr).why, 'change')
  })
}
