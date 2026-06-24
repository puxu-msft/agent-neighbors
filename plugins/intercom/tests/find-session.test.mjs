import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { claudeConfigDir } from '../lib/sessions.mjs'
import { setStatus } from '../lib/status.mjs'
import { lockAcquire } from '../lib/locks.mjs'
import { getMessageStore, __resetStores } from '../lib/storage/index.mjs'
import { __flushRedisNamespace, __closeRedis, getRedisClient, redisPrefix } from '../lib/storage/redis/conn.mjs'
import { registerRaw, seedSelfWithBeat } from './helpers.mjs'
import {
  describeSessions, parseArgs, renderText, renderAll, runCli,
} from '../scripts/find-session.mjs'

// 固定基准时刻（注入，确保 liveness 判定确定性）。
const NOW = Date.parse('2026-06-16T12:00:00.000Z')
const DEAD_PID = 2147483646 // 不太可能存活的 pid（与 sessions.test 同惯例）

// 阶段1 Redis 单后端：self/inbox/status/lock 全经 Redis 端口。用独立 namespace 隔离键空间，
// 每个测试前 flush 本前缀（不 flushDb 全库，避免跨文件并行互相清空）。
const NS = 'test-find-session'

// 顶层探测：Redis 不可达则整套 SKIP（与 redis-* 契约同惯例，无 Redis 环境 npm test 仍绿）。
let redisUp = false
try {
  await getRedisClient()
  redisUp = true
} catch {
  redisUp = false
}
const skipReason = redisUp ? false : 'Redis 不可达，跳过'
const t = (name, fn) => test(name, { skip: skipReason }, fn)

let proj
beforeEach(async () => {
  proj = realpathSync(mkdtempSync(join(tmpdir(), 'fs-proj-')))
  process.env.INTERCOM_PROJECT_DIR = proj
  process.env.CLAUDE_CONFIG_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'fs-cfg-')))
  process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE = NS
  delete process.env.INTERCOM_DIR
  delete process.env.CLAUDE_PLUGIN_OPTION_LIVENESS_TTL // 用默认 45s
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

// 写一条 self 记录（可控 beat_ts）经 Redis 端口（与运行时 readSelf 同 session:self:<sid> 键）。
// 阶段2：beat_ts 拆独立子键 → 写 self 主键(无 beat_ts) + beat 子键＝beatMs（数值 epoch-ms）。
// find-session 的 listSelf 读合并视图取 self.beat_ts（来自 beat 子键），对注入的 NOW 算 ageMs。
async function writeSelf(sid, alias, beatMs = NOW, ts = NOW) {
  await seedSelfWithBeat(sid, { alias, session_id: sid, ts: new Date(ts).toISOString(), state: 'active' }, beatMs)
}
// 直写任意 self 主记录（键 session:self:<sid>，不写 beat 子键；用于无 beat / 畸形记录 等用例，register 会盖故须 raw）。
async function putSelf(sid, rec) {
  const c = await getRedisClient()
  await c.set(`${redisPrefix()}session:self:${sid}`, JSON.stringify(rec))
}
// 写一条 alive 注册表记录（pid=本进程，必活）。
function registerAlive(sid, cwd = proj, extra = {}) {
  const sdir = join(claudeConfigDir(), 'sessions')
  mkdirSync(sdir, { recursive: true })
  writeFileSync(join(sdir, `mock-${sid}.json`),
    JSON.stringify({ pid: process.pid, sessionId: sid, cwd, ...extra }))
}
// 投递 n 条未读私信到某会话信箱（经 Redis 消息端口 publish 到 inbox:new）。信箱按 sid keyed（§2.1）。
async function seedInbox(sid, n) {
  for (let i = 0; i < n; i++) {
    await getMessageStore().post({ kind: 'inbox', sid, box: 'new' }, { id: `m-${sid}-${i}`, from: 'x', body: 'hi' })
  }
}
function writeTranscript(sid, { slug = '-fake-proj', title = null, customTitle = null, lastPrompt = null, users = 1, assistants = 0 } = {}) {
  const d = join(claudeConfigDir(), 'projects', slug)
  mkdirSync(d, { recursive: true })
  const lines = []
  for (let i = 0; i < users; i++) lines.push(`{"type":"user","i":${i}}`)
  for (let i = 0; i < assistants; i++) lines.push(`{"type":"assistant","i":${i}}`)
  if (customTitle) lines.push(JSON.stringify({ type: 'custom-title', sessionId: sid, customTitle }))
  if (title) lines.push(JSON.stringify({ type: 'ai-title', sessionId: sid, aiTitle: title }))
  if (lastPrompt) lines.push(JSON.stringify({ type: 'last-prompt', sessionId: sid, lastPrompt }))
  writeFileSync(join(d, `${sid}.jsonl`), lines.join('\n') + '\n')
}

// ---------- describeSessions: liveness 二态 ----------

t('ENGAGED：pid 活 + 心跳新鲜', async () => {
  await writeSelf('s-eng', 'jade-owl', NOW - 5_000)
  registerAlive('s-eng')
  const r = await describeSessions({ query: 'jade-owl', now: NOW })
  assert.equal(r.mode, 'alias')
  assert.equal(r.sessions.length, 1)
  assert.equal(r.sessions[0].liveness, 'ENGAGED')
  assert.equal(r.sessions[0].online, true)
})

// 核心反转（二态）：pid 活但心跳陈旧（超 livenessTtl）→ DEAD（旧三态判 AMBIGUOUS 视活）。活 PID 不再救活。
t('DEAD：pid 活但心跳陈旧（超 livenessTtl，旧为 AMBIGUOUS）', async () => {
  await writeSelf('s-amb', 'jade-owl', NOW - 60_000) // 超默认 45s livenessTtl
  registerAlive('s-amb')
  const r = await describeSessions({ query: 'jade-owl', now: NOW })
  assert.equal(r.sessions[0].liveness, 'DEAD')
  assert.equal(r.sessions[0].online, false)
})

t('DEAD：无存活 pid', async () => {
  await writeSelf('s-dead', 'jade-owl', NOW)
  registerRaw('s-dead', proj, DEAD_PID)
  const r = await describeSessions({ query: 'jade-owl', now: NOW })
  assert.equal(r.sessions[0].liveness, 'DEAD')
  assert.equal(r.sessions[0].online, false)
})

// 端口化后 liveness 对齐运行时 aliveStateFromRec（二态）：无本机注册表记录时纯按 beat 新鲜度——
// 新鲜=ENGAGED、超 livenessTtl 或无 beat=DEAD。
// （旧 FS 行为是「无注册表 → 恒 DEAD」；端口化后对齐运行时，使 Redis 跨机会话——有新鲜心跳但本机无 PID——不被误判离线。）
t('无注册表 + 心跳新鲜 → ENGAGED（对齐运行时跨机语义）', async () => {
  await writeSelf('s-norec', 'jade-owl', NOW)
  const r = await describeSessions({ query: 'jade-owl', now: NOW })
  assert.equal(r.sessions[0].liveness, 'ENGAGED')
  assert.equal(r.sessions[0].registry, null)
})

t('无注册表 + 心跳陈旧（超 livenessTtl）→ DEAD', async () => {
  await writeSelf('s-norec2', 'jade-owl', NOW - 60_000) // 60s：超 45s livenessTtl
  const r = await describeSessions({ query: 'jade-owl', now: NOW })
  assert.equal(r.sessions[0].liveness, 'DEAD')
  assert.equal(r.sessions[0].registry, null)
})

t('无注册表 + 远超窗口 → DEAD', async () => {
  await writeSelf('s-norec3', 'jade-owl', NOW - 3_600_000) // 1h：远超 livenessTtl
  const r = await describeSessions({ query: 'jade-owl', now: NOW })
  assert.equal(r.sessions[0].liveness, 'DEAD')
})

t('无注册表 + 无 beat → DEAD', async () => {
  await putSelf('s-norec4', { alias: 'jade-owl', session_id: 's-norec4', ts: new Date(NOW).toISOString() })
  const r = await describeSessions({ query: 'jade-owl', now: NOW })
  assert.equal(r.sessions[0].liveness, 'DEAD')
})

// 核心反转（二态）：心跳缺失（无 beat）即便 pid 活 → DEAD（旧三态判 AMBIGUOUS 视活）。
t('心跳缺失（无 beat）但 pid 活 → DEAD（旧为 AMBIGUOUS）', async () => {
  await putSelf('s-nb', { alias: 'jade-owl', session_id: 's-nb', ts: new Date(NOW).toISOString() })
  registerAlive('s-nb')
  const r = await describeSessions({ query: 'jade-owl', now: NOW })
  assert.equal(r.sessions[0].liveness, 'DEAD')
})

// ---------- 查询模式辨别 ----------

t('完整 UUID → session 模式精确匹配', async () => {
  const sid = 'e3d32aad-0d8c-4288-90f0-700751906181'
  await writeSelf(sid, 'jade-owl', NOW); registerAlive(sid)
  const r = await describeSessions({ query: sid, now: NOW })
  assert.equal(r.mode, 'session')
  assert.equal(r.sessions.length, 1)
  assert.equal(r.sessions[0].sessionId, sid)
})

t('十六进制短串 → 别名未命中时回退按 session id 前缀', async () => {
  const sid = 'abcd1234-0000-0000-0000-000000000000'
  await writeSelf(sid, 'jade-owl', NOW); registerAlive(sid)
  const r = await describeSessions({ query: 'abcd1234', now: NOW })
  assert.equal(r.mode, 'session')
  assert.equal(r.sessions[0].sessionId, sid)
})

t('别名优先于十六进制前缀（别名命中即用别名）', async () => {
  // 别名 'dead' 是合法别名(纯小写字母)，同时形如 hex 前缀；别名命中应走别名模式。
  await writeSelf('s-x', 'dead', NOW); registerAlive('s-x')
  await writeSelf('deadbeef-0000-0000-0000-000000000000', 'other-owl', NOW)
  const r = await describeSessions({ query: 'dead', now: NOW })
  assert.equal(r.mode, 'alias')
  assert.equal(r.sessions.length, 1)
  assert.equal(r.sessions[0].alias, 'dead')
})

t('未命中 → 空 sessions', async () => {
  await writeSelf('s1', 'jade-owl', NOW); registerAlive('s1')
  const r = await describeSessions({ query: 'nope-fox', now: NOW })
  assert.equal(r.sessions.length, 0)
})

// ---------- --all + 排序 + 过滤 ----------

t('all 模式返回全部会话，活跃优先排序（二态：ENGAGED 前、DEAD 后）', async () => {
  await writeSelf('s-d', 'a-dead', NOW); registerRaw('s-d', proj, DEAD_PID)
  await writeSelf('s-e', 'b-eng', NOW); registerAlive('s-e')
  await writeSelf('s-stale', 'c-stale', NOW - 60_000); registerAlive('s-stale') // 活 pid 但 beat 陈旧 → 二态 DEAD
  const r = await describeSessions({ all: true, now: NOW })
  assert.equal(r.mode, 'all')
  assert.deepEqual(r.sessions.map((s) => s.liveness), ['ENGAGED', 'DEAD', 'DEAD'])
  assert.equal(r.sessions[0].alias, 'b-eng', 'ENGAGED 排首')
})

t('filter=dead 只留 DEAD', async () => {
  await writeSelf('s-e', 'b-eng', NOW); registerAlive('s-e')
  await writeSelf('s-d', 'a-dead', NOW); registerRaw('s-d', proj, DEAD_PID)
  const r = await describeSessions({ all: true, filter: 'dead', now: NOW })
  assert.deepEqual(r.sessions.map((s) => s.alias), ['a-dead'])
})

t('filter=online 只留 ENGAGED（二态：陈旧 beat 的活 pid 已判 DEAD、不在线）', async () => {
  await writeSelf('s-e', 'b-eng', NOW); registerAlive('s-e')
  await writeSelf('s-stale', 'c-stale', NOW - 60_000); registerAlive('s-stale') // 活 pid 但 beat 陈旧 → DEAD
  await writeSelf('s-d', 'a-dead', NOW); registerRaw('s-d', proj, DEAD_PID)
  const r = await describeSessions({ all: true, filter: 'online', now: NOW })
  assert.deepEqual(r.sessions.map((s) => s.liveness), ['ENGAGED'])
})

// ---------- 协作上下文：锁 / 信箱 / 状态 / 转录 ----------

t('附带该别名持有的锁', async () => {
  // 锁富化经 lockList→reclaimable→aliveState，后者用真实墙钟判存活（不接注入 now）——故持有者 beat
  // 须在真实墙钟下新鲜，否则二态下 beat 陈旧 → DEAD → 锁被回收（不再有旧三态「活 PID 救活陈旧 beat」）。
  const realNow = Date.now()
  await writeSelf('s-l', 'jade-owl', realNow, realNow); registerAlive('s-l')
  const got = await lockAcquire('path', 'common/lib/foo.mjs', 'jade-owl')
  assert.equal(got.held, true)
  const r = await describeSessions({ query: 'jade-owl', now: realNow }) // now 注入贯穿 lockList→reclaimable（ttl 判定）
  assert.equal(r.sessions[0].locks.length, 1)
  assert.equal(r.sessions[0].locks[0].resource, 'common/lib/foo.mjs')
})

t('附带未读信箱计数', async () => {
  await writeSelf('s-i', 'jade-owl', NOW); registerAlive('s-i')
  await seedInbox('s-i', 2) // 信箱按 sid keyed（§2.1）
  const r = await describeSessions({ query: 'jade-owl', now: NOW })
  assert.equal(r.sessions[0].inboxUnread, 2)
})

t('附带状态简述与转录文件', async () => {
  await writeSelf('s-s', 'jade-owl', NOW); registerAlive('s-s')
  await setStatus('s-s', 'jade-owl', '正在做某事') // status 按 sid keyed
  writeTranscript('s-s')
  const r = await describeSessions({ query: 'jade-owl', now: NOW })
  assert.equal(r.sessions[0].status.text, '正在做某事')
  assert.ok(r.sessions[0].transcript?.path.endsWith('s-s.jsonl'))
})

// ---------- 会话标题（转录 ai-title） ----------

t('describeSessions 富化会话标题（转录最后一条 ai-title）', async () => {
  await writeSelf('s-t', 'jade-owl', NOW); registerAlive('s-t')
  writeTranscript('s-t', { title: '查询会话标题功能' })
  const r = await describeSessions({ query: 'jade-owl', now: NOW })
  assert.equal(r.sessions[0].title, '查询会话标题功能')
})

t('无转录 / 无 ai-title → title 为 null（不抛）', async () => {
  await writeSelf('s-nt', 'jade-owl', NOW); registerAlive('s-nt') // 无转录文件
  await writeSelf('s-no', 'amber-owl', NOW); registerAlive('s-no')
  writeTranscript('s-no') // 有转录但无 ai-title 行
  const r = await describeSessions({ all: true, now: NOW })
  assert.equal(r.sessions.find((s) => s.alias === 'jade-owl').title, null)
  assert.equal(r.sessions.find((s) => s.alias === 'amber-owl').title, null)
})

t('renderText 头行显示标题（别名 · 标题）', async () => {
  await writeSelf('s-rt', 'jade-owl', NOW); registerAlive('s-rt')
  writeTranscript('s-rt', { title: '标题在文本输出里' })
  const r = await describeSessions({ query: 'jade-owl', now: NOW })
  const txt = renderText(r, { now: NOW })
  assert.match(txt, /jade-owl · 标题在文本输出里/)
})

t('renderAll 行内附带标题', async () => {
  await writeSelf('s-ra', 'jade-owl', NOW); registerAlive('s-ra')
  writeTranscript('s-ra', { title: '列表里的标题' })
  const r = await describeSessions({ all: true, now: NOW })
  assert.match(renderAll(r, { now: NOW }), /列表里的标题/)
})

t('runCli：--json 含 title 字段', async () => {
  await writeSelf('s-j', 'jade-owl', NOW); registerAlive('s-j')
  writeTranscript('s-j', { title: 'JSON 里的标题' })
  const { out } = await runCli(['jade-owl', '--json'], { now: NOW })
  assert.equal(JSON.parse(out).sessions[0].title, 'JSON 里的标题')
})

t('runCli：--field title 仅打印标题', async () => {
  await writeSelf('s-ft', 'jade-owl', NOW); registerAlive('s-ft')
  writeTranscript('s-ft', { title: '字段标题' })
  const { code, out } = await runCli(['jade-owl', '--field', 'title'], { now: NOW })
  assert.equal(code, 0)
  assert.equal(out.trim(), '字段标题')
})

// ---------- 新信息：custom-title 优先 / last-prompt / 轮次 / 时长 / 颜色 ----------

t('custom-title 优先 ai-title；titleSource 标记来源', async () => {
  await writeSelf('s-ct', 'jade-owl', NOW); registerAlive('s-ct')
  writeTranscript('s-ct', { customTitle: '用户标题', title: 'AI标题' })
  const r = await describeSessions({ query: 'jade-owl', now: NOW })
  assert.equal(r.sessions[0].title, '用户标题')
  assert.equal(r.sessions[0].titleSource, 'custom')
})

t('describeSessions 富化最近输入（last-prompt）；renderText 显示「最近」', async () => {
  await writeSelf('s-lp', 'jade-owl', NOW); registerAlive('s-lp')
  writeTranscript('s-lp', { lastPrompt: '我的最近一条输入' })
  const r = await describeSessions({ query: 'jade-owl', now: NOW })
  assert.equal(r.sessions[0].lastPrompt, '我的最近一条输入')
  assert.match(renderText(r, { now: NOW }), /最近\s+我的最近一条输入/)
})

t('轮次计数：单会话视图统计，--all 跳过（null）', async () => {
  await writeSelf('s-tn', 'jade-owl', NOW); registerAlive('s-tn')
  writeTranscript('s-tn', { users: 3, assistants: 5 })
  const single = await describeSessions({ query: 'jade-owl', now: NOW })
  assert.deepEqual(single.sessions[0].turns, { user: 3, assistant: 5 })
  const all = await describeSessions({ all: true, now: NOW })
  assert.equal(all.sessions.find((s) => s.alias === 'jade-owl').turns, null)
})

t('renderText：已运行时长（now − startedAt 派生）', async () => {
  await writeSelf('s-ru', 'jade-owl', NOW)
  registerAlive('s-ru', proj, { startedAt: NOW - 13 * 60_000 }) // 13 分钟前启动
  const r = await describeSessions({ query: 'jade-owl', now: NOW })
  assert.match(renderText(r, { now: NOW }), /已运行 13m/)
})

t('runCli：--field lastprompt 仅打印最近输入', async () => {
  await writeSelf('s-fl', 'jade-owl', NOW); registerAlive('s-fl')
  writeTranscript('s-fl', { lastPrompt: '管道取最近输入' })
  const { out } = await runCli(['jade-owl', '--field', 'lastprompt'], { now: NOW })
  assert.equal(out.trim(), '管道取最近输入')
})

t('颜色：color=true 含 ANSI 转义；默认无色（管道纯净）', async () => {
  await writeSelf('s-cl', 'jade-owl', NOW); registerAlive('s-cl')
  writeTranscript('s-cl', { title: '带色标题' })
  const colored = await runCli(['jade-owl'], { now: NOW, color: true })
  assert.match(colored.out, /\x1b\[/, 'color=true 应含 ANSI')
  const plain = await runCli(['jade-owl'], { now: NOW })
  assert.doesNotMatch(plain.out, /\x1b\[/, '默认无色')
})

t('颜色：--json 即便 color=true 也不染色（机器输出纯净）', async () => {
  await writeSelf('s-cj', 'jade-owl', NOW); registerAlive('s-cj')
  writeTranscript('s-cj', { title: 'JSON标题' })
  const { out } = await runCli(['jade-owl', '--json'], { now: NOW, color: true })
  assert.doesNotMatch(out, /\x1b\[/)
  assert.equal(JSON.parse(out).sessions[0].title, 'JSON标题')
})

// ---------- 健壮性：磁盘上的畸形记录不得使整次列举崩溃（对抗审查回归） ----------

t('畸形 alias 的 .self 不崩 --all，只降级该会话状态为 null', async () => {
  await writeSelf('s-ok', 'jade-owl', NOW); registerAlive('s-ok')
  // alias 含下划线/大写：assertAlias 会抛；不得波及整次列举。
  await putSelf('s-bad', {
    alias: 'Bad_Alias', session_id: 's-bad', ts: new Date(NOW).toISOString(),
    beat_ts: new Date(NOW).toISOString(), state: 'active',
  })
  registerAlive('s-bad')
  let r
  await assert.doesNotReject(async () => { r = await describeSessions({ all: true, now: NOW }) })
  assert.equal(r.sessions.length, 2)
  const bad = r.sessions.find((s) => s.alias === 'Bad_Alias')
  assert.equal(bad.status, null, '畸形 alias → 状态降级为 null，而非抛错')
})

t('global 模式畸形 sessionId 被丢弃，不拼越界路径、不崩（assertSid 守卫）', async () => {
  await writeSelf('11111111-1111-1111-1111-111111111111', 'good-owl', NOW)
  registerAlive('11111111-1111-1111-1111-111111111111')
  // 注册表记录带越界 sessionId：assertSid 应拒，整条丢弃（不读 .self、不 stat 转录、不抛）。
  const sdir = join(claudeConfigDir(), 'sessions')
  mkdirSync(sdir, { recursive: true })
  writeFileSync(join(sdir, 'evil.json'),
    JSON.stringify({ pid: process.pid, sessionId: '../../../../etc/evil', cwd: proj }))
  let r
  await assert.doesNotReject(async () => { r = await describeSessions({ global: true, now: NOW }) })
  assert.ok(r.sessions.some((s) => s.alias === 'good-owl'), '合法会话仍列出')
  assert.equal(r.sessions.some((s) => String(s.sessionId).includes('..')), false, '畸形 sessionId 被丢弃')
})

t('非 global：畸形 session_id 的 self 记录被丢弃，findTranscript 不 stat 越界路径', async () => {
  await putSelf('s-good', { // key 合法但内部 session_id 越界 → 按 session_id 丢弃
    alias: 'evil-owl', session_id: '../../../../tmp/leak', ts: new Date(NOW).toISOString(),
    beat_ts: new Date(NOW).toISOString(), state: 'active',
  })
  await writeSelf('s-ok', 'jade-owl', NOW); registerAlive('s-ok')
  let r
  await assert.doesNotReject(async () => { r = await describeSessions({ all: true, now: NOW }) })
  assert.equal(r.sessions.some((s) => s.alias === 'evil-owl'), false, '畸形 session_id 记录被丢弃')
  assert.equal(r.sessions.some((s) => String(s.sessionId).includes('..')), false)
})

t('renderText：前缀命中多个不同别名时各会话状态都显示（不丢 sessions[0] 之外）', async () => {
  await writeSelf('abcd0000-0000-0000-0000-000000000001', 'owl-one', NOW)
  registerAlive('abcd0000-0000-0000-0000-000000000001'); await setStatus('abcd0000-0000-0000-0000-000000000001', 'owl-one', 'STATUS-ONE')
  await writeSelf('abcd0000-0000-0000-0000-000000000002', 'owl-two', NOW)
  registerAlive('abcd0000-0000-0000-0000-000000000002'); await setStatus('abcd0000-0000-0000-0000-000000000002', 'owl-two', 'STATUS-TWO')
  const r = await describeSessions({ query: 'abcd0000', now: NOW })
  assert.equal(r.mode, 'session')
  assert.equal(r.sessions.length, 2)
  const txt = renderText(r, { now: NOW })
  assert.match(txt, /STATUS-ONE/)
  assert.match(txt, /STATUS-TWO/, '第二个会话的状态不应被丢弃')
})


t('parseArgs：基本别名', () => {
  const p = parseArgs(['jade-owl'])
  assert.equal(p.error, undefined)
  assert.equal(p.opts.query, 'jade-owl')
})

t('parseArgs：--all 与别名互斥', () => {
  const p = parseArgs(['jade-owl', '--all'])
  assert.ok(p.error)
})

t('parseArgs：缺参数', () => {
  const p = parseArgs([])
  assert.ok(p.error)
})

t('parseArgs：-p 取值 + --field + --transcript', () => {
  assert.equal(parseArgs(['x', '-p', '/tmp/a']).opts.projectDir, '/tmp/a')
  assert.equal(parseArgs(['x', '--field', 'cwd']).opts.field, 'cwd')
  assert.equal(parseArgs(['x', '--transcript']).opts.transcript, true)
})

t('parseArgs：-p 各形式 + 拒绝把后随选项当目录', () => {
  assert.equal(parseArgs(['x', '-p=/tmp/a']).opts.projectDir, '/tmp/a')
  assert.equal(parseArgs(['x', '-p/tmp/a']).opts.projectDir, '/tmp/a')
  assert.equal(parseArgs(['x', '--path=/tmp/a']).opts.projectDir, '/tmp/a')
  assert.ok(parseArgs(['x', '-p', '--json']).error, '后随 --json 不应被当作目录')
  assert.ok(parseArgs(['x', '-p']).error, '缺目录值报错')
})

t('parseArgs：过滤标志归一', () => {
  assert.equal(parseArgs(['-a', '--dead']).opts.filter, 'dead')
  assert.equal(parseArgs(['-a', '--online']).opts.filter, 'online')
})

t('parseArgs：未知选项报错；-h 求助', () => {
  assert.ok(parseArgs(['--bogus']).error)
  assert.ok(parseArgs(['-h']).help)
})

// ---------- render 冒烟 ----------

t('renderText 含状态字形与别名', async () => {
  await writeSelf('s-r', 'jade-owl', NOW); registerAlive('s-r')
  const r = await describeSessions({ query: 'jade-owl', now: NOW })
  const txt = renderText(r, { now: NOW })
  assert.match(txt, /jade-owl/)
  assert.match(txt, /●/) // ENGAGED 字形
})

t('renderAll 按存活分组并计数', async () => {
  await writeSelf('s-e', 'b-eng', NOW); registerAlive('s-e')
  await writeSelf('s-d', 'a-dead', NOW); registerRaw('s-d', proj, DEAD_PID)
  const r = await describeSessions({ all: true, now: NOW })
  const txt = renderAll(r, { now: NOW })
  assert.match(txt, /b-eng/)
  assert.match(txt, /a-dead/)
})

// ---------- runCli 端到端 ----------

t('runCli：JSON 输出含 liveness 与 found', async () => {
  await writeSelf('s-c', 'jade-owl', NOW); registerAlive('s-c')
  const { code, out } = await runCli(['jade-owl', '--json'], { now: NOW })
  assert.equal(code, 0)
  const parsed = JSON.parse(out)
  assert.equal(parsed.found, 1)
  assert.equal(parsed.sessions[0].liveness, 'ENGAGED')
})

t('runCli：未命中 → 退出码 1', async () => {
  const { code } = await runCli(['nope-fox'], { now: NOW })
  assert.equal(code, 1)
})

t('runCli：参数错误 → 退出码 2', async () => {
  const { code } = await runCli(['a', '--all'], { now: NOW })
  assert.equal(code, 2)
})

t('runCli：--field 仅打印字段值', async () => {
  await writeSelf('s-f', 'jade-owl', NOW); registerAlive('s-f', '/some/where')
  const { code, out } = await runCli(['jade-owl', '--field', 'cwd'], { now: NOW })
  assert.equal(code, 0)
  assert.equal(out.trim(), '/some/where')
})
