import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
// R2：roomcursor 已迁入 RoomStore——本地 shim 经 getRoomStore() 复现原 read/write/delete 水位 API。
const readRoomChanWatermark = (sid, rid) => getRoomStore().readChanWatermark(sid, rid)
const readRoomHookWatermark = (sid, rid) => getRoomStore().readHookWatermark(sid, rid)
import { PROJECT_RID } from '../lib/room.mjs'
import { readSelf } from '../lib/identity.mjs'
import { getStatus } from '../lib/status.mjs'
import { getSessionStore, getMessageStore, __resetStores, getRoomStore } from '../lib/storage/index.mjs'
import { __flushRedisNamespace, __closeRedis, getRedisClient, redisPrefix } from '../lib/storage/redis/conn.mjs'

// 阶段1 Redis 单后端：身份/游标/状态/消息全经 store。用独立 namespace 隔离键空间。
// 注：原 FS 版断言 .self/inbox/status/.cursors 的目录布局；Redis 下这些是 KV/消息端口记录、无文件，
// 故「占位未创建」改为「store 无对应记录」的等价断言；「.self mtime 刷新」改为 liveness freshness。
// B2：SessionStart 自动加入项目室 __project__（=广播全员室）——基线写 roomcur:*:<sid>:__project__（取代旧 bccur 广播双水位）。
const NS = 'test-hook-ss'

// 顶层探测：Redis 不可达则整套 SKIP（无 Redis 环境 npm test 仍绿）。
let redisUp = false
try { await getRedisClient(); redisUp = true } catch { redisUp = false }
const skipReason = redisUp ? false : 'Redis 不可达，跳过'
const t = (name, fn) => test(name, { skip: skipReason }, fn)

const pubBcast = (m) => getRoomStore().post(PROJECT_RID, m)
const listInbox = (alias) => getMessageStore().list({ kind: 'inbox', alias, box: 'new' })

let dir, cfg
beforeEach(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  cfg = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-')))
  process.env.INTERCOM_PROJECT_DIR = dir
  process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE = NS
  delete process.env.INTERCOM_DIR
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
function runHook(script, input, extraEnv = {}) {
  return execFileSync(process.execPath, [join(process.cwd(), 'scripts', script)], {
    input: JSON.stringify(input),
    env: { ...process.env, INTERCOM_PROJECT_DIR: dir, CLAUDE_PROJECT_DIR: dir, CLAUDE_CONFIG_DIR: cfg, INTERCOM_DIR: '', ...extraEnv },
    encoding: 'utf8',
  })
}
const aliasOf = (out) => JSON.parse(out).hookSpecificOutput.additionalContext.match(/你是同伴 \*\*(.+?)\*\*/)[1]

t('登记身份并注入；自动加入项目室（空项目基线=null）', async () => {
  const out = runHook('on-session-start.mjs', { session_id: 'sidA', source: 'startup' })
  const p = JSON.parse(out)
  assert.equal(p.hookSpecificOutput.hookEventName, 'SessionStart')
  const alias = aliasOf(out)
  // self 必建（可达性）：经 KV self 端口读到记录（Redis 下无 .self 文件）。
  assert.ok((await readSelf('sidA'))?.alias === alias, 'self 必建（可达性）')
  // 不建占位 inbox/status：store 无对应记录（等价于 FS 下不建目录/文件）。
  assert.deepEqual(await listInbox(alias), [], '不建占位 inbox（无消息记录）')
  assert.equal(await getStatus(alias), null, '不建占位 status')
  // B2：自动加入项目室 __project__（=广播全员室）。空项目 → join 基线=0（addMemberWithBaseline 空房基线=0，与 null 投递等价：seq≥1 恒 > 0）。
  assert.equal(await getRoomStore().isMember(PROJECT_RID, 'sidA'), true, '自动加入项目室')
  assert.equal(await readRoomChanWatermark('sidA', PROJECT_RID), 0, '空项目 join 基线=0（从现在起听）')
  assert.equal(await readRoomHookWatermark('sidA', PROJECT_RID), 0)
})

t('已有广播时自动 join 基线=当前 max（防淹没/不回放）', async () => {
  const { order } = await pubBcast({ id: '01A', ts: 't', from: 'x', to: 'broadcast', body: 'b', reply_to: null })
  runHook('on-session-start.mjs', { session_id: 'sidB', source: 'startup' })
  // B2：join 基线=加入瞬间项目室 max（=当前广播 _order），不回放历史。chan + hook 双水位各建基线。
  assert.equal(await readRoomChanWatermark('sidB', PROJECT_RID), order, '已有广播 → join 基线=当前 max')
  assert.equal(await readRoomHookWatermark('sidB', PROJECT_RID), order, 'hook 水位同基线')
})

t('重入复用别名', () => {
  const a1 = aliasOf(runHook('on-session-start.mjs', { session_id: 'sidA', source: 'startup' }))
  const a2 = aliasOf(runHook('on-session-start.mjs', { session_id: 'sidA', source: 'resume' }))
  assert.equal(a1, a2)
})

t('resume 刷新 beat_ts 新鲜度（H1：使陈旧门对活会话有效）', async () => {
  runHook('on-session-start.mjs', { session_id: 'sidA', source: 'startup' })
  // 直写一个陈旧 beat_ts（31 天前，数值 epoch-ms）→ freshness 远超任何 TTL。
  const rec = await readSelf('sidA')
  const c = await getRedisClient()
  await c.set(`${redisPrefix()}session:self:sidA`, JSON.stringify({ ...rec, beat_ts: Date.now() - 31 * 86400 * 1000 }))
  const staleAge = await getSessionStore().freshness('sidA')
  assert.ok(staleAge > 30 * 86400 * 1000, '陈旧前置：freshness 应远超 30 天')
  runHook('on-session-start.mjs', { session_id: 'sidA', source: 'resume' })
  const freshAge = await getSessionStore().freshness('sidA')
  assert.ok(freshAge < 60_000, 'resume 后 beat_ts 应刷新为近期（freshness < 60s）')
})

// ── group G：persona ctx 行为断言（含别名 + 工具清单 + 不再教填 from + 尾锚点结构）。
//    persona 文案随时可演化，不钉死整段 prose。
t('persona 工具清单含别名、不教填 from、附尾锚点（行为，不钉死措辞）', () => {
  const ctx = JSON.parse(runHook('on-session-start.mjs', { session_id: 'sidA', source: 'startup' })).hookSpecificOutput.additionalContext
  for (const tool of ['`list`', '`send`', '`status`', '`lock`', '`query`']) assert.ok(ctx.includes(tool), `persona 应列工具 ${tool}`)
  assert.ok(!ctx.includes('lock_list'), 'persona 不再宣传已移除的 lock_list 工具（活动锁查看并入 list）')
  assert.ok(!ctx.includes('from 必须填') && !/\bfrom=/.test(ctx), 'persona 不再教模型填 from（服务器自动解析）')
  assert.ok(/）$/.test(ctx.trimEnd()), 'persona 以括号锚点收尾（结构，措辞不钉死）')
})
