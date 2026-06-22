import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { repliedRefsBy } from '../lib/deliver.mjs'
import { getMessageStore, __resetStores, getRoomStore } from '../lib/storage/index.mjs'
import { PROJECT_RID } from '../lib/room.mjs'
import { __flushRedisNamespace, __closeRedis, getRedisClient } from '../lib/storage/redis/conn.mjs'
import { gcInboxCur } from '../lib/gc.mjs'
import { claimAlias } from '../lib/alias-claim.mjs'

// 阶段1 Redis 单后端：播种经 MessageStore.publish（inbox new/cur + broadcast），断言经 repliedRefsBy（扫 store）。
// §2.1 sid-keying：信箱按 sid keyed，repliedRefsBy 内部经 sidForAlias 解析 senders 别名 → 需先 claimAlias 建映射。
// 独立 namespace 隔离键空间，每个测试前 flush 本前缀（不 flushDb 全库，避免跨文件并行互相清空）。
const NS = 'test-deliver-repliedrefs'

let redisUp = false
try { await getRedisClient(); redisUp = true } catch { redisUp = false }
const skipReason = redisUp ? false : 'Redis 不可达，跳过'
const t = (name, fn) => test(name, { skip: skipReason }, fn)

beforeEach(async () => {
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'rrb-')))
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

t('收集 as 在候选发件人信箱里写的回复短 ref', async () => {
  // 候选发件人 = jade（其信箱里收到 me 的回复）；信箱按 jade 的 sid keyed → 先建 alias→sid 映射。
  await claimAlias('jade', 'sid-jade')
  await getMessageStore().post({ kind: 'inbox', sid: 'sid-jade', box: 'new' }, { id: '01REPLY0000001', ts: '', from: 'me', to: 'jade', body: '回', reply_to: '01ORIG00ABCDEF' })
  const s = await repliedRefsBy('me', ['jade'])
  assert.ok(s.has('ABCDEF'), '应含 me 回复指向的原帖短 ref')
})

t('收集 as 的广播回复；忽略他人回复', async () => {
  await getRoomStore().post(PROJECT_RID, { id: '01BCAST0000001', ts: '', from: 'me', to: 'broadcast', body: '广回', reply_to: '01ORIG00XYZ999' })
  await getRoomStore().post(PROJECT_RID, { id: '01BCAST0000002', ts: '', from: 'other', to: 'broadcast', body: '他回', reply_to: '01ORIG00OTHER0' })
  const s = await repliedRefsBy('me', [])
  assert.ok(s.has('XYZ999'), '应含 me 的广播回复')
  assert.ok(!s.has('OTHER0'), '不含他人回复')
})

t('GC 假阳性契约：as 的回复被 gcInboxCur 回收后，repliedRefsBy 不再含其 ref', async () => {
  // as=me 对 jade 某问（原帖短 ref=GC0001）的回复，落 jade 的 cur，claimed_ts 远古 → 应被 gc 回收
  await claimAlias('jade', 'sid-jade')
  await getMessageStore().post({ kind: 'inbox', sid: 'sid-jade', box: 'cur' }, { id: '01REPLYGC00001', ts: '', from: 'me', to: 'jade', body: '答', reply_to: '01ORIG00GC0001', claimed_ts: '2000-01-01T00:00:00.000Z' })
  assert.ok((await repliedRefsBy('me', ['jade'])).has('GC0001'), 'gc 前应含回复 ref')
  await gcInboxCur() // 默认 now：远古 claimed_ts 超 7 天保留期 → 删
  assert.ok(!(await repliedRefsBy('me', ['jade'])).has('GC0001'), 'gc 后回复被回收 → repliedRefsBy 不再含（即假阳性，契约 best-effort）')
})
