import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureDirs, broadcastDir, broadcastTmpDir, inboxNew, inboxTmp, ensureInbox } from '../common/lib/paths.mjs'
import { writeMessage } from '../common/lib/store.mjs'
import { repliedRefsBy } from '../common/lib/deliver.mjs'
import { __resetStores } from '../common/lib/storage/index.mjs'
import { gcInboxCur } from '../common/lib/gc.mjs'
import { inboxCur } from '../common/lib/paths.mjs'

beforeEach(() => {
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'rrb-')))
  delete process.env.NEIGHBORS_DIR
  __resetStores()
  ensureDirs()
})
afterEach(() => { __resetStores() })

test('收集 as 在候选发件人信箱里写的回复短 ref', async () => {
  // 候选发件人 = jade（其信箱里收到 me 的回复）
  ensureInbox('jade')
  writeMessage(inboxNew('jade'), inboxTmp('jade'), { id: '01REPLY0000001', ts: '', from: 'me', to: 'jade', body: '回', reply_to: '01ORIG00ABCDEF' })
  const s = await repliedRefsBy('me', ['jade'])
  assert.ok(s.has('ABCDEF'), '应含 me 回复指向的原帖短 ref')
})

test('收集 as 的广播回复；忽略他人回复', async () => {
  writeMessage(broadcastDir(), broadcastTmpDir(), { id: '01BCAST0000001', ts: '', from: 'me', to: 'broadcast', body: '广回', reply_to: '01ORIG00XYZ999' })
  writeMessage(broadcastDir(), broadcastTmpDir(), { id: '01BCAST0000002', ts: '', from: 'other', to: 'broadcast', body: '他回', reply_to: '01ORIG00OTHER0' })
  const s = await repliedRefsBy('me', [])
  assert.ok(s.has('XYZ999'), '应含 me 的广播回复')
  assert.ok(!s.has('OTHER0'), '不含他人回复')
})

test('GC 假阳性契约：as 的回复被 gcInboxCur 回收后，repliedRefsBy 不再含其 ref', async () => {
  ensureInbox('jade')
  // as=me 对 jade 某问（原帖短 ref=GC0001）的回复，落 jade 的 cur，claimed_ts 远古 → 应被 gc 回收
  writeMessage(inboxCur('jade'), inboxTmp('jade'), { id: '01REPLYGC00001', ts: '', from: 'me', to: 'jade', body: '答', reply_to: '01ORIG00GC0001', claimed_ts: '2000-01-01T00:00:00.000Z' })
  assert.ok((await repliedRefsBy('me', ['jade'])).has('GC0001'), 'gc 前应含回复 ref')
  await gcInboxCur() // 默认 now：远古 claimed_ts 超 7 天保留期 → 删
  assert.ok(!(await repliedRefsBy('me', ['jade'])).has('GC0001'), 'gc 后回复被回收 → repliedRefsBy 不再含（即假阳性，契约 best-effort）')
})
