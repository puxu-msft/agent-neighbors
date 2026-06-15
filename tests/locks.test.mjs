import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeSelf, readSelf } from '../scripts/lib/identity.mjs'
import { selfFile } from '../scripts/lib/paths.mjs'
import { atomicWriteJson } from '../scripts/lib/store.mjs'
import { lockAcquire, lockRelease, lockList, lockFree, lockHolder, gcLocks } from '../scripts/lib/locks.mjs'
import { registerActive, registerRaw } from './helpers.mjs'

beforeEach(() => {
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  process.env.CLAUDE_CONFIG_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-')))
  delete process.env.NEIGHBORS_DIR
})
const online = (alias, sid) => registerActive(alias, sid) // 活 pid + 新鲜 beat
const ageBeat = (sid, ms) => { const s = readSelf(sid); atomicWriteJson(selfFile(sid), { ...s, beat_ts: new Date(Date.now() - ms).toISOString() }) }

test('acquire 新资源 → 持有 + 规范化', () => {
  online('amber-fox', 'sA')
  const r = lockAcquire('src/auth/', 'amber-fox')
  assert.equal(r.held, true); assert.equal(r.resource, 'src/auth')
})
test('同资源被他人持有 → 未持有，返回持有者', () => {
  online('amber-fox', 'sA'); online('jade-owl', 'sB')
  assert.equal(lockAcquire('src/auth', 'amber-fox').held, true)
  const r = lockAcquire('src/auth', 'jade-owl')
  assert.equal(r.held, false); assert.equal(r.holder, 'amber-fox')
})
test('重叠（父子）冲突；不重叠可并持', () => {
  online('amber-fox', 'sA'); online('jade-owl', 'sB')
  lockAcquire('src/auth', 'amber-fox')
  assert.equal(lockAcquire('src/auth/login', 'jade-owl').held, false, '子区段应冲突')
  assert.equal(lockAcquire('src/api', 'jade-owl').held, true, '不重叠可并持')
})
test('重入：同持有者重取同资源 → 持有(reentrant)', () => {
  online('amber-fox', 'sA')
  lockAcquire('src/auth', 'amber-fox')
  const r = lockAcquire('src/auth', 'amber-fox')
  assert.equal(r.held, true); assert.equal(r.reentrant, true)
})
test('持有者 DEAD → 锁被回收，他人可获', () => {
  writeSelf('sDead', 'ghost'); registerRaw('sDead', process.env.NEIGHBORS_PROJECT_DIR, 2 ** 30) // 死 pid
  assert.equal(lockAcquire('src/auth', 'ghost').held, true) // ghost 建锁（建后即 DEAD）
  online('amber-fox', 'sA')
  assert.equal(lockAcquire('src/auth', 'amber-fox').held, true, 'DEAD 持有者锁应被回收')
})
test('遗弃：持有者 beat 超 LOCK_HOLD_TTL → 回收', () => {
  online('amber-fox', 'sA'); online('jade-owl', 'sB')
  lockAcquire('src/auth', 'amber-fox')
  ageBeat('sA', 7200_000) // 2 小时前，超默认 1800s
  assert.equal(lockAcquire('src/auth', 'jade-owl').held, true, '遗弃锁应被回收')
})
test('release：持有者可释放、非持有者不可；释放后他人可获', () => {
  online('amber-fox', 'sA'); online('jade-owl', 'sB')
  lockAcquire('src/auth', 'amber-fox')
  assert.equal(lockRelease('src/auth', 'jade-owl').released, false)
  assert.equal(lockRelease('src/auth', 'amber-fox').released, true)
  assert.equal(lockAcquire('src/auth', 'jade-owl').held, true)
})
test('lockFree / lockHolder / lockList', () => {
  online('amber-fox', 'sA')
  assert.equal(lockFree('src/auth'), true); assert.equal(lockHolder('src/auth'), null)
  lockAcquire('src/auth', 'amber-fox', { note: '改登录' })
  assert.equal(lockFree('src/auth'), false)
  assert.equal(lockFree('src/auth/x'), false, '重叠也算不空闲')
  assert.equal(lockFree('src/api'), true)
  assert.equal(lockHolder('src/auth/x'), 'amber-fox')
  const list = lockList()
  assert.equal(list.length, 1)
  assert.equal(list[0].resource, 'src/auth'); assert.equal(list[0].holder, 'amber-fox'); assert.equal(list[0].note, '改登录')
})
test('gcLocks：清可回收（DEAD）锁', () => {
  writeSelf('sDead', 'ghost'); registerRaw('sDead', process.env.NEIGHBORS_PROJECT_DIR, 2 ** 30)
  lockAcquire('src/auth', 'ghost')
  online('amber-fox', 'sA')
  assert.equal(lockList().length, 0, 'DEAD 锁不计入 live list')
  gcLocks()
  assert.equal(lockFree('src/auth'), true, 'gc 后锁文件已清')
})
test('非法 resource → 抛', () => {
  online('amber-fox', 'sA')
  assert.throws(() => lockAcquire('../escape', 'amber-fox'))
})
