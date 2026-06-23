import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { writeSelf } from '../lib/identity.mjs'
import { joinProjectRoom, PROJECT_RID } from '../lib/room.mjs'
import { getMessageStore, __resetStores, getRoomStore } from '../lib/storage/index.mjs'
import { __flushRedisNamespace, __closeRedis, getRedisClient } from '../lib/storage/redis/conn.mjs'

// UserPromptSubmit = 第四个 wake:false 投递点（§9）：补「人类驱动 + 纯文本回答轮」缺口——该轮无工具调用
// → PostToolUse 不触发，现状只有 Stop 在回答**之后**续跑补投；此钩子让模型在生成回答**之前**就知情。
// 投递语义与 on-post-tool-use 同构（复用 collectUnread/commit、只投 wake:false、self-skip 按 sid、单调推进、幂等）。
// 相位特有铁律 I7：UserPromptSubmit 任何 exit≠0 会**抹掉用户刚提交的 prompt**（CC 平台语义）——故全程 try/catch
// 兜底 exit 0，宁可漏投（下次活动钩子必补）也绝不吞用户输入。本套件「非法输入不抹 prompt」即守护 I7。
const NS = 'test-hook-ups'

// 顶层探测：Redis 不可达则整套 SKIP（无 Redis 环境 npm test 仍绿）。
let redisUp = false
try { await getRedisClient(); redisUp = true } catch { redisUp = false }
const skipReason = redisUp ? false : 'Redis 不可达，跳过'
const t = (name, fn) => test(name, { skip: skipReason }, fn)

// 信箱按 sid keyed（§2.1）：pubInbox/listInbox 首参为收件会话 sid。
const pubInbox = (sid, m) => getMessageStore().post({ kind: 'inbox', sid, box: 'new' }, m)
const pubBcast = (m) => getRoomStore().post(PROJECT_RID, m)
const listInbox = (sid) => getMessageStore().list({ kind: 'inbox', sid, box: 'new' })

let dir
beforeEach(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  process.env.INTERCOM_PROJECT_DIR = dir; delete process.env.INTERCOM_DIR
  process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE = NS
  __resetStores()
  if (redisUp) await __flushRedisNamespace()
})
after(async () => {
  if (redisUp) await __flushRedisNamespace()
  await __closeRedis()
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'redis'
  delete process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE
  __resetStores()
})
// raw=true 时 input 原样喂给 stdin（用于 I7 非法 JSON 路径）；否则 JSON.stringify。
// execFileSync 在子进程 exit≠0 时**抛**——所以下面任何「不抛」的断言都顺带证明了脚本 exit 0。
function runHook(input, { raw = false } = {}) {
  return execFileSync(process.execPath, [join(process.cwd(), 'scripts/on-user-prompt-submit.mjs')], {
    input: raw ? input : JSON.stringify(input),
    env: { ...process.env, INTERCOM_PROJECT_DIR: dir, CLAUDE_PROJECT_DIR: dir, INTERCOM_DIR: '' },
    encoding: 'utf8',
  })
}

const pm = (id, body, wake = false) => ({ id, ts: 't', from: 'jade-owl', to: 'amber-fox', body, reply_to: null, ...(wake ? { wake: true } : {}) })
const bm = (id, body, wake = false) => ({ id, ts: 't', from: 'jade-owl', to: 'broadcast', body, reply_to: null, ...(wake ? { wake: true } : {}) })

t('有未读私信注入（hookEventName=UserPromptSubmit）', async () => {
  await writeSelf('sidA', 'amber-fox'); await joinProjectRoom({ sid: 'sidA', alias: null })
  await pubInbox('sidA', pm('01A', '请审查 PR'))
  const p = JSON.parse(runHook({ session_id: 'sidA', prompt: '继续' }))
  assert.equal(p.hookSpecificOutput.hookEventName, 'UserPromptSubmit')
  assert.match(p.hookSpecificOutput.additionalContext, /请审查 PR/)
})

t('无未读无输出（I6 空批静默）', async () => {
  await writeSelf('sidA', 'amber-fox'); await joinProjectRoom({ sid: 'sidA', alias: null })
  assert.equal(runHook({ session_id: 'sidA', prompt: '继续' }).trim(), '')
})

t('未注册静默退出', () => assert.equal(runHook({ session_id: 'unknown', prompt: 'x' }).trim(), ''))

t('非法 JSON 输入不抹 prompt（I7：兜底 exit 0、不崩、空输出）', () => {
  // 若实现漏了 try/catch，JSON.parse 抛 → 子进程 exit 1 → execFileSync 抛 → 本用例失败。
  // 这是 UserPromptSubmit 区别于其它三钩子的铁律：任何内部错误绝不非零退出（会抹用户 prompt）。
  assert.equal(runHook('this is not json{', { raw: true }).trim(), '')
})

// ── wake 正交投递（channel-centric A1）：钩子只投 wake:false（广播+私信），跳过 wake:true（归 channel）。 ──
t('钩子投 wake:false 私信；跳过 wake:true 私信（归 channel），且只 claim wake:false', async () => {
  await writeSelf('sidA', 'amber-fox'); await joinProjectRoom({ sid: 'sidA', alias: null })
  await pubInbox('sidA', pm('01F', 'fyi-dm', false))  // wake:false 私信 → 钩子投+claim
  await pubInbox('sidA', pm('01U', 'urgent-dm', true)) // wake:true 私信 → 钩子跳过（channel claim）
  const p = JSON.parse(runHook({ session_id: 'sidA', prompt: '继续' }))
  const ctx = p.hookSpecificOutput.additionalContext
  assert.match(ctx, /fyi-dm/, 'wake:false 私信须由钩子投递')
  assert.doesNotMatch(ctx, /urgent-dm/, 'wake:true 私信不由钩子投（归 channel）')
  assert.deepEqual((await listInbox('sidA')).map((m) => m.id).sort(), ['01U'], 'wake:true 私信仍在 new（钩子不碰）')
})

t('钩子投 wake:false 广播；跳过 wake:true 广播（归 channel）', async () => {
  await writeSelf('sidA', 'amber-fox'); await joinProjectRoom({ sid: 'sidA', alias: null })
  await pubBcast(bm('01S', 'silent-bcast', false))   // wake:false → 钩子投
  await pubBcast(bm('01W', 'wake-bcast', true))       // wake:true → 钩子跳过（channel 投）
  const p = JSON.parse(runHook({ session_id: 'sidA', prompt: '继续' }))
  const ctx = p.hookSpecificOutput.additionalContext
  assert.match(ctx, /silent-bcast/, 'wake:false 广播须由钩子投递')
  assert.doesNotMatch(ctx, /wake-bcast/, 'wake:true 广播不由钩子投（归 channel）')
})
