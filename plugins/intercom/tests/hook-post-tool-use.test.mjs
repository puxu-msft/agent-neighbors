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

// 阶段1 Redis 单后端：播种经 store.publish、读断言经 store.list。用独立 namespace 隔离键空间。
// 投递游标统一：钩子（hook 轨）投本会话**一切待告知**（两类 wake，广播+私信），channel 有 wake:true 才投并捎带 wake:false；单游标跨轨零重复。
// B2：广播=项目室 __project__——收广播须先 joinProjectRoom（基线 null，先 join 再 publish 听后续）；取代旧 hook 水位基线。
const NS = 'test-hook-ptu'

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
function runHook(input, extraEnv = {}) {
  return execFileSync(process.execPath, [join(process.cwd(), 'scripts/on-post-tool-use.mjs')], {
    input: JSON.stringify(input),
    env: { ...process.env, INTERCOM_PROJECT_DIR: dir, CLAUDE_PROJECT_DIR: dir, INTERCOM_DIR: '', ...extraEnv },
    encoding: 'utf8',
  })
}
const OFF = { CLAUDE_PLUGIN_OPTION_IDLE_WATCH: '0' } // 隔离投递路径，关掉 idle-watch 的 re-arm 提醒
t('有未读私信注入', async () => {
  await writeSelf('sidA', 'amber-fox'); await joinProjectRoom({ sid: 'sidA', alias: null })
  await pubInbox('sidA', { id: '01A', ts: 't', from: 'jade-owl', to: 'amber-fox', body: '请审查', reply_to: null })
  const p = JSON.parse(runHook({ session_id: 'sidA', tool_name: 'Read' }, OFF))
  assert.equal(p.hookSpecificOutput.hookEventName, 'PostToolUse')
  assert.match(p.hookSpecificOutput.additionalContext, /请审查/)
})
t('无未读无输出（投递路径；idle-watch 关闭）', async () => {
  await writeSelf('sidA', 'amber-fox'); await joinProjectRoom({ sid: 'sidA', alias: null })
  assert.equal(runHook({ session_id: 'sidA', tool_name: 'Read' }, OFF).trim(), '')
})
t('未注册静默退出', () => assert.equal(runHook({ session_id: 'unknown', tool_name: 'Read' }).trim(), ''))

// ── 投递游标统一：钩子（hook 轨）投本会话**一切待告知**（两类 wake，广播+私信都投并 claim）；channel 未跑则 hook 兜底。 ──
const pm = (id, body, wake = false) => ({ id, ts: 't', from: 'jade-owl', to: 'amber-fox', body, reply_to: null, ...(wake ? { wake: true } : {}) })
const bm = (id, body, wake = false) => ({ id, ts: 't', from: 'jade-owl', to: 'broadcast', body, reply_to: null, ...(wake ? { wake: true } : {}) })

t('钩子投本会话一切待告知广播（wake:false + wake:true 都投，统一投递、兜底）', async () => {
  await writeSelf('sidA', 'amber-fox'); await joinProjectRoom({ sid: 'sidA', alias: null })
  await pubBcast(bm('01S', 'silent-bcast', false))
  await pubBcast(bm('01W', 'wake-bcast', true))
  const p = JSON.parse(runHook({ session_id: 'sidA', tool_name: 'Read' }, OFF))
  const ctx = p.hookSpecificOutput.additionalContext
  assert.match(ctx, /silent-bcast/, 'wake:false 广播投递')
  assert.match(ctx, /wake-bcast/, 'wake:true 广播也由钩子投（channel 未跑则兜底，零 stranding）')
})

t('钩子投本会话一切待告知私信（wake:false + wake:true 都投并 claim）', async () => {
  await writeSelf('sidA', 'amber-fox'); await joinProjectRoom({ sid: 'sidA', alias: null })
  await pubInbox('sidA', pm('01F', 'fyi-dm', false))  // wake:false 私信
  await pubInbox('sidA', pm('01U', 'urgent-dm', true)) // wake:true 私信
  const p = JSON.parse(runHook({ session_id: 'sidA', tool_name: 'Read' }, OFF))
  const ctx = p.hookSpecificOutput.additionalContext
  assert.match(ctx, /fyi-dm/, 'wake:false 私信投递')
  assert.match(ctx, /urgent-dm/, 'wake:true 私信也由钩子投（统一投递、兜底）')
  // 钩子投出即按各自 wake claim → 两条都移出 new
  assert.deepEqual((await listInbox('sidA')).map((m) => m.id).sort(), [], '两类私信都 claim 移出 new')
})

// ── lock-free 唤醒呈现（.resolved 标记）与 needArm（agent 模式 re-arm）注入已随 A2b 删除：
//    lock 等待收口为 lock(wait) 同步 handler（§8.2），on-post 不再注入 lock-progress/reply-timeout/re-arm。
