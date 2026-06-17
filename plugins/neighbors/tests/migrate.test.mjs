// tests/migrate.test.mjs — core 与 CLI 纯函数单测(内存 fake 端口,默认 fs 基线,无需 redis)
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { migrateBroadcast } from '../scripts/migrate-fs-to-redis.mjs'
import { migrateInbox } from '../scripts/migrate-fs-to-redis.mjs'
import { migrateStatus, migrateFsToRedis } from '../scripts/migrate-fs-to-redis.mjs'
import { parseArgs, applyEnv } from '../scripts/migrate-fs-to-redis.mjs'
import { liveSessionsFrom } from '../scripts/migrate-fs-to-redis.mjs'

// 内存 fake MessageStore：按 channelKey 存数组;publish 盖递增 _order(模拟 Redis INCR seq)。
function fakeMessageStore() {
  const boxes = new Map() // channelKey -> [{...msg,_order}]
  let seq = 0
  const key = (ch) => ch.kind === 'broadcast' ? 'broadcast' : `inbox:${ch.alias}:${ch.box || 'new'}`
  return {
    _boxes: boxes,
    async list(ch) { return (boxes.get(key(ch)) || []).map((m) => ({ ...m })) },
    async listInboxAliases() {
      const set = new Set()
      for (const k of boxes.keys()) { const p = k.split(':'); if (p[0] === 'inbox') set.add(p[1]) }
      return [...set]
    },
    async publish(ch, msg) {
      const k = key(ch); const arr = boxes.get(k) || []
      arr.push({ ...msg, _order: ++seq }); boxes.set(k, arr); return { order: seq }
    },
  }
}

let source, target
beforeEach(() => { source = { message: fakeMessageStore(), kv: null }; target = { message: fakeMessageStore(), kv: null } })

test('广播按 ULID 升序搬、_order 重铸为递增数值、空目标全搬', async () => {
  // 故意乱序放入源
  await source.message.publish({ kind: 'broadcast' }, { id: '01HZC', body: 'b' })
  await source.message.publish({ kind: 'broadcast' }, { id: '01HZA', body: 'a' })
  await source.message.publish({ kind: 'broadcast' }, { id: '01HZB', body: 'c' })
  const r = await migrateBroadcast(source, target, false)
  assert.deepEqual(r, { migrated: 3, skipped: 0 })
  const got = await target.message.list({ kind: 'broadcast' })
  assert.deepEqual(got.map((m) => m.id), ['01HZA', '01HZB', '01HZC'], '应按 ULID 升序 publish')
  assert.ok(got.every((m) => typeof m._order === 'number'), '_order 应重铸为数值 seq')
  assert.ok(got[0]._order < got[1]._order && got[1]._order < got[2]._order, '_order 应单调递增')
})

test('广播跳已存 id(按 id 去重)', async () => {
  await source.message.publish({ kind: 'broadcast' }, { id: '01HZA', body: 'a' })
  await source.message.publish({ kind: 'broadcast' }, { id: '01HZB', body: 'b' })
  await target.message.publish({ kind: 'broadcast' }, { id: '01HZA', body: 'old' }) // 目标已有 A
  const r = await migrateBroadcast(source, target, false)
  assert.deepEqual(r, { migrated: 1, skipped: 1 })
  const ids = (await target.message.list({ kind: 'broadcast' })).map((m) => m.id).sort()
  assert.deepEqual(ids, ['01HZA', '01HZB'])
})

test('信箱 new/cur 各归正确箱、cur 保留 claimed_ts、按 ULID 升序', async () => {
  await source.message.publish({ kind: 'inbox', alias: 'amber-fox', box: 'new' }, { id: '01N2', body: 'unread' })
  await source.message.publish({ kind: 'inbox', alias: 'amber-fox', box: 'cur' }, { id: '01C1', body: 'read', claimed_ts: '2026-06-01T00:00:00.000Z' })
  const r = await migrateInbox(source, target, false)
  assert.equal(r.aliases, 1)
  assert.deepEqual(r.new, { migrated: 1, skipped: 0 })
  assert.deepEqual(r.cur, { migrated: 1, skipped: 0 })
  const cur = await target.message.list({ kind: 'inbox', alias: 'amber-fox', box: 'cur' })
  assert.equal(cur.length, 1)
  assert.equal(cur[0].claimed_ts, '2026-06-01T00:00:00.000Z', 'cur 的 claimed_ts 必须原样保留')
  const neu = await target.message.list({ kind: 'inbox', alias: 'amber-fox', box: 'new' })
  assert.deepEqual(neu.map((m) => m.id), ['01N2'])
})

test('new∩cur 残留:同 id 既在 new 又在 cur → cur 胜、new 副本不写', async () => {
  await source.message.publish({ kind: 'inbox', alias: 'a', box: 'new' }, { id: '01X', body: 'dup-new' })
  await source.message.publish({ kind: 'inbox', alias: 'a', box: 'cur' }, { id: '01X', body: 'dup-cur', claimed_ts: '2026-06-01T00:00:00.000Z' })
  const r = await migrateInbox(source, target, false)
  assert.deepEqual(r.new, { migrated: 0, skipped: 0 }, 'new 里的残留副本不写')
  assert.deepEqual(r.cur, { migrated: 1, skipped: 0 })
  const neu = await target.message.list({ kind: 'inbox', alias: 'a', box: 'new' })
  assert.equal(neu.length, 0, 'new 箱不应有该 id')
  const cur = await target.message.list({ kind: 'inbox', alias: 'a', box: 'cur' })
  assert.equal(cur[0].body, 'dup-cur')
})

test('信箱跳已存 id(按箱分别去重)', async () => {
  await source.message.publish({ kind: 'inbox', alias: 'a', box: 'new' }, { id: '01N', body: 'n' })
  await target.message.publish({ kind: 'inbox', alias: 'a', box: 'new' }, { id: '01N', body: 'old' })
  const r = await migrateInbox(source, target, false)
  assert.deepEqual(r.new, { migrated: 0, skipped: 1 })
})

// 内存 fake KVStore:按 `${ns}:${id}` 存;createIfAbsent 已存返 false;list(ns) 列该 ns。
function fakeKvStore() {
  const m = new Map()
  const k = (key) => `${key.ns}:${key.id}`
  return {
    _m: m,
    async get(key) { return m.has(k(key)) ? m.get(k(key)) : null },
    async createIfAbsent(key, obj) { if (m.has(k(key))) return false; m.set(k(key), obj); return true },
    async list(ns) { const out = []; for (const [kk, obj] of m) { const [n, ...rest] = kk.split(':'); if (n === ns) out.push({ id: rest.join(':'), obj }) } return out },
  }
}

test('status 含 ts 完整迁移、createIfAbsent 跳已存', async () => {
  source.kv = fakeKvStore(); target.kv = fakeKvStore()
  await source.kv.createIfAbsent({ ns: 'status', id: 'amber-fox' }, { alias: 'amber-fox', text: '干活', ts: '2026-06-01T00:00:00.000Z' })
  await source.kv.createIfAbsent({ ns: 'status', id: 'blue-jay' }, { alias: 'blue-jay', text: '审查', ts: '2026-06-02T00:00:00.000Z' })
  await target.kv.createIfAbsent({ ns: 'status', id: 'blue-jay' }, { alias: 'blue-jay', text: '目标已有', ts: 'x' }) // 冲突
  const r = await migrateStatus(source, target, false)
  assert.deepEqual(r, { migrated: 1, skipped: 1 })
  assert.deepEqual(await target.kv.get({ ns: 'status', id: 'amber-fox' }), { alias: 'amber-fox', text: '干活', ts: '2026-06-01T00:00:00.000Z' })
  assert.equal((await target.kv.get({ ns: 'status', id: 'blue-jay' })).text, '目标已有', '已存不覆盖')
})

test('dry-run 零写、report 计数正确', async () => {
  source.kv = fakeKvStore(); target.kv = fakeKvStore()
  await source.message.publish({ kind: 'broadcast' }, { id: '01A', body: 'x' })
  await source.kv.createIfAbsent({ ns: 'status', id: 'a' }, { alias: 'a', text: 't', ts: 'z' })
  const report = await migrateFsToRedis({ source, target, dryRun: true, log: () => {} })
  assert.equal(report.dryRun, true)
  assert.deepEqual(report.broadcast, { migrated: 1, skipped: 0 })
  assert.deepEqual(report.status, { migrated: 1, skipped: 0 })
  assert.equal((await target.message.list({ kind: 'broadcast' })).length, 0, 'dry-run 不写消息')
  assert.equal((await target.kv.list('status')).length, 0, 'dry-run 不写 status')
})

test('dry-run 预测目标已有 status → 计 skipped(不误报 migrated)', async () => {
  source.kv = fakeKvStore(); target.kv = fakeKvStore()
  await source.kv.createIfAbsent({ ns: 'status', id: 'a' }, { alias: 'a', text: 'src', ts: 'z' })
  await target.kv.createIfAbsent({ ns: 'status', id: 'a' }, { alias: 'a', text: 'tgt', ts: 'y' }) // 目标已有
  const r = await migrateStatus(source, target, true)
  assert.deepEqual(r, { migrated: 0, skipped: 1 }, 'dry-run 应预测已存为 skip')
  assert.equal((await target.kv.get({ ns: 'status', id: 'a' })).text, 'tgt', 'dry-run 不改目标')
})

test('重跑全 skip(幂等)', async () => {
  source.kv = fakeKvStore(); target.kv = fakeKvStore()
  await source.message.publish({ kind: 'broadcast' }, { id: '01A', body: 'x' })
  await source.message.publish({ kind: 'inbox', alias: 'a', box: 'new' }, { id: '01N', body: 'n' })
  await source.kv.createIfAbsent({ ns: 'status', id: 'a' }, { alias: 'a', text: 't', ts: 'z' })
  await migrateFsToRedis({ source, target, dryRun: false, log: () => {} })
  const second = await migrateFsToRedis({ source, target, dryRun: false, log: () => {} })
  assert.deepEqual(second.broadcast, { migrated: 0, skipped: 1 })
  assert.deepEqual(second.inbox.new, { migrated: 0, skipped: 1 })
  assert.deepEqual(second.status, { migrated: 0, skipped: 1 })
})

test('parseArgs 解析 flag(空格与 = 两式)', () => {
  assert.deepEqual(parseArgs(['--to', 'redis://h:6379', '--namespace', 'ns', '--from', '/d', '--dry-run', '--force']),
    { to: 'redis://h:6379', namespace: 'ns', from: '/d', dryRun: true, force: true })
  assert.deepEqual(parseArgs(['--to=rediss://h', '--dry-run']),
    { to: 'rediss://h', dryRun: true, force: false })
})

test('applyEnv 把 flag 落到正确的 CLAUDE_PLUGIN_OPTION_* env;缺 --to 抛错', () => {
  const saved = { ...process.env }
  try {
    delete process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND
    delete process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE
    delete process.env.NEIGHBORS_DIR
    applyEnv({ to: 'redis://h:6379', namespace: 'ns', from: '/src' })
    assert.equal(process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND, 'redis://h:6379')
    assert.equal(process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE, 'ns')
    assert.equal(process.env.NEIGHBORS_DIR, '/src')
    assert.throws(() => applyEnv({ namespace: 'x' }), /--to/)
  } finally {
    for (const k of ['CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND', 'CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE', 'NEIGHBORS_DIR']) {
      if (k in saved) process.env[k] = saved[k]; else delete process.env[k]
    }
  }
})

test('liveSessionsFrom:fresh 记录算活、陈旧+无 PID 算 DEAD 被滤', () => {
  // listFresh 形态记录:{sid,alias,ts,beat_ts,ageMs}
  const fresh = { sid: 's1', alias: 'amber-fox', ageMs: 1000 }     // <HEARTBEAT_TTL(30s) → ENGAGED
  const staleNoPid = { sid: 's2', alias: 'blue-jay', ageMs: 9_999_999 } // 超宽窗、无 PID → DEAD
  const live = liveSessionsFrom([fresh, staleNoPid], new Set(['s1']), new Set())
  assert.deepEqual(live.map((r) => r.alias), ['amber-fox'])
})

test('liveSessionsFrom:本机 PID 存活但 beat 陈旧 → AMBIGUOUS 仍算活(idle 会话)', () => {
  const idleAlive = { sid: 's3', alias: 'idle-one', ageMs: 9_999_999 }
  const live = liveSessionsFrom([idleAlive], new Set(['s3']), new Set()) // s3 在 aliveSids → AMBIGUOUS != DEAD
  assert.deepEqual(live.map((r) => r.alias), ['idle-one'])
})

test('liveSessionsFrom:本机 PID 已死 → DEAD 被滤', () => {
  const crashed = { sid: 's4', alias: 'gone', ageMs: 1000 }
  const live = liveSessionsFrom([crashed], new Set(), new Set(['s4'])) // deadLocalSids 优先 → DEAD
  assert.deepEqual(live, [])
})
