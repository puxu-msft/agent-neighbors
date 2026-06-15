import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureDirs, ensureInbox, inboxNew, inboxTmp, inboxCur } from '../scripts/lib/paths.mjs'
import { writeMessage } from '../scripts/lib/store.mjs'
import { runCondition } from '../scripts/lib/watch.mjs'
import { hasReply } from '../scripts/lib/deliver.mjs'

beforeEach(() => {
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  delete process.env.NEIGHBORS_DIR
  ensureDirs(); ensureInbox('amber-fox')
})
const msg = (id, reply_to) => ({ id, ts: 't', from: 'jade-owl', to: 'amber-fox', body: 'r', reply_to })

test('runCondition：谓词预先满足 → whyPreexisting', async () => {
  const r = await runCondition('s', { predicate: () => true, whyPreexisting: 'pre', timeoutMs: 500 })
  assert.equal(r.why, 'pre')
})
test('runCondition：无满足 → timeout', async () => {
  const r = await runCondition('s', { predicate: () => false, timeoutMs: 80 })
  assert.equal(r.why, 'timeout')
})
test('runCondition：tick 早退（onTick 返回非空）', async () => {
  let n = 0
  const r = await runCondition('s', { predicate: () => false, timeoutMs: 5000, tickMs: 15, onTick: () => (++n >= 2 ? 'gone' : null) })
  assert.equal(r.why, 'gone')
})
test('runCondition：tick 复查谓词命中（+ onTick 打拍副作用在跑）', async () => {
  let ticks = 0, flip = false
  setTimeout(() => { flip = true }, 40)
  const r = await runCondition('s', { predicate: () => flip, timeoutMs: 5000, tickMs: 15, onTick: () => { ticks++; return null }, whyMet: 'met' })
  assert.equal(r.why, 'met'); assert.ok(ticks >= 1, 'onTick 应已执行（打拍点）')
})

test('hasReply：new 或 cur 有 reply_to===reqId 即真', () => {
  assert.equal(hasReply('amber-fox', '01REQ'), false)
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'), msg('02A', '01REQ'))
  assert.equal(hasReply('amber-fox', '01REQ'), true)
  assert.equal(hasReply('amber-fox', 'other'), false)
})
test('hasReply：应答已被移到 cur 仍能判出（不漏）', () => {
  writeMessage(inboxCur('amber-fox'), inboxTmp('amber-fox'), msg('02B', '01REQ'))
  assert.equal(hasReply('amber-fox', '01REQ'), true)
})
