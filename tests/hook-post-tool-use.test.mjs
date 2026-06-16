import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { ensureDirs, ensureInbox, inboxNew, inboxTmp, broadcastDir, broadcastTmpDir } from '../common/lib/paths.mjs'
import { writeMessage, listMessages } from '../common/lib/store.mjs'
import { writeSelf } from '../common/lib/identity.mjs'
import { writeCursor } from '../common/lib/cursor.mjs'
import { writeChannelLive } from '../common/lib/channelmark.mjs'
import { writeChanCursor } from '../common/lib/chancursor.mjs'
import { writeResolved } from '../common/lib/waits.mjs'

let dir
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  process.env.NEIGHBORS_PROJECT_DIR = dir; delete process.env.NEIGHBORS_DIR
  ensureDirs()
})
function runHook(input, extraEnv = {}) {
  return execFileSync('node', [join(process.cwd(), 'plugins/neighbors/scripts/on-post-tool-use.mjs')], {
    input: JSON.stringify(input),
    env: { ...process.env, NEIGHBORS_PROJECT_DIR: dir, CLAUDE_PROJECT_DIR: dir, NEIGHBORS_DIR: '', ...extraEnv },
    encoding: 'utf8',
  })
}
const OFF = { CLAUDE_PLUGIN_OPTION_IDLE_WATCH: '0' } // 隔离投递路径，关掉 idle-watch 的 re-arm 提醒
test('有未读私信注入', async () => {
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); writeCursor('sidA', { broadcast: null })
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'), { id: '01A', ts: 't', from: 'jade-owl', to: 'amber-fox', body: '请审查', reply_to: null })
  const p = JSON.parse(runHook({ session_id: 'sidA', tool_name: 'Read' }, OFF))
  assert.equal(p.hookSpecificOutput.hookEventName, 'PostToolUse')
  assert.match(p.hookSpecificOutput.additionalContext, /请审查/)
})
test('无未读无输出（投递路径；idle-watch 关闭）', async () => {
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); writeCursor('sidA', { broadcast: null })
  assert.equal(runHook({ session_id: 'sidA', tool_name: 'Read' }, OFF).trim(), '')
})
test('未注册静默退出', () => assert.equal(runHook({ session_id: 'unknown', tool_name: 'Read' }).trim(), ''))
test('hook 模式（默认）+ watcher 未武装 → 无未读则无输出（re-arm 由 asyncRewake 钩子自动接管，不打扰 agent）', async () => {
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); writeCursor('sidA', { broadcast: null })
  assert.equal(runHook({ session_id: 'sidA', tool_name: 'Read' }).trim(), '')
})
test('agent 模式 + watcher 未武装 → 无未读也注入 re-arm 提醒（旧版路径保留）', async () => {
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); writeCursor('sidA', { broadcast: null })
  const p = JSON.parse(runHook({ session_id: 'sidA', tool_name: 'Read' }, { CLAUDE_PLUGIN_OPTION_IDLE_WAKE_MODE: 'agent' }))
  assert.match(p.hookSpecificOutput.additionalContext, /watcher 未武装/)
  assert.match(p.hookSpecificOutput.additionalContext, /watcher-run\.mjs/)
})

// ── 内容去重（channel 模式标记新鲜时）──
const pm = (id, body) => ({ id, ts: 't', from: 'jade-owl', to: 'amber-fox', body, reply_to: null })
const bm = (id, body, wake = true) => ({ id, ts: 't', from: 'jade-owl', to: 'broadcast', body, reply_to: null, ...(wake ? { wake: true } : {}) }) // 默认 wake:true——经 channel 推送的广播必 wake:true
function seedChannelLive(sid, chan) {
  writeChannelLive(sid, 'channel')
  writeChanCursor(sid, chan)
}

test('channel 模式：channel 已推送的私信被抑制（不注入），但仍 commit（移出 new）', async () => {
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); writeCursor('sidA', { broadcast: null })
  // Base=00, cursor=01A → 01A 落在 (Base,cursor] = 已推送
  seedChannelLive('sidA', { broadcast: null, inbox: '01A', broadcastBase: null, inboxBase: '00' })
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'), pm('01A', 'already-pushed'))
  const out = runHook({ session_id: 'sidA', tool_name: 'Read' }, OFF).trim()
  assert.equal(out, '', '已推送消息不应再注入')
  assert.deepEqual(listMessages(inboxNew('amber-fox')).map((m) => m.id), [], '但仍须 commit（移出 new，不堆积）')
})

test('channel 模式：积压(id≤Base)与尚未推送(id>cursor)仍注入；已推送的被剔除', async () => {
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); writeCursor('sidA', { broadcast: null })
  seedChannelLive('sidA', { broadcast: null, inbox: '02', broadcastBase: null, inboxBase: '01' })
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'), pm('00', 'backlog'))   // ≤ Base → 显示
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'), pm('02', 'pushed'))    // (Base,cursor] → 抑制
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'), pm('03', 'not-yet'))   // > cursor → 显示
  const p = JSON.parse(runHook({ session_id: 'sidA', tool_name: 'Read' }, OFF))
  const ctx = p.hookSpecificOutput.additionalContext
  assert.match(ctx, /backlog/, '积压须注入')
  assert.match(ctx, /not-yet/, '尚未推送须注入')
  assert.doesNotMatch(ctx, /pushed/, '已推送须抑制')
  // 三条都 commit（含已推送的 02）→ new 清空
  assert.deepEqual(listMessages(inboxNew('amber-fox')).map((m) => m.id), [])
})

test('channel 模式：广播去重独立于私信字段', async () => {
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); writeCursor('sidA', { broadcast: null })
  seedChannelLive('sidA', { broadcast: '02', inbox: null, broadcastBase: '01', inboxBase: null })
  writeMessage(broadcastDir(), broadcastTmpDir(), bm('02', 'bcast-pushed'))
  writeMessage(broadcastDir(), broadcastTmpDir(), bm('03', 'bcast-new'))
  const p = JSON.parse(runHook({ session_id: 'sidA', tool_name: 'Read' }, OFF))
  const ctx = p.hookSpecificOutput.additionalContext
  assert.doesNotMatch(ctx, /bcast-pushed/, '已推送广播须抑制')
  assert.match(ctx, /bcast-new/, '未推广播须注入')
})

test('channel 模式：wake=false 广播不被抑制（不经 channel、钩子全权投递，绝不丢）', async () => {
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); writeCursor('sidA', { broadcast: null })
  // 02 落在 channel 推送区间(01<02≤02)，但 wake=false → channelPushed 恒 false → 钩子须显示（不丢）
  seedChannelLive('sidA', { broadcast: '02', inbox: null, broadcastBase: '01', inboxBase: null })
  writeMessage(broadcastDir(), broadcastTmpDir(), bm('02', 'silent-bcast', false))
  const p = JSON.parse(runHook({ session_id: 'sidA', tool_name: 'Read' }, OFF))
  assert.match(p.hookSpecificOutput.additionalContext, /silent-bcast/, 'wake=false 广播即便落在 channel 区间，也须经钩子显示（不经 channel、不丢）')
})

test('auto 模式（marker=auto）→ 不去重，全部注入（Step-1 行为保留）', async () => {
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); writeCursor('sidA', { broadcast: null })
  writeChannelLive('sidA', 'auto') // 非 channel
  writeChanCursor('sidA', { broadcast: null, inbox: '01A', broadcastBase: null, inboxBase: '00' })
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'), pm('01A', 'would-be-pushed'))
  const p = JSON.parse(runHook({ session_id: 'sidA', tool_name: 'Read' }, OFF))
  assert.match(p.hookSpecificOutput.additionalContext, /would-be-pushed/, 'auto 模式绝不抑制')
})

test('无标记 → 不去重，全部注入（保守）', async () => {
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); writeCursor('sidA', { broadcast: null })
  writeChanCursor('sidA', { broadcast: null, inbox: '01A', broadcastBase: null, inboxBase: '00' })
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'), pm('01A', 'no-marker'))
  const p = JSON.parse(runHook({ session_id: 'sidA', tool_name: 'Read' }, OFF))
  assert.match(p.hookSpecificOutput.additionalContext, /no-marker/, '无标记不抑制')
})

// ── lock-free 唤醒呈现（.resolved 标记，idle-rewake settle 写入）──
test('.resolved(maybe-free) → 注入 re-acquire 指引并排空（仅注入一次）', async () => {
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); writeCursor('sidA', { broadcast: null })
  await writeResolved('sidA', 'lock-abc', { resource: 'src/auth', outcome: 'maybe-free' })
  const p = JSON.parse(runHook({ session_id: 'sidA', tool_name: 'Read' }, OFF))
  const ctx = p.hookSpecificOutput.additionalContext
  assert.match(ctx, /src\/auth/); assert.match(ctx, /可能已释放/)
  assert.match(ctx, /仍未持有/); assert.match(ctx, /lock\(op="acquire"/)
  assert.equal(runHook({ session_id: 'sidA', tool_name: 'Read' }, OFF).trim(), '', '已排空 → 第二次无输出')
})

test('.resolved(timeout) → 注入“等待超时”', async () => {
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); writeCursor('sidA', { broadcast: null })
  await writeResolved('sidA', 'lock-abc', { resource: 'src/auth', outcome: 'timeout' })
  const p = JSON.parse(runHook({ session_id: 'sidA', tool_name: 'Read' }, OFF))
  assert.match(p.hookSpecificOutput.additionalContext, /等待超时/)
})

test('.resolved reply(timeout，无 resource) → 注入“应答超时，自行决定”，不误用 lock 文案', async () => {
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); writeCursor('sidA', { broadcast: null })
  await writeResolved('sidA', 'reply-x', { reqId: '01ABC', responder: 'jade-owl', outcome: 'timeout' })
  const ctx = JSON.parse(runHook({ session_id: 'sidA', tool_name: 'Read' }, OFF)).hookSpecificOutput.additionalContext
  assert.match(ctx, /应答.*超时|超时.*自行决定/)
  assert.doesNotMatch(ctx, /区段锁|lock\(op/) // reply 标记不应触发 lock re-acquire 文案
})

// ── group F byte-pin：on-post 注入文案逐字钉死（这些注入全确定性、无时间戳 → 整串 byte-exact）。
//    **坑**：lock-free 注入的 ⚠️ 串与 lockReacquireWarning 字节不同（无"（lock-maybe-free）"、用通用占位
//    `resource=..., from=你的别名`）；needArm 串前缀（【watcher 未武装】…）与 E 的 ambientRearmCmd 不同——均独立常量。
test('on-post lock-free 注入（maybe-free / timeout 两支）byte-pinned', async () => {
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); writeCursor('sidA', { broadcast: null })
  await writeResolved('sidA', 'lock-abc', { resource: 'src/auth', outcome: 'maybe-free' })
  const free = JSON.parse(runHook({ session_id: 'sidA', tool_name: 'Read' }, OFF)).hookSpecificOutput.additionalContext
  assert.equal(free, '🔓 你在等的区段锁有进展：\n• src/auth（可能已释放）\n⚠️ 被唤醒只表示“可以再试”、你**仍未持有**——必须再次 lock(op="acquire", resource=..., from=你的别名)，仅当返回 ✅ 才可进入该区段。')
  await writeResolved('sidA', 'lock-abc', { resource: 'src/auth', outcome: 'timeout' })
  const to = JSON.parse(runHook({ session_id: 'sidA', tool_name: 'Read' }, OFF)).hookSpecificOutput.additionalContext
  assert.equal(to, '🔓 你在等的区段锁有进展：\n• src/auth（等待超时）\n⚠️ 被唤醒只表示“可以再试”、你**仍未持有**——必须再次 lock(op="acquire", resource=..., from=你的别名)，仅当返回 ✅ 才可进入该区段。')
})
test('on-post reply 超时注入 byte-pinned', async () => {
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); writeCursor('sidA', { broadcast: null })
  await writeResolved('sidA', 'reply-x', { reqId: '01ABC', responder: 'jade-owl', outcome: 'timeout' })
  const ctx = JSON.parse(runHook({ session_id: 'sidA', tool_name: 'Read' }, OFF)).hookSpecificOutput.additionalContext
  assert.equal(ctx, '⏳ 你在等的应答已超时，暂无回应——自行决定重问 / 继续 / 放弃。')
})
test('on-post needArm（agent 模式）re-arm 提醒 byte-pinned', async () => {
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); writeCursor('sidA', { broadcast: null })
  const ctx = JSON.parse(runHook({ session_id: 'sidA', tool_name: 'Read' },
    { CLAUDE_PLUGIN_OPTION_IDLE_WAKE_MODE: 'agent', CLAUDE_PLUGIN_ROOT: '/plug/root' })).hookSpecificOutput.additionalContext
  assert.equal(ctx, '【watcher 未武装】若希望你 idle 时也能被邻居消息唤醒，请以 run_in_background 运行  node "/plug/root/scripts/watcher-run.mjs" sidA amber-fox')
})

