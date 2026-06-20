import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { ensureDirs, ensureInbox } from '../lib/paths.mjs'
import { writeSelf } from '../lib/identity.mjs'
import { writeCursor } from '../lib/cursor.mjs'
import { writeChannelLive } from '../lib/channelmark.mjs'
import { writeChanCursor } from '../lib/chancursor.mjs'
import { writeResolved } from '../lib/waits.mjs'
import { getMessageStore, __resetStores } from '../lib/storage/index.mjs'
import { __flushRedisNamespace, __closeRedis, getRedisClient } from '../lib/storage/redis/conn.mjs'

// 阶段1 Redis 单后端：播种经 store.publish、读断言经 store.list。用独立 namespace 隔离键空间。
const NS = 'test-hook-ptu'

// 顶层探测：Redis 不可达则整套 SKIP（无 Redis 环境 npm test 仍绿）。
let redisUp = false
try { await getRedisClient(); redisUp = true } catch { redisUp = false }
const skipReason = redisUp ? false : 'Redis 不可达，跳过'
const t = (name, fn) => test(name, { skip: skipReason }, fn)

// 信箱按 sid keyed（§2.1）：pubInbox/listInbox 首参为收件会话 sid。
const pubInbox = (sid, m) => getMessageStore().publish({ kind: 'inbox', sid, box: 'new' }, m)
const pubBcast = (m) => getMessageStore().publish({ kind: 'broadcast' }, m)
const listInbox = (sid) => getMessageStore().list({ kind: 'inbox', sid, box: 'new' })

let dir
beforeEach(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  process.env.NEIGHBORS_PROJECT_DIR = dir; delete process.env.NEIGHBORS_DIR
  process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE = NS
  __resetStores()
  if (redisUp) await __flushRedisNamespace()
  ensureDirs()
})
after(async () => {
  if (redisUp) await __flushRedisNamespace()
  await __closeRedis()
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'redis'
  delete process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE
  __resetStores()
})
function runHook(input, extraEnv = {}) {
  return execFileSync(process.execPath, [join(process.cwd(), 'scripts/on-post-tool-use.mjs')], {
    input: JSON.stringify(input),
    env: { ...process.env, NEIGHBORS_PROJECT_DIR: dir, CLAUDE_PROJECT_DIR: dir, NEIGHBORS_DIR: '', ...extraEnv },
    encoding: 'utf8',
  })
}
const OFF = { CLAUDE_PLUGIN_OPTION_IDLE_WATCH: '0' } // 隔离投递路径，关掉 idle-watch 的 re-arm 提醒
t('有未读私信注入', async () => {
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); await writeCursor('sidA', { broadcast: null })
  await pubInbox('sidA', { id: '01A', ts: 't', from: 'jade-owl', to: 'amber-fox', body: '请审查', reply_to: null })
  const p = JSON.parse(runHook({ session_id: 'sidA', tool_name: 'Read' }, OFF))
  assert.equal(p.hookSpecificOutput.hookEventName, 'PostToolUse')
  assert.match(p.hookSpecificOutput.additionalContext, /请审查/)
})
t('无未读无输出（投递路径；idle-watch 关闭）', async () => {
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); await writeCursor('sidA', { broadcast: null })
  assert.equal(runHook({ session_id: 'sidA', tool_name: 'Read' }, OFF).trim(), '')
})
t('未注册静默退出', () => assert.equal(runHook({ session_id: 'unknown', tool_name: 'Read' }).trim(), ''))
t('hook 模式（默认）+ watcher 未武装 → 无未读则无输出（re-arm 由 asyncRewake 钩子自动接管，不打扰 agent）', async () => {
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); await writeCursor('sidA', { broadcast: null })
  assert.equal(runHook({ session_id: 'sidA', tool_name: 'Read' }).trim(), '')
})
t('agent 模式 + watcher 未武装 → 无未读也注入 re-arm 提醒（旧版路径保留）', async () => {
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); await writeCursor('sidA', { broadcast: null })
  const p = JSON.parse(runHook({ session_id: 'sidA', tool_name: 'Read' }, { CLAUDE_PLUGIN_OPTION_IDLE_WAKE_MODE: 'agent' }))
  assert.match(p.hookSpecificOutput.additionalContext, /watcher 未武装/)
  assert.match(p.hookSpecificOutput.additionalContext, /watcher-run\.mjs/)
})

// ── 内容去重（channel 模式标记新鲜时）──
const pm = (id, body) => ({ id, ts: 't', from: 'jade-owl', to: 'amber-fox', body, reply_to: null })
const bm = (id, body, wake = true) => ({ id, ts: 't', from: 'jade-owl', to: 'broadcast', body, reply_to: null, ...(wake ? { wake: true } : {}) }) // 默认 wake:true——经 channel 推送的广播必 wake:true
function seedChannelLive(sid, chan) {
  writeChannelLive(sid, 'channel')
  return writeChanCursor(sid, chan)
}

t('channel 模式：channel 已推送的私信被抑制（不注入），但仍 commit（移出 new）', async () => {
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); await writeCursor('sidA', { broadcast: null })
  // 01A 落在 (Base, cursor] = 已推送。Redis 下 _order 是 publish 铸的数值 seq（≠字面 id），故游标锚真实 _order。
  const { order } = await pubInbox('sidA', pm('01A', 'already-pushed'))
  await seedChannelLive('sidA', { broadcast: null, inbox: order, broadcastBase: null, inboxBase: order - 1 })
  const out = runHook({ session_id: 'sidA', tool_name: 'Read' }, OFF).trim()
  assert.equal(out, '', '已推送消息不应再注入')
  assert.deepEqual((await listInbox('sidA')).map((m) => m.id), [], '但仍须 commit（移出 new，不堆积）')
})

t('channel 模式：积压(id≤Base)与尚未推送(id>cursor)仍注入；已推送的被剔除', async () => {
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); await writeCursor('sidA', { broadcast: null })
  await pubInbox('sidA', pm('00', 'backlog'))            // ≤ Base → 显示
  const { order } = await pubInbox('sidA', pm('02', 'pushed'))    // (Base,cursor] → 抑制
  await pubInbox('sidA', pm('03', 'not-yet'))            // > cursor → 显示
  await seedChannelLive('sidA', { broadcast: null, inbox: order, broadcastBase: null, inboxBase: order - 1 })
  const p = JSON.parse(runHook({ session_id: 'sidA', tool_name: 'Read' }, OFF))
  const ctx = p.hookSpecificOutput.additionalContext
  assert.match(ctx, /backlog/, '积压须注入')
  assert.match(ctx, /not-yet/, '尚未推送须注入')
  assert.doesNotMatch(ctx, /pushed/, '已推送须抑制')
  // 三条都 commit（含已推送的 02）→ new 清空
  assert.deepEqual((await listInbox('sidA')).map((m) => m.id), [])
})

t('channel 模式：广播去重独立于私信字段', async () => {
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); await writeCursor('sidA', { broadcast: null })
  const { order } = await pubBcast(bm('02', 'bcast-pushed'))
  await pubBcast(bm('03', 'bcast-new'))
  await seedChannelLive('sidA', { broadcast: order, inbox: null, broadcastBase: order - 1, inboxBase: null })
  const p = JSON.parse(runHook({ session_id: 'sidA', tool_name: 'Read' }, OFF))
  const ctx = p.hookSpecificOutput.additionalContext
  assert.doesNotMatch(ctx, /bcast-pushed/, '已推送广播须抑制')
  assert.match(ctx, /bcast-new/, '未推广播须注入')
})

t('channel 模式：wake=false 广播不被抑制（不经 channel、钩子全权投递，绝不丢）', async () => {
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); await writeCursor('sidA', { broadcast: null })
  // 02 落在 channel 推送区间，但 wake=false → channelPushed 恒 false → 钩子须显示（不丢）
  const { order } = await pubBcast(bm('02', 'silent-bcast', false))
  await seedChannelLive('sidA', { broadcast: order, inbox: null, broadcastBase: order - 1, inboxBase: null })
  const p = JSON.parse(runHook({ session_id: 'sidA', tool_name: 'Read' }, OFF))
  assert.match(p.hookSpecificOutput.additionalContext, /silent-bcast/, 'wake=false 广播即便落在 channel 区间，也须经钩子显示（不经 channel、不丢）')
})

t('auto 模式（marker=auto）→ 不去重，全部注入（Step-1 行为保留）', async () => {
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); await writeCursor('sidA', { broadcast: null })
  writeChannelLive('sidA', 'auto') // 非 channel
  const { order } = await pubInbox('sidA', pm('01A', 'would-be-pushed'))
  await writeChanCursor('sidA', { broadcast: null, inbox: order, broadcastBase: null, inboxBase: order - 1 })
  const p = JSON.parse(runHook({ session_id: 'sidA', tool_name: 'Read' }, OFF))
  assert.match(p.hookSpecificOutput.additionalContext, /would-be-pushed/, 'auto 模式绝不抑制')
})

t('无标记 → 不去重，全部注入（保守）', async () => {
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); await writeCursor('sidA', { broadcast: null })
  const { order } = await pubInbox('sidA', pm('01A', 'no-marker'))
  await writeChanCursor('sidA', { broadcast: null, inbox: order, broadcastBase: null, inboxBase: order - 1 })
  const p = JSON.parse(runHook({ session_id: 'sidA', tool_name: 'Read' }, OFF))
  assert.match(p.hookSpecificOutput.additionalContext, /no-marker/, '无标记不抑制')
})

// ── lock-free 唤醒呈现（.resolved 标记，idle-rewake settle 写入）──
t('.resolved(maybe-free) → 注入 re-acquire 指引并排空（仅注入一次）', async () => {
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); await writeCursor('sidA', { broadcast: null })
  await writeResolved('sidA', 'lock-abc', { resource: 'src/auth', outcome: 'maybe-free' })
  const p = JSON.parse(runHook({ session_id: 'sidA', tool_name: 'Read' }, OFF))
  const ctx = p.hookSpecificOutput.additionalContext
  assert.match(ctx, /src\/auth/); assert.match(ctx, /可能已释放/)
  assert.match(ctx, /仍未持有/); assert.match(ctx, /lock\(action="acquire"/)
  assert.equal(runHook({ session_id: 'sidA', tool_name: 'Read' }, OFF).trim(), '', '已排空 → 第二次无输出')
})

t('.resolved(timeout) → 注入“等待超时”', async () => {
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); await writeCursor('sidA', { broadcast: null })
  await writeResolved('sidA', 'lock-abc', { resource: 'src/auth', outcome: 'timeout' })
  const p = JSON.parse(runHook({ session_id: 'sidA', tool_name: 'Read' }, OFF))
  assert.match(p.hookSpecificOutput.additionalContext, /等待超时/)
})

t('.resolved reply(timeout，无 resource) → 注入“应答超时，自行决定”，不误用 lock 文案', async () => {
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); await writeCursor('sidA', { broadcast: null })
  await writeResolved('sidA', 'reply-x', { reqId: '01ABC', responder: 'jade-owl', outcome: 'timeout' })
  const ctx = JSON.parse(runHook({ session_id: 'sidA', tool_name: 'Read' }, OFF)).hookSpecificOutput.additionalContext
  assert.match(ctx, /应答.*超时|超时.*自行决定/)
  assert.doesNotMatch(ctx, /区段锁|lock\(action/) // reply 标记不应触发 lock re-acquire 文案
})

// ── group F：on-post lock-free 注入行为断言（含锁行 + 再 acquire 命令 + 不含 from=；超时/释放分支可辨）。
//    注入文案随时可演化，不钉死整句 prose。
t('on-post lock-free 注入（maybe-free / timeout 两支）行为', async () => {
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); await writeCursor('sidA', { broadcast: null })
  await writeResolved('sidA', 'lock-abc', { resource: 'src/auth', outcome: 'maybe-free' })
  const free = JSON.parse(runHook({ session_id: 'sidA', tool_name: 'Read' }, OFF)).hookSpecificOutput.additionalContext
  assert.ok(free.includes('src/auth') && /lock\(action="acquire"/.test(free) && !/from=/.test(free) && /释放/.test(free), `maybe-free 注入应含锁+再acquire命令+无from+释放语: ${free}`)
  await writeResolved('sidA', 'lock-abc', { resource: 'src/auth', outcome: 'timeout' })
  const to = JSON.parse(runHook({ session_id: 'sidA', tool_name: 'Read' }, OFF)).hookSpecificOutput.additionalContext
  assert.ok(to.includes('src/auth') && /lock\(action="acquire"/.test(to) && !/from=/.test(to) && /超时/.test(to), `timeout 注入应含锁+再acquire命令+无from+超时语: ${to}`)
})
// reply 超时注入的行为已由上面 ".resolved reply(timeout) → 注入应答超时" 覆盖，不再 byte-pin 整句。
t('on-post needArm（agent 模式）注入 re-arm 命令（结构，措辞不钉死）', async () => {
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); await writeCursor('sidA', { broadcast: null })
  const ctx = JSON.parse(runHook({ session_id: 'sidA', tool_name: 'Read' },
    { CLAUDE_PLUGIN_OPTION_IDLE_WAKE_MODE: 'agent', CLAUDE_PLUGIN_ROOT: '/plug/root' })).hookSpecificOutput.additionalContext
  assert.match(ctx, /未武装/, 'needArm 提醒')
  assert.match(ctx, /node "\/plug\/root\/scripts\/watcher-run\.mjs" sidA amber-fox/, 're-arm 命令结构（含正确 root/sid/alias）')
})
