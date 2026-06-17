import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeSelf, readSelf } from '../common/lib/identity.mjs'
import { selfFile, canonicalizeTarget } from '../common/lib/paths.mjs'
import { atomicWriteJson } from '../common/lib/store.mjs'
import { lockAcquire, lockRelease, lockList, lockFree, lockHolder, gcLocks } from '../common/lib/locks.mjs'
import { onlineAliases } from '../common/lib/sessions.mjs'
import { registerActive, registerRaw } from './helpers.mjs'

// 域层 API 现按 (ns, canonical) 工作；规范化在边界（canonicalizeTarget，单测见 lockprims）。
// 这些 helper 用 {op}/{path} 原料构 target 再调，覆盖 op 与 path 两命名空间。
const acq = (raw, alias, opts) => { const t = canonicalizeTarget(raw); return lockAcquire(t.ns, t.canonical, alias, opts) }
const rel = (raw, alias) => { const t = canonicalizeTarget(raw); return lockRelease(t.ns, t.canonical, alias) }
const free = (raw, now) => { const t = canonicalizeTarget(raw); return lockFree(t.ns, t.canonical, now) }
const holderOf = (raw, now) => { const t = canonicalizeTarget(raw); return lockHolder(t.ns, t.canonical, now) }

beforeEach(() => {
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  process.env.CLAUDE_CONFIG_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-')))
  delete process.env.NEIGHBORS_DIR
})
const online = (alias, sid) => registerActive(alias, sid) // 活 pid + 新鲜 beat（返回 promise，调用处 await）
const ageBeat = async (sid, ms) => { const s = await readSelf(sid); atomicWriteJson(selfFile(sid), { ...s, beat_ts: new Date(Date.now() - ms).toISOString() }) }

test('acquire 新资源 → 持有 + 规范化', async () => {
  await online('amber-fox', 'sA')
  const r = await acq({ path: 'src/auth/' }, 'amber-fox')
  assert.equal(r.held, true); assert.equal(r.resource, 'src/auth'); assert.equal(r.ns, 'path')
})
test('同资源被他人持有 → 未持有，返回持有者', async () => {
  await online('amber-fox', 'sA'); await online('jade-owl', 'sB')
  assert.equal((await acq({ path: 'src/auth' }, 'amber-fox')).held, true)
  const r = await acq({ path: 'src/auth' }, 'jade-owl')
  assert.equal(r.held, false); assert.equal(r.holder, 'amber-fox')
})
test('重叠（父子）冲突；不重叠可并持', async () => {
  await online('amber-fox', 'sA'); await online('jade-owl', 'sB')
  await acq({ path: 'src/auth' }, 'amber-fox')
  assert.equal((await acq({ path: 'src/auth/login' }, 'jade-owl')).held, false, '子区段应冲突')
  assert.equal((await acq({ path: 'src/api' }, 'jade-owl')).held, true, '不重叠可并持')
})
test('op 命名空间：同名冲突、异名可并持', async () => {
  await online('amber-fox', 'sA'); await online('jade-owl', 'sB')
  assert.equal((await acq({ op: 'deploy' }, 'amber-fox')).held, true)
  assert.equal((await acq({ op: 'deploy' }, 'jade-owl')).held, false, '同名 op 冲突')
  assert.equal((await acq({ op: 'migrate' }, 'jade-owl')).held, true, '异名 op 可并持')
})
test('op 与 path 跨命名空间互不冲突', async () => {
  await online('amber-fox', 'sA'); await online('jade-owl', 'sB')
  assert.equal((await acq({ op: 'deploy' }, 'amber-fox')).held, true)
  assert.equal((await acq({ path: 'deploy' }, 'jade-owl')).held, true, 'op:deploy 与 path:deploy 不冲突')
})
test('重入：同持有者重取同资源 → 持有(reentrant)', async () => {
  await online('amber-fox', 'sA')
  await acq({ path: 'src/auth' }, 'amber-fox')
  const r = await acq({ path: 'src/auth' }, 'amber-fox')
  assert.equal(r.held, true); assert.equal(r.reentrant, true)
})
test('持有者 DEAD → 锁被回收，他人可获', async () => {
  await writeSelf('sDead', 'ghost'); registerRaw('sDead', process.env.NEIGHBORS_PROJECT_DIR, 2 ** 30) // 死 pid
  assert.equal((await acq({ path: 'src/auth' }, 'ghost')).held, true) // ghost 建锁（建后即 DEAD）
  await online('amber-fox', 'sA')
  assert.equal((await acq({ path: 'src/auth' }, 'amber-fox')).held, true, 'DEAD 持有者锁应被回收')
})
test('纯-beat DEAD（无注册表项 + beat_ts 超 SESSION_DEAD_TTL）→ 锁被回收 [M4 跨机分支]', async () => {
  await writeSelf('sFar', 'phantom') // 仅 .self，无 registerRaw/registerActive → 无 PID 注册表项
  assert.equal((await acq({ path: 'src/auth' }, 'phantom')).held, true) // 建锁（此刻 beat 新鲜）
  await ageBeat('sFar', 3600_000) // beat_ts 改为 1 小时前，超默认 1800s 宽窗 → 纯-beat DEAD
  assert.deepEqual(await onlineAliases(), [], 'phantom 应被排除出可寻址集（DEAD）')
  await online('amber-fox', 'sA')
  assert.equal((await acq({ path: 'src/auth' }, 'amber-fox')).held, true, '纯-beat DEAD 持有者锁应被回收')
})
test('遗弃：持有者 beat 超 LOCK_HOLD_TTL → 回收', async () => {
  await online('amber-fox', 'sA'); await online('jade-owl', 'sB')
  await acq({ path: 'src/auth' }, 'amber-fox')
  await ageBeat('sA', 7200_000) // 2 小时前，超默认 1800s
  assert.equal((await acq({ path: 'src/auth' }, 'jade-owl')).held, true, '遗弃锁应被回收')
})
test('release：持有者可释放、非持有者不可；释放后他人可获', async () => {
  await online('amber-fox', 'sA'); await online('jade-owl', 'sB')
  await acq({ path: 'src/auth' }, 'amber-fox')
  assert.equal((await rel({ path: 'src/auth' }, 'jade-owl')).released, false)
  assert.equal((await rel({ path: 'src/auth' }, 'amber-fox')).released, true)
  assert.equal((await acq({ path: 'src/auth' }, 'jade-owl')).held, true)
})
test('lockFree / lockHolder / lockList', async () => {
  await online('amber-fox', 'sA')
  assert.equal(await free({ path: 'src/auth' }), true); assert.equal(await holderOf({ path: 'src/auth' }), null)
  await acq({ path: 'src/auth' }, 'amber-fox', { note: '改登录' })
  assert.equal(await free({ path: 'src/auth' }), false)
  assert.equal(await free({ path: 'src/auth/x' }), false, '重叠也算不空闲')
  assert.equal(await free({ path: 'src/api' }), true)
  assert.equal(await holderOf({ path: 'src/auth/x' }), 'amber-fox')
  const list = await lockList()
  assert.equal(list.length, 1)
  assert.equal(list[0].resource, 'src/auth'); assert.equal(list[0].ns, 'path'); assert.equal(list[0].holder, 'amber-fox'); assert.equal(list[0].note, '改登录')
})
test('gcLocks：清可回收（DEAD）锁', async () => {
  await writeSelf('sDead', 'ghost'); registerRaw('sDead', process.env.NEIGHBORS_PROJECT_DIR, 2 ** 30)
  await acq({ path: 'src/auth' }, 'ghost')
  await online('amber-fox', 'sA')
  assert.equal((await lockList()).length, 0, 'DEAD 锁不计入 live list')
  await gcLocks()
  assert.equal(await free({ path: 'src/auth' }), true, 'gc 后锁文件已清')
})
test('非法 path → canonicalizeTarget 抛', async () => {
  await online('amber-fox', 'sA')
  assert.throws(() => canonicalizeTarget({ path: '../escape' }))
})
