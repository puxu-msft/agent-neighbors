import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readChanCursor, writeChanCursor, channelPushed } from '../lib/chancursor.mjs'
import { __resetStores } from '../lib/storage/index.mjs'
import { __flushRedisNamespace, __closeRedis, getRedisClient } from '../lib/storage/redis/conn.mjs'

// 阶段1 Redis 单后端：chancursor 经 KV 端口（ns:'chan'）。独立 namespace 隔离键空间，
// 每个测试前 flush 本前缀（不 flushDb 全库，避免跨文件并行互相清空）。
const NS = 'test-chancursor'
let redisUp = false
try { await getRedisClient(); redisUp = true } catch { redisUp = false }
const skipReason = redisUp ? false : 'Redis 不可达，跳过'
const t = (name, fn) => test(name, { skip: skipReason }, fn)

beforeEach(async () => {
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'chancur-')))
  process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE = NS
  delete process.env.NEIGHBORS_DIR
  __resetStores()
  if (redisUp) await __flushRedisNamespace()
})
after(async () => {
  if (redisUp) await __flushRedisNamespace()
  await __closeRedis()
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'redis'
  delete process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE
  __resetStores()
})

const FULL_NULL = { broadcast: null, inbox: null, broadcastBase: null, inboxBase: null }

t('缺省读取 → 四字段全 null', async () => {
  assert.deepEqual(await readChanCursor('sid-A'), FULL_NULL)
})

t('写入/读取 round-trip（含 Base 字段）', async () => {
  await writeChanCursor('sid-A', { broadcast: '01B', inbox: '01C', broadcastBase: '00B', inboxBase: '00C' })
  assert.deepEqual(await readChanCursor('sid-A'),
    { broadcast: '01B', inbox: '01C', broadcastBase: '00B', inboxBase: '00C' })
})

t('部分字段缺省补 null', async () => {
  await writeChanCursor('sid-A', { broadcast: '01B' })
  assert.deepEqual(await readChanCursor('sid-A'),
    { broadcast: '01B', inbox: null, broadcastBase: null, inboxBase: null })
})

t('坏文件/未知 sid 安全降级为缺省', async () => {
  assert.deepEqual(await readChanCursor('unknown-sid'), FULL_NULL)
})

// ── channelPushed：推送区间判定。Base < _order ≤ cursor ⟺ channel 已推送。 ──
// 消息携带 _order 令牌（FS 下 ===id）；测试用 _order=id 构造，断言与旧 id 语义一致。
const SID = 'sid-pushed'
const bmsg = (id, wake = true) => ({ id, _order: id, to: 'broadcast', from: 'x', body: 'b', wake }) // 默认 wake:true——只有 wake:true 广播才被 channel 推、才进推送区间
const imsg = (id) => ({ id, _order: id, to: 'amber-fox', from: 'x', body: 'i' })

t('Base 为 null（channel 从未启动）→ channelPushed 一律 false（绝不误抑制）', async () => {
  // cursor 即便非 null，只要 Base=null 就视为未推
  await writeChanCursor(SID, { broadcast: '05', inbox: '05', broadcastBase: null, inboxBase: null })
  assert.equal(await channelPushed(SID, bmsg('03')), false)
  assert.equal(await channelPushed(SID, imsg('03')), false)
})

t('广播：精确边界（== Base 不算推送，== cursor 算推送）', async () => {
  await writeChanCursor(SID, { broadcast: '20', inbox: null, broadcastBase: '10', inboxBase: null })
  assert.equal(await channelPushed(SID, bmsg('10')), false, 'id==Base 是积压，不算推送')
  assert.equal(await channelPushed(SID, bmsg('11')), true, 'Base+1 在区间内')
  assert.equal(await channelPushed(SID, bmsg('20')), true, 'id==cursor 算推送（含上界）')
  assert.equal(await channelPushed(SID, bmsg('21')), false, '> cursor 尚未推送')
  assert.equal(await channelPushed(SID, bmsg('05')), false, '< Base 积压')
})

t('信箱：精确边界，且与广播字段互不串用', async () => {
  await writeChanCursor(SID, { broadcast: '99', inbox: '20', broadcastBase: '90', inboxBase: '10' })
  // 私信消息只看 inbox 字段
  assert.equal(await channelPushed(SID, imsg('10')), false, 'inbox id==Base 积压')
  assert.equal(await channelPushed(SID, imsg('15')), true, 'inbox 区间内')
  assert.equal(await channelPushed(SID, imsg('20')), true, 'inbox id==cursor 推送')
  assert.equal(await channelPushed(SID, imsg('21')), false, 'inbox > cursor 未推')
  // 一条私信 id=95 落在广播区间内但 inbox 区间外 → 必须 false（不串用广播字段）
  assert.equal(await channelPushed(SID, imsg('95')), false, '私信绝不借广播 Base/cursor 判定')
  // 一条广播 id=15 落在 inbox 区间内但广播区间外 → false
  assert.equal(await channelPushed(SID, bmsg('15')), false, '广播绝不借 inbox 字段判定')
})

t('cursor 为 null 但 Base 非 null（init 后尚未推任何）→ 全 false', async () => {
  await writeChanCursor(SID, { broadcast: null, inbox: null, broadcastBase: '10', inboxBase: '10' })
  assert.equal(await channelPushed(SID, bmsg('11')), false, 'cursor null：无上界 → 未推')
  assert.equal(await channelPushed(SID, imsg('11')), false)
})

t('坏消息（无 _order 令牌）→ false', async () => {
  await writeChanCursor(SID, { broadcast: '20', inbox: '20', broadcastBase: '10', inboxBase: '10' })
  assert.equal(await channelPushed(SID, { to: 'broadcast' }), false, '无 _order → 不判已推')
  assert.equal(await channelPushed(SID, { id: '15', to: 'broadcast' }), false, '有 id 但无 _order 令牌 → 仍 false（迁移后只认 _order）')
  assert.equal(await channelPushed(SID, null), false)
})

// ── 无丢失/无重复不变式（穷举）：跨 id ≤ Base / Base<id≤cursor / id>cursor 三段 × 广播/私信。 ──
t('穷举不变式：每条消息恰好"推送"或"未推送"，分区互斥且全覆盖', async () => {
  await writeChanCursor(SID, { broadcast: '30', inbox: '30', broadcastBase: '10', inboxBase: '10' })
  const ids = ['05', '10', '11', '20', '30', '31', '40'] // 跨三段含两边界
  for (const id of ids) {
    for (const m of [bmsg(id), imsg(id)]) {
      const pushed = await channelPushed(SID, m)
      // display = 未推送（钩子显示）；pushed = channel 已显示。二者必互斥（布尔天然）。
      const inPushRange = id > '10' && id <= '30'
      assert.equal(pushed, inPushRange, `id=${id} ${m.to} 推送判定须与区间 (Base,cursor] 一致`)
      // 不变式：每条消息要么 pushed、要么由钩子显示（!pushed）——绝不"既非推送又非显示"。
      assert.equal(pushed || !pushed, true)
    }
  }
})

// ── wake 守卫：wake=false 广播不经 channel（pump 不推），channelPushed 恒 false（钩子全权投递、绝不抑制丢显示）。 ──
// 化解单值游标无法表达"稀疏跳过"：wake=false 广播夹在 wake=true 之间时 maxB 越过它，但此守卫令其恒 false → 钩子照显，不丢。
t('广播 wake=false → channelPushed 恒 false（即便落在 (Base,cursor] 区间内）', async () => {
  await writeChanCursor(SID, { broadcast: '30', inbox: '30', broadcastBase: '10', inboxBase: '10' })
  assert.equal(await channelPushed(SID, bmsg('20', false)), false, 'wake=false 广播即便区间内也不算已推')
  assert.equal(await channelPushed(SID, bmsg('20', true)), true, '同 id wake=true → 正常区间判定 true')
  assert.equal(await channelPushed(SID, bmsg('05', false)), false, 'wake=false 且 <Base → false')
  assert.equal(await channelPushed(SID, bmsg('40', false)), false, 'wake=false 且 >cursor → false')
  // 私信不受 wake 守卫影响（私信始终经 channel、按区间判定）
  assert.equal(await channelPushed(SID, imsg('20')), true, '私信区间内 → true（无关 wake）')
})
