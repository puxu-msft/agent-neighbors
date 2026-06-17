// tests/migrate.test.mjs — core 与 CLI 纯函数单测(内存 fake 端口,默认 fs 基线,无需 redis)
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { migrateBroadcast } from '../scripts/migrate-fs-to-redis.mjs'
import { migrateInbox } from '../scripts/migrate-fs-to-redis.mjs'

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
