// tests/migrate-fs-to-redis.test.mjs
// 自包含 fs→redis 迁移工具的纯函数单测(临时夹具 + 内存 fake 端口,零真 redis)。
// 工具解耦于已删的 FS 后端适配器:直读 fs 原始文件 + 经当前 redis 端口写。
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildAliasSidMap, buildPlan, applyPlan } from '../scripts/migrate-fs-to-redis.mjs'

let dir
function seed(rel, obj) {
  const full = join(dir, rel)
  mkdirSync(join(full, '..'), { recursive: true })
  writeFileSync(full, JSON.stringify(obj))
}
beforeEach(() => { dir = realpathSync(mkdtempSync(join(tmpdir(), 'mig-'))) })

function fakeMessageStore() {
  const boxes = new Map(); let seq = 0
  const k = ({ sid, box = 'new' }) => `${sid}:${box}`
  return {
    _boxes: boxes,
    async list(ch) { return (boxes.get(k(ch)) || []).map((m) => ({ ...m })) },
    async post(ch, msg) { const kk = k(ch); const a = boxes.get(kk) || []; a.push({ ...msg, _order: ++seq }); boxes.set(kk, a); return { order: seq } },
  }
}
function fakeSessionStore() {
  const st = new Map(); const self = new Map()
  return {
    _st: st, _self: self,
    async getStatus(sid) { return st.has(sid) ? st.get(sid) : null },
    async setStatus(sid, rec) { st.set(sid, rec) },
    async readSelf(sid) { return self.has(sid) ? self.get(sid) : null },
    async writeSelfRaw(sid, rec) { self.set(sid, rec) },
  }
}
function fakeAliasStore() {
  const m = new Map()
  return { _m: m, async read(a) { return m.has(a) ? m.get(a) : null }, async claim(a, rec) { if (m.has(a)) return false; m.set(a, rec); return true } }
}

test('buildAliasSidMap:别名复用取最新 ts 的 sid', () => {
  const map = buildAliasSidMap([
    { alias: 'amber-bear', session_id: 'sid-old', ts: '2026-06-13T08:00:00.000Z' },
    { alias: 'amber-bear', session_id: 'sid-new', ts: '2026-06-13T23:00:00.000Z' },
    { alias: 'azure-crane', session_id: 'sid-c', ts: '2026-06-14T00:00:00.000Z' },
  ])
  assert.equal(map.get('amber-bear'), 'sid-new')
  assert.equal(map.get('azure-crane'), 'sid-c')
})

test('buildPlan:inbox/status 按收件别名→sid;复用别名归最新 sid;字段保真', () => {
  seed('.self/sid-new.json', { alias: 'amber-bear', session_id: 'sid-new', ts: '2026-06-13T23:00:00.000Z' })
  seed('.self/sid-old.json', { alias: 'amber-bear', session_id: 'sid-old', ts: '2026-06-13T08:00:00.000Z' })
  seed('inbox/amber-bear/new/01N1.json', { id: '01N1', from: 'x', to: 'amber-bear', body: 'unread', expects_reply: true })
  seed('inbox/amber-bear/cur/01C1.json', { id: '01C1', from: 'y', to: 'amber-bear', body: 'read', claimed_ts: 'tcc' })
  seed('status/amber-bear.json', { alias: 'amber-bear', text: '干活', ts: 'ts1' })

  const plan = buildPlan(dir)
  assert.equal(plan.aliasToSid.get('amber-bear'), 'sid-new')
  // inbox ops 归到 sid-new,各归箱,字段保真
  const inN = plan.inboxOps.find((o) => o.box === 'new'); const inC = plan.inboxOps.find((o) => o.box === 'cur')
  assert.equal(inN.sid, 'sid-new'); assert.equal(inN.msg.expects_reply, true)
  assert.equal(inC.sid, 'sid-new'); assert.equal(inC.msg.claimed_ts, 'tcc')
  // status op
  assert.deepEqual(plan.statusOps[0], { sid: 'sid-new', alias: 'amber-bear', rec: { alias: 'amber-bear', text: '干活', ts: 'ts1' } })
  // claim
  assert.deepEqual(plan.claims.find((c) => c.alias === 'amber-bear'), { alias: 'amber-bear', sid: 'sid-new' })
  assert.equal(plan.counts.inboxNew, 1); assert.equal(plan.counts.inboxCur, 1); assert.equal(plan.counts.status, 1)
})

test('buildPlan:self 身份记录——全部 .self 都迁(含复用别名旧 sid),beat_ts ISO→数值 epoch-ms', () => {
  seed('.self/sid-new.json', { alias: 'amber-bear', session_id: 'sid-new', ts: '2026-06-13T23:00:00.000Z', beat_ts: '2026-06-13T23:05:00.000Z', state: 'active' })
  seed('.self/sid-old.json', { alias: 'amber-bear', session_id: 'sid-old', ts: '2026-06-13T08:00:00.000Z', beat_ts: '2026-06-13T08:05:00.000Z', state: 'active' })
  const plan = buildPlan(dir)
  assert.equal(plan.counts.self, 2, '复用别名的两个 sid 都写身份记录')
  const newOp = plan.selfOps.find((o) => o.sid === 'sid-new'); const oldOp = plan.selfOps.find((o) => o.sid === 'sid-old')
  assert.equal(newOp.rec.alias, 'amber-bear'); assert.equal(oldOp.rec.alias, 'amber-bear')
  assert.equal(newOp.rec.beat_ts, Date.parse('2026-06-13T23:05:00.000Z'), 'beat_ts 应为数值 epoch-ms(Lua 算术需要)')
  assert.equal(typeof newOp.rec.beat_ts, 'number')
  assert.equal(newOp.rec.session_id, 'sid-new')
})

test('applyPlan:写 self 身份记录;幂等重跑 skip;dryRun 零写', async () => {
  const ports = { message: fakeMessageStore(), session: fakeSessionStore(), alias: fakeAliasStore() }
  const plan = {
    aliasToSid: new Map([['a', 's1']]),
    selfOps: [{ sid: 's1', rec: { alias: 'a', session_id: 's1', ts: 'z', state: 'active', beat_ts: 123 } }],
    inboxOps: [], statusOps: [], claims: [],
    skipped: { inboxAliases: [], statusAliases: [], noId: 0 },
    counts: { self: 1, inboxNew: 0, inboxCur: 0, status: 0, claims: 0 },
  }
  const dry = await applyPlan(plan, ports, true)
  assert.deepEqual(dry.self, { migrated: 1, skipped: 0 })
  assert.equal(await ports.session.readSelf('s1'), null, 'dryRun 不写 self')
  await applyPlan(plan, ports, false)
  assert.deepEqual((await ports.session.readSelf('s1')), { alias: 'a', session_id: 's1', ts: 'z', state: 'active', beat_ts: 123 })
  const second = await applyPlan(plan, ports, false)
  assert.deepEqual(second.self, { migrated: 0, skipped: 1 }, '重跑 self 全 skip')
})

test('buildPlan:inbox 别名无 .self 映射 → 记入 skipped、不进 ops', () => {
  seed('inbox/orphan-fox/new/01X.json', { id: '01X', from: 'a', to: 'orphan-fox', body: 'x' })
  const plan = buildPlan(dir)
  assert.equal(plan.inboxOps.length, 0)
  assert.ok(plan.skipped.inboxAliases.includes('orphan-fox'))
})

test('buildPlan:缺 id 的消息不放行(防 redis member 坍缩)、计入 skipped.noId', () => {
  seed('.self/sid-a.json', { alias: 'a', session_id: 'sid-a', ts: '2026-06-13T08:00:00.000Z' })
  seed('inbox/a/new/01OK.json', { id: '01OK', from: 'x', to: 'a', body: 'ok' })
  seed('inbox/a/new/noid.json', { from: 'x', to: 'a', body: 'no-id' }) // 无 id 字段
  const plan = buildPlan(dir)
  assert.equal(plan.counts.inboxNew, 1, '只放行有 id 的')
  assert.equal(plan.inboxOps[0].msg.id, '01OK')
  assert.equal(plan.skipped.noId, 1)
})

test('applyPlan:写 inbox(各归箱保 claimed_ts)/status/claim;计数正确', async () => {
  const ports = { message: fakeMessageStore(), session: fakeSessionStore(), alias: fakeAliasStore() }
  const plan = {
    aliasToSid: new Map([['amber-bear', 'sid-new']]),
    inboxOps: [
      { sid: 'sid-new', box: 'new', alias: 'amber-bear', msg: { id: '01N1', body: 'u' } },
      { sid: 'sid-new', box: 'cur', alias: 'amber-bear', msg: { id: '01C1', body: 'r', claimed_ts: 'tcc' } },
    ],
    statusOps: [{ sid: 'sid-new', alias: 'amber-bear', rec: { alias: 'amber-bear', text: 't', ts: 'z' } }],
    claims: [{ alias: 'amber-bear', sid: 'sid-new' }],
    skipped: { inboxAliases: [], statusAliases: [] },
    counts: { inboxNew: 1, inboxCur: 1, status: 1, claims: 1 },
  }
  const r = await applyPlan(plan, ports, false)
  assert.deepEqual(r.inbox, { migrated: 2, skipped: 0 })
  assert.deepEqual(r.status, { migrated: 1, skipped: 0 })
  assert.deepEqual(r.claims, { migrated: 1, skipped: 0 })
  const cur = await ports.message.list({ sid: 'sid-new', box: 'cur' })
  assert.equal(cur[0].claimed_ts, 'tcc')
  assert.equal((await ports.session.getStatus('sid-new')).text, 't')
  assert.equal((await ports.alias.read('amber-bear')).sid, 'sid-new')
})

test('applyPlan:幂等重跑全 skip;dryRun 零写', async () => {
  const ports = { message: fakeMessageStore(), session: fakeSessionStore(), alias: fakeAliasStore() }
  const plan = {
    aliasToSid: new Map([['a', 's1']]),
    inboxOps: [{ sid: 's1', box: 'new', alias: 'a', msg: { id: '01N', body: 'u' } }],
    statusOps: [{ sid: 's1', alias: 'a', rec: { alias: 'a', text: 't', ts: 'z' } }],
    claims: [{ alias: 'a', sid: 's1' }],
    skipped: { inboxAliases: [], statusAliases: [] },
    counts: { inboxNew: 1, inboxCur: 0, status: 1, claims: 1 },
  }
  // dryRun:零写
  const dry = await applyPlan(plan, ports, true)
  assert.deepEqual(dry.inbox, { migrated: 1, skipped: 0 })
  assert.equal((await ports.message.list({ sid: 's1', box: 'new' })).length, 0, 'dryRun 不写消息')
  assert.equal(await ports.session.getStatus('s1'), null, 'dryRun 不写 status')
  // 真写一遍
  await applyPlan(plan, ports, false)
  // 重跑全 skip
  const second = await applyPlan(plan, ports, false)
  assert.deepEqual(second.inbox, { migrated: 0, skipped: 1 })
  assert.deepEqual(second.status, { migrated: 0, skipped: 1 })
  assert.deepEqual(second.claims, { migrated: 0, skipped: 1 })
})
