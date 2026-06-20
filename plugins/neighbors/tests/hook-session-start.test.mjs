import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { readChanWatermark, readHookWatermark } from '../lib/cursor.mjs'
import { readSelf } from '../lib/identity.mjs'
import { getStatus } from '../lib/status.mjs'
import { getKvStore, getMessageStore, getLivenessStore, __resetStores } from '../lib/storage/index.mjs'
import { __flushRedisNamespace, __closeRedis, getRedisClient } from '../lib/storage/redis/conn.mjs'

// 阶段1 Redis 单后端：身份/游标/状态/消息全经 store。用独立 namespace 隔离键空间。
// 注：原 FS 版断言 .self/inbox/status/.cursors 的目录布局；Redis 下这些是 KV/消息端口记录、无文件，
// 故「占位未创建」改为「store 无对应记录」的等价断言；「.self mtime 刷新」改为 liveness freshness。
const NS = 'test-hook-ss'

// 顶层探测：Redis 不可达则整套 SKIP（无 Redis 环境 npm test 仍绿）。
let redisUp = false
try { await getRedisClient(); redisUp = true } catch { redisUp = false }
const skipReason = redisUp ? false : 'Redis 不可达，跳过'
const t = (name, fn) => test(name, { skip: skipReason }, fn)

const pubBcast = (m) => getMessageStore().publish({ kind: 'broadcast' }, m)
const listInbox = (alias) => getMessageStore().list({ kind: 'inbox', alias, box: 'new' })

let dir, cfg
beforeEach(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  cfg = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-')))
  process.env.NEIGHBORS_PROJECT_DIR = dir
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
function runHook(script, input, extraEnv = {}) {
  return execFileSync(process.execPath, [join(process.cwd(), 'scripts', script)], {
    input: JSON.stringify(input),
    env: { ...process.env, NEIGHBORS_PROJECT_DIR: dir, CLAUDE_PROJECT_DIR: dir, CLAUDE_CONFIG_DIR: cfg, NEIGHBORS_DIR: '', ...extraEnv },
    encoding: 'utf8',
  })
}
const aliasOf = (out) => JSON.parse(out).hookSpecificOutput.additionalContext.match(/你是邻居 \*\*(.+?)\*\*/)[1]

t('登记身份并注入；不创建占位 inbox/status/cursor', async () => {
  const out = runHook('on-session-start.mjs', { session_id: 'sidA', source: 'startup' })
  const p = JSON.parse(out)
  assert.equal(p.hookSpecificOutput.hookEventName, 'SessionStart')
  const alias = aliasOf(out)
  // self 必建（可达性）：经 KV self 端口读到记录（Redis 下无 .self 文件）。
  assert.ok((await readSelf('sidA'))?.alias === alias, 'self 必建（可达性）')
  // 不建占位 inbox/status/cursor：store 无对应记录（等价于 FS 下不建目录/文件）。
  assert.deepEqual(await listInbox(alias), [], '不建占位 inbox（无消息记录）')
  assert.equal(await getStatus(alias), null, '不建占位 status')
  assert.equal(await getKvStore().get({ ns: 'bccur:chan', id: 'sidA' }), null, '空项目无广播 → 不建 chan 水位')
  assert.equal(await getKvStore().get({ ns: 'bccur:hook', id: 'sidA' }), null, '空项目无广播 → 不建 hook 水位')
})

t('已有广播时建游标防淹没', async () => {
  const { order } = await pubBcast({ id: '01A', ts: 't', from: 'x', to: 'broadcast', body: 'b', reply_to: null })
  runHook('on-session-start.mjs', { session_id: 'sidB', source: 'startup' })
  // Redis 下水位值是 publish 铸的 _order seq（≠字面 id），故锚真实 order。channel-centric A1：chan + hook 双水位各建基线。
  assert.notEqual(await getKvStore().get({ ns: 'bccur:chan', id: 'sidB' }), null, '已有广播 → 建 chan 水位')
  assert.equal((await readChanWatermark('sidB')).broadcast, order)
  assert.equal((await readHookWatermark('sidB')).broadcast, order, 'hook 水位同基线')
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
  await getKvStore().put({ ns: 'self', id: 'sidA' }, { ...rec, beat_ts: Date.now() - 31 * 86400 * 1000 })
  const staleAge = await getLivenessStore().freshness('sidA')
  assert.ok(staleAge > 30 * 86400 * 1000, '陈旧前置：freshness 应远超 30 天')
  runHook('on-session-start.mjs', { session_id: 'sidA', source: 'resume' })
  const freshAge = await getLivenessStore().freshness('sidA')
  assert.ok(freshAge < 60_000, 'resume 后 beat_ts 应刷新为近期（freshness < 60s）')
})

// ── group G：persona ctx 行为断言（含别名 + 工具清单 + 不再教填 from + 尾锚点结构）。
//    persona 文案随时可演化，不钉死整段 prose。
t('persona 工具清单含别名、不教填 from、附尾锚点（行为，不钉死措辞）', () => {
  const ctx = JSON.parse(runHook('on-session-start.mjs', { session_id: 'sidA', source: 'startup' })).hookSpecificOutput.additionalContext
  for (const tool of ['`list`', '`send`', '`status`', '`lock`', '`query`']) assert.ok(ctx.includes(tool), `persona 应列工具 ${tool}`)
  assert.ok(!ctx.includes('from 必须填') && !/\bfrom=/.test(ctx), 'persona 不再教模型填 from（服务器自动解析）')
  assert.ok(/）$/.test(ctx.trimEnd()), 'persona 以括号锚点收尾（结构，措辞不钉死）')
})
t('persona idle-arm 提醒含 watcher-run 命令（agent 模式，行为）', () => {
  const ctx = JSON.parse(runHook('on-session-start.mjs', { session_id: 'sidA', source: 'startup' },
    { CLAUDE_PLUGIN_OPTION_IDLE_WAKE_MODE: 'agent', CLAUDE_PLUGIN_ROOT: '/plug/root' })).hookSpecificOutput.additionalContext
  const alias = ctx.match(/你是邻居 \*\*(.+?)\*\*/)[1]
  assert.ok(ctx.includes(`node "/plug/root/scripts/watcher-run.mjs" sidA ${alias}`), `idle-arm 应含 watcher-run 命令（结构，措辞不钉死）:\n${ctx}`)
})
