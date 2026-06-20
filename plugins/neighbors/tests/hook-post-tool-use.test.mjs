import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { ensureDirs, ensureInbox } from '../lib/paths.mjs'
import { writeSelf } from '../lib/identity.mjs'
import { writeHookWatermark } from '../lib/cursor.mjs'
import { writeResolved } from '../lib/waits.mjs'
import { getMessageStore, __resetStores } from '../lib/storage/index.mjs'
import { __flushRedisNamespace, __closeRedis, getRedisClient } from '../lib/storage/redis/conn.mjs'

// 阶段1 Redis 单后端：播种经 store.publish、读断言经 store.list。用独立 namespace 隔离键空间。
// channel-centric A1：钩子投**一切 wake:false**（广播 + 私信），channel 投 wake:true，按 wake 互斥、无去重层。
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
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); await writeHookWatermark('sidA', { broadcast: null })
  await pubInbox('sidA', { id: '01A', ts: 't', from: 'jade-owl', to: 'amber-fox', body: '请审查', reply_to: null })
  const p = JSON.parse(runHook({ session_id: 'sidA', tool_name: 'Read' }, OFF))
  assert.equal(p.hookSpecificOutput.hookEventName, 'PostToolUse')
  assert.match(p.hookSpecificOutput.additionalContext, /请审查/)
})
t('无未读无输出（投递路径；idle-watch 关闭）', async () => {
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); await writeHookWatermark('sidA', { broadcast: null })
  assert.equal(runHook({ session_id: 'sidA', tool_name: 'Read' }, OFF).trim(), '')
})
t('未注册静默退出', () => assert.equal(runHook({ session_id: 'unknown', tool_name: 'Read' }).trim(), ''))
t('hook 模式（默认）+ watcher 未武装 → 无未读则无输出（re-arm 由 asyncRewake 钩子自动接管，不打扰 agent）', async () => {
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); await writeHookWatermark('sidA', { broadcast: null })
  assert.equal(runHook({ session_id: 'sidA', tool_name: 'Read' }).trim(), '')
})
t('agent 模式 + watcher 未武装 → 无未读也注入 re-arm 提醒（旧版路径保留）', async () => {
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); await writeHookWatermark('sidA', { broadcast: null })
  const p = JSON.parse(runHook({ session_id: 'sidA', tool_name: 'Read' }, { CLAUDE_PLUGIN_OPTION_IDLE_WAKE_MODE: 'agent' }))
  assert.match(p.hookSpecificOutput.additionalContext, /watcher 未武装/)
  assert.match(p.hookSpecificOutput.additionalContext, /watcher-run\.mjs/)
})

// ── wake 正交投递（channel-centric A1）：钩子只投 wake:false（广播+私信），跳过 wake:true（归 channel）。 ──
const pm = (id, body, wake = false) => ({ id, ts: 't', from: 'jade-owl', to: 'amber-fox', body, reply_to: null, ...(wake ? { wake: true } : {}) })
const bm = (id, body, wake = false) => ({ id, ts: 't', from: 'jade-owl', to: 'broadcast', body, reply_to: null, ...(wake ? { wake: true } : {}) })

t('钩子投 wake:false 广播；跳过 wake:true 广播（归 channel），但 hook 水位越过它（不卡死）', async () => {
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); await writeHookWatermark('sidA', { broadcast: null })
  await pubBcast(bm('01S', 'silent-bcast', false))   // wake:false → 钩子投
  await pubBcast(bm('01W', 'wake-bcast', true))       // wake:true → 钩子跳过（channel 投）
  const p = JSON.parse(runHook({ session_id: 'sidA', tool_name: 'Read' }, OFF))
  const ctx = p.hookSpecificOutput.additionalContext
  assert.match(ctx, /silent-bcast/, 'wake:false 广播须由钩子投递')
  assert.doesNotMatch(ctx, /wake-bcast/, 'wake:true 广播不由钩子投（归 channel）')
})

t('钩子投 wake:false 私信；跳过 wake:true 私信（归 channel）', async () => {
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); await writeHookWatermark('sidA', { broadcast: null })
  await pubInbox('sidA', pm('01F', 'fyi-dm', false))  // wake:false 私信 → 钩子投+claim
  await pubInbox('sidA', pm('01U', 'urgent-dm', true)) // wake:true 私信 → 钩子跳过（channel claim）
  const p = JSON.parse(runHook({ session_id: 'sidA', tool_name: 'Read' }, OFF))
  const ctx = p.hookSpecificOutput.additionalContext
  assert.match(ctx, /fyi-dm/, 'wake:false 私信须由钩子投递')
  assert.doesNotMatch(ctx, /urgent-dm/, 'wake:true 私信不由钩子投（归 channel）')
  // 钩子只 claim(expectWake=false) → wake:false 移出 new，wake:true 仍留 new（待 channel claim）
  assert.deepEqual((await listInbox('sidA')).map((m) => m.id).sort(), ['01U'], 'wake:true 私信仍在 new（钩子不碰）')
})

// ── lock-free 唤醒呈现（.resolved 标记，idle-rewake settle 写入）──
t('.resolved(maybe-free) → 注入 re-acquire 指引并排空（仅注入一次）', async () => {
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); await writeHookWatermark('sidA', { broadcast: null })
  await writeResolved('sidA', 'lock-abc', { resource: 'src/auth', outcome: 'maybe-free' })
  const p = JSON.parse(runHook({ session_id: 'sidA', tool_name: 'Read' }, OFF))
  const ctx = p.hookSpecificOutput.additionalContext
  assert.match(ctx, /src\/auth/); assert.match(ctx, /可能已释放/)
  assert.match(ctx, /仍未持有/); assert.match(ctx, /lock\(action="acquire"/)
  assert.equal(runHook({ session_id: 'sidA', tool_name: 'Read' }, OFF).trim(), '', '已排空 → 第二次无输出')
})

t('.resolved(timeout) → 注入“等待超时”', async () => {
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); await writeHookWatermark('sidA', { broadcast: null })
  await writeResolved('sidA', 'lock-abc', { resource: 'src/auth', outcome: 'timeout' })
  const p = JSON.parse(runHook({ session_id: 'sidA', tool_name: 'Read' }, OFF))
  assert.match(p.hookSpecificOutput.additionalContext, /等待超时/)
})

t('.resolved reply(timeout，无 resource) → 注入“应答超时，自行决定”，不误用 lock 文案', async () => {
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); await writeHookWatermark('sidA', { broadcast: null })
  await writeResolved('sidA', 'reply-x', { reqId: '01ABC', responder: 'jade-owl', outcome: 'timeout' })
  const ctx = JSON.parse(runHook({ session_id: 'sidA', tool_name: 'Read' }, OFF)).hookSpecificOutput.additionalContext
  assert.match(ctx, /应答.*超时|超时.*自行决定/)
  assert.doesNotMatch(ctx, /区段锁|lock\(action/) // reply 标记不应触发 lock re-acquire 文案
})

// ── group F：on-post lock-free 注入行为断言（含锁行 + 再 acquire 命令 + 不含 from=；超时/释放分支可辨）。
//    注入文案随时可演化，不钉死整句 prose。
t('on-post lock-free 注入（maybe-free / timeout 两支）行为', async () => {
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); await writeHookWatermark('sidA', { broadcast: null })
  await writeResolved('sidA', 'lock-abc', { resource: 'src/auth', outcome: 'maybe-free' })
  const free = JSON.parse(runHook({ session_id: 'sidA', tool_name: 'Read' }, OFF)).hookSpecificOutput.additionalContext
  assert.ok(free.includes('src/auth') && /lock\(action="acquire"/.test(free) && !/from=/.test(free) && /释放/.test(free), `maybe-free 注入应含锁+再acquire命令+无from+释放语: ${free}`)
  await writeResolved('sidA', 'lock-abc', { resource: 'src/auth', outcome: 'timeout' })
  const to = JSON.parse(runHook({ session_id: 'sidA', tool_name: 'Read' }, OFF)).hookSpecificOutput.additionalContext
  assert.ok(to.includes('src/auth') && /lock\(action="acquire"/.test(to) && !/from=/.test(to) && /超时/.test(to), `timeout 注入应含锁+再acquire命令+无from+超时语: ${to}`)
})
// reply 超时注入的行为已由上面 ".resolved reply(timeout) → 注入应答超时" 覆盖，不再 byte-pin 整句。
t('on-post needArm（agent 模式）注入 re-arm 命令（结构，措辞不钉死）', async () => {
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); await writeHookWatermark('sidA', { broadcast: null })
  const ctx = JSON.parse(runHook({ session_id: 'sidA', tool_name: 'Read' },
    { CLAUDE_PLUGIN_OPTION_IDLE_WAKE_MODE: 'agent', CLAUDE_PLUGIN_ROOT: '/plug/root' })).hookSpecificOutput.additionalContext
  assert.match(ctx, /未武装/, 'needArm 提醒')
  assert.match(ctx, /node "\/plug\/root\/scripts\/watcher-run\.mjs" sidA amber-fox/, 're-arm 命令结构（含正确 root/sid/alias）')
})
