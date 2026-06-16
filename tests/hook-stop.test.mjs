import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { ensureDirs, ensureInbox, inboxNew, inboxTmp, broadcastDir, broadcastTmpDir } from '../common/lib/paths.mjs'
import { writeMessage, listMessages } from '../common/lib/store.mjs'
import { writeSelf } from '../common/lib/identity.mjs'
import { writeCursor, readCursor } from '../common/lib/cursor.mjs'
import { collectUnread } from '../common/lib/deliver.mjs'
import { writeChannelLive } from '../common/lib/channelmark.mjs'
import { writeChanCursor } from '../common/lib/chancursor.mjs'

let dir
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  process.env.NEIGHBORS_PROJECT_DIR = dir; delete process.env.NEIGHBORS_DIR
  ensureDirs()
})
function runHook(input, extraEnv = {}) {
  return execFileSync('node', [join(process.cwd(), 'plugins/neighbors/scripts/on-stop.mjs')], {
    input: JSON.stringify(input),
    env: { ...process.env, NEIGHBORS_PROJECT_DIR: dir, CLAUDE_PROJECT_DIR: dir, NEIGHBORS_DIR: '', ...extraEnv },
    encoding: 'utf8',
  })
}
async function seed() {
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); writeCursor('sidA', { broadcast: null })
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'), { id: '01A', ts: 't', from: 'jade-owl', to: 'amber-fox', body: '有问题', reply_to: null })
}
test('有未读 decision:block 含提醒', async () => {
  await seed()
  const p = JSON.parse(runHook({ session_id: 'sidA', stop_hook_active: false }))
  assert.equal(p.decision, 'block'); assert.match(p.reason, /有问题/); assert.match(p.reason, /不要为了回复/)
})
test('无未读放行', async () => {
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); writeCursor('sidA', { broadcast: null })
  assert.equal(runHook({ session_id: 'sidA', stop_hook_active: false }).trim(), '')
})
test('stop_hook_active 为真仍 block', async () => {
  await seed(); assert.equal(JSON.parse(runHook({ session_id: 'sidA', stop_hook_active: true })).decision, 'block')
})

const CAP = { CLAUDE_PLUGIN_OPTION_CONTINUATION_CAP: '2' }
const pm = (id, body) => ({ id, ts: 't', from: 'jade-owl', to: 'amber-fox', body, reply_to: null })
const bm = (id, body) => ({ id, ts: 't', from: 'jade-owl', to: 'broadcast', body, reply_to: null })

test('续跑上限：私信 cap=2 → block,block,放行，且第3条仍未读(不丢)', async () => {
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); writeCursor('sidA', { broadcast: null })
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'), pm('01A', 'm1'))
  assert.equal(JSON.parse(runHook({ session_id: 'sidA', stop_hook_active: false }, CAP)).decision, 'block')
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'), pm('01B', 'm2'))
  assert.equal(JSON.parse(runHook({ session_id: 'sidA', stop_hook_active: false }, CAP)).decision, 'block')
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'), pm('01C', 'm3'))
  assert.equal(runHook({ session_id: 'sidA', stop_hook_active: false }, CAP).trim(), '')
  assert.deepEqual(listMessages(inboxNew('amber-fox')).map((m) => m.id), ['01C'])
})

test('续跑上限：广播 cap=2 命中上限不推进游标(不丢)', async () => {
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); writeCursor('sidA', { broadcast: null })
  writeMessage(broadcastDir(), broadcastTmpDir(), bm('01A', 'b1'))
  runHook({ session_id: 'sidA', stop_hook_active: false }, CAP)
  writeMessage(broadcastDir(), broadcastTmpDir(), bm('01B', 'b2'))
  runHook({ session_id: 'sidA', stop_hook_active: false }, CAP)
  writeMessage(broadcastDir(), broadcastTmpDir(), bm('01C', 'b3'))
  assert.equal(runHook({ session_id: 'sidA', stop_hook_active: false }, CAP).trim(), '')
  assert.equal((await readCursor('sidA')).broadcast, '01B')
  assert.deepEqual((await collectUnread('sidA', 'amber-fox')).messages.map((m) => m.body), ['b3'])
})

// ── 内容去重（channel 模式标记新鲜时）──
function seedChannelLive(sid, chan) {
  writeChannelLive(sid, 'channel')
  writeChanCursor(sid, chan)
}

test('channel 模式：全部未读都已被 channel 推送 → Stop 不 block，commit，重置链', async () => {
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); writeCursor('sidA', { broadcast: null })
  // 私信 01A 落在 (Base=00, cursor=01A] = 已推送 → display 空
  seedChannelLive('sidA', { broadcast: null, inbox: '01A', broadcastBase: null, inboxBase: '00' })
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'), pm('01A', 'already'))
  const out = runHook({ session_id: 'sidA', stop_hook_active: false }).trim()
  assert.equal(out, '', 'channel 已交付 → 不 block/不续跑')
  assert.deepEqual(listMessages(inboxNew('amber-fox')).map((m) => m.id), [], '仍须 commit（移出 new）')
})

test('channel 模式：部分未读未被推送 → Stop block 且只注入 display 子集', async () => {
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); writeCursor('sidA', { broadcast: null })
  seedChannelLive('sidA', { broadcast: null, inbox: '02', broadcastBase: null, inboxBase: '01' })
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'), pm('00', 'backlog'))  // 显示
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'), pm('02', 'pushed'))   // 抑制
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'), pm('03', 'notyet'))   // 显示
  const p = JSON.parse(runHook({ session_id: 'sidA', stop_hook_active: false }))
  assert.equal(p.decision, 'block')
  assert.match(p.reason, /backlog/)
  assert.match(p.reason, /notyet/)
  assert.doesNotMatch(p.reason, /pushed/, '已推送不进 block reason')
  // 全部 commit（含已推送 02）→ new 清空
  assert.deepEqual(listMessages(inboxNew('amber-fox')).map((m) => m.id), [])
})

test('auto 模式（marker=auto）→ 不去重，已推送也照常 block（Step-1 行为保留）', async () => {
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); writeCursor('sidA', { broadcast: null })
  writeChannelLive('sidA', 'auto')
  writeChanCursor('sidA', { broadcast: null, inbox: '01A', broadcastBase: null, inboxBase: '00' })
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'), pm('01A', 'would-be-pushed'))
  const p = JSON.parse(runHook({ session_id: 'sidA', stop_hook_active: false }))
  assert.equal(p.decision, 'block')
  assert.match(p.reason, /would-be-pushed/)
})
