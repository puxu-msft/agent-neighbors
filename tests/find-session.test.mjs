import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureDirs, ensureInbox, selfFile, inboxNew } from '../common/lib/paths.mjs'
import { atomicWriteJson } from '../common/lib/store.mjs'
import { setStatus } from '../common/lib/status.mjs'
import { lockAcquire } from '../common/lib/locks.mjs'
import { claudeConfigDir } from '../common/lib/sessions.mjs'
import { registerRaw } from './helpers.mjs'
import {
  describeSessions, parseArgs, renderText, renderAll, runCli,
} from '../scripts/find-session.mjs'

// 固定基准时刻（注入，确保 liveness 判定确定性）。
const NOW = Date.parse('2026-06-16T12:00:00.000Z')
const DEAD_PID = 2147483646 // 不太可能存活的 pid（与 sessions.test 同惯例）

let proj
beforeEach(() => {
  proj = realpathSync(mkdtempSync(join(tmpdir(), 'fs-proj-')))
  process.env.NEIGHBORS_PROJECT_DIR = proj
  process.env.CLAUDE_CONFIG_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'fs-cfg-')))
  delete process.env.NEIGHBORS_DIR
  delete process.env.CLAUDE_PLUGIN_OPTION_HEARTBEAT_TTL // 用默认 30s
  ensureDirs()
})

// 写一条 .self（可控 beat_ts）。
function writeSelf(sid, alias, beatMs = NOW, ts = NOW) {
  atomicWriteJson(selfFile(sid), {
    alias, session_id: sid, ts: new Date(ts).toISOString(),
    beat_ts: new Date(beatMs).toISOString(), state: 'active',
  })
}
// 写一条 alive 注册表记录（pid=本进程，必活）。
function registerAlive(sid, cwd = proj, extra = {}) {
  const sdir = join(claudeConfigDir(), 'sessions')
  mkdirSync(sdir, { recursive: true })
  writeFileSync(join(sdir, `mock-${sid}.json`),
    JSON.stringify({ pid: process.pid, sessionId: sid, cwd, ...extra }))
}
function writeTranscript(sid, slug = '-fake-proj') {
  const d = join(claudeConfigDir(), 'projects', slug)
  mkdirSync(d, { recursive: true })
  writeFileSync(join(d, `${sid}.jsonl`), '{"x":1}\n')
}

// ---------- describeSessions: liveness 三态 ----------

test('ENGAGED：pid 活 + 心跳新鲜', async () => {
  writeSelf('s-eng', 'jade-owl', NOW - 5_000)
  registerAlive('s-eng')
  const r = await describeSessions({ query: 'jade-owl', now: NOW })
  assert.equal(r.mode, 'alias')
  assert.equal(r.sessions.length, 1)
  assert.equal(r.sessions[0].liveness, 'ENGAGED')
  assert.equal(r.sessions[0].online, true)
})

test('AMBIGUOUS：pid 活但心跳陈旧（空闲/卡死）', async () => {
  writeSelf('s-amb', 'jade-owl', NOW - 60_000) // 超默认 30s TTL
  registerAlive('s-amb')
  const r = await describeSessions({ query: 'jade-owl', now: NOW })
  assert.equal(r.sessions[0].liveness, 'AMBIGUOUS')
  assert.equal(r.sessions[0].online, true)
})

test('DEAD：无存活 pid', async () => {
  writeSelf('s-dead', 'jade-owl', NOW)
  registerRaw('s-dead', proj, DEAD_PID)
  const r = await describeSessions({ query: 'jade-owl', now: NOW })
  assert.equal(r.sessions[0].liveness, 'DEAD')
  assert.equal(r.sessions[0].online, false)
})

// 端口化后 liveness 对齐运行时 aliveStateFromRec（跨机语义）：无本机注册表记录时按 beat 新鲜度纯判——
// 新鲜=ENGAGED、heartbeatTtl~sessionDeadTtl 宽窗内=AMBIGUOUS、超宽窗/无 beat=DEAD。
// （旧 FS 行为是「无注册表 → 恒 DEAD」；端口化后对齐运行时，使 Redis 跨机会话——有新鲜心跳但本机无 PID——不被误判离线。）
test('无注册表 + 心跳新鲜 → ENGAGED（对齐运行时跨机语义）', async () => {
  writeSelf('s-norec', 'jade-owl', NOW)
  const r = await describeSessions({ query: 'jade-owl', now: NOW })
  assert.equal(r.sessions[0].liveness, 'ENGAGED')
  assert.equal(r.sessions[0].registry, null)
})

test('无注册表 + 心跳陈旧但宽窗内 → AMBIGUOUS', async () => {
  writeSelf('s-norec2', 'jade-owl', NOW - 60_000) // 60s：超 30s heartbeatTtl、未超 1800s sessionDeadTtl
  const r = await describeSessions({ query: 'jade-owl', now: NOW })
  assert.equal(r.sessions[0].liveness, 'AMBIGUOUS')
  assert.equal(r.sessions[0].registry, null)
})

test('无注册表 + 超宽窗 → DEAD', async () => {
  writeSelf('s-norec3', 'jade-owl', NOW - 3_600_000) // 1h：超 1800s sessionDeadTtl
  const r = await describeSessions({ query: 'jade-owl', now: NOW })
  assert.equal(r.sessions[0].liveness, 'DEAD')
})

test('无注册表 + 无 beat → DEAD', async () => {
  atomicWriteJson(selfFile('s-norec4'), { alias: 'jade-owl', session_id: 's-norec4', ts: new Date(NOW).toISOString() })
  const r = await describeSessions({ query: 'jade-owl', now: NOW })
  assert.equal(r.sessions[0].liveness, 'DEAD')
})

test('心跳缺失但 pid 活 → AMBIGUOUS（非 ENGAGED）', async () => {
  atomicWriteJson(selfFile('s-nb'), { alias: 'jade-owl', session_id: 's-nb', ts: new Date(NOW).toISOString() })
  registerAlive('s-nb')
  const r = await describeSessions({ query: 'jade-owl', now: NOW })
  assert.equal(r.sessions[0].liveness, 'AMBIGUOUS')
})

// ---------- 查询模式辨别 ----------

test('完整 UUID → session 模式精确匹配', async () => {
  const sid = 'e3d32aad-0d8c-4288-90f0-700751906181'
  writeSelf(sid, 'jade-owl', NOW); registerAlive(sid)
  const r = await describeSessions({ query: sid, now: NOW })
  assert.equal(r.mode, 'session')
  assert.equal(r.sessions.length, 1)
  assert.equal(r.sessions[0].sessionId, sid)
})

test('十六进制短串 → 别名未命中时回退按 session id 前缀', async () => {
  const sid = 'abcd1234-0000-0000-0000-000000000000'
  writeSelf(sid, 'jade-owl', NOW); registerAlive(sid)
  const r = await describeSessions({ query: 'abcd1234', now: NOW })
  assert.equal(r.mode, 'session')
  assert.equal(r.sessions[0].sessionId, sid)
})

test('别名优先于十六进制前缀（别名命中即用别名）', async () => {
  // 别名 'dead' 是合法别名(纯小写字母)，同时形如 hex 前缀；别名命中应走别名模式。
  writeSelf('s-x', 'dead', NOW); registerAlive('s-x')
  writeSelf('deadbeef-0000-0000-0000-000000000000', 'other-owl', NOW)
  const r = await describeSessions({ query: 'dead', now: NOW })
  assert.equal(r.mode, 'alias')
  assert.equal(r.sessions.length, 1)
  assert.equal(r.sessions[0].alias, 'dead')
})

test('未命中 → 空 sessions', async () => {
  writeSelf('s1', 'jade-owl', NOW); registerAlive('s1')
  const r = await describeSessions({ query: 'nope-fox', now: NOW })
  assert.equal(r.sessions.length, 0)
})

// ---------- --all + 排序 + 过滤 ----------

test('all 模式返回全部会话，活跃优先排序', async () => {
  writeSelf('s-d', 'a-dead', NOW); registerRaw('s-d', proj, DEAD_PID)
  writeSelf('s-e', 'b-eng', NOW); registerAlive('s-e')
  writeSelf('s-a', 'c-amb', NOW - 60_000); registerAlive('s-a')
  const r = await describeSessions({ all: true, now: NOW })
  assert.equal(r.mode, 'all')
  assert.deepEqual(r.sessions.map((s) => s.liveness), ['ENGAGED', 'AMBIGUOUS', 'DEAD'])
})

test('filter=dead 只留 DEAD', async () => {
  writeSelf('s-e', 'b-eng', NOW); registerAlive('s-e')
  writeSelf('s-d', 'a-dead', NOW); registerRaw('s-d', proj, DEAD_PID)
  const r = await describeSessions({ all: true, filter: 'dead', now: NOW })
  assert.deepEqual(r.sessions.map((s) => s.alias), ['a-dead'])
})

test('filter=online 留 ENGAGED+AMBIGUOUS（pid 活）', async () => {
  writeSelf('s-e', 'b-eng', NOW); registerAlive('s-e')
  writeSelf('s-a', 'c-amb', NOW - 60_000); registerAlive('s-a')
  writeSelf('s-d', 'a-dead', NOW); registerRaw('s-d', proj, DEAD_PID)
  const r = await describeSessions({ all: true, filter: 'online', now: NOW })
  assert.deepEqual(r.sessions.map((s) => s.liveness).sort(), ['AMBIGUOUS', 'ENGAGED'])
})

// ---------- 协作上下文：锁 / 信箱 / 状态 / 转录 ----------

test('附带该别名持有的锁', async () => {
  writeSelf('s-l', 'jade-owl', NOW); registerAlive('s-l')
  const got = await lockAcquire('path', 'common/lib/foo.mjs', 'jade-owl')
  assert.equal(got.held, true)
  const r = await describeSessions({ query: 'jade-owl', now: NOW }) // now 注入贯穿 lockList→reclaimable → 确定性、无时间炸弹
  assert.equal(r.sessions[0].locks.length, 1)
  assert.equal(r.sessions[0].locks[0].resource, 'common/lib/foo.mjs')
})

test('附带未读信箱计数', async () => {
  writeSelf('s-i', 'jade-owl', NOW); registerAlive('s-i')
  ensureInbox('jade-owl')
  writeFileSync(join(inboxNew('jade-owl'), '01.json'), '{}')
  writeFileSync(join(inboxNew('jade-owl'), '02.json'), '{}')
  const r = await describeSessions({ query: 'jade-owl', now: NOW })
  assert.equal(r.sessions[0].inboxUnread, 2)
})

test('附带状态简述与转录文件', async () => {
  writeSelf('s-s', 'jade-owl', NOW); registerAlive('s-s')
  await setStatus('jade-owl', '正在做某事')
  writeTranscript('s-s')
  const r = await describeSessions({ query: 'jade-owl', now: NOW })
  assert.equal(r.sessions[0].status.text, '正在做某事')
  assert.ok(r.sessions[0].transcript?.path.endsWith('s-s.jsonl'))
})

// ---------- 健壮性：磁盘上的畸形记录不得使整次列举崩溃（对抗审查回归） ----------

test('畸形 alias 的 .self 不崩 --all，只降级该会话状态为 null', async () => {
  writeSelf('s-ok', 'jade-owl', NOW); registerAlive('s-ok')
  // alias 含下划线/大写：assertAlias 会抛；不得波及整次列举。
  atomicWriteJson(selfFile('s-bad'), {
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

test('global 模式畸形 sessionId 被丢弃，不拼越界路径、不崩（assertSid 守卫）', async () => {
  writeSelf('11111111-1111-1111-1111-111111111111', 'good-owl', NOW)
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

test('非 global：畸形 session_id 的 .self 被丢弃，findTranscript 不 stat 越界路径', async () => {
  atomicWriteJson(selfFile('s-good'), { // 文件名合法但内部 session_id 越界 → 按 session_id 丢弃
    alias: 'evil-owl', session_id: '../../../../tmp/leak', ts: new Date(NOW).toISOString(),
    beat_ts: new Date(NOW).toISOString(), state: 'active',
  })
  writeSelf('s-ok', 'jade-owl', NOW); registerAlive('s-ok')
  let r
  await assert.doesNotReject(async () => { r = await describeSessions({ all: true, now: NOW }) })
  assert.equal(r.sessions.some((s) => s.alias === 'evil-owl'), false, '畸形 session_id 记录被丢弃')
  assert.equal(r.sessions.some((s) => String(s.sessionId).includes('..')), false)
})

test('renderText：前缀命中多个不同别名时各会话状态都显示（不丢 sessions[0] 之外）', async () => {
  writeSelf('abcd0000-0000-0000-0000-000000000001', 'owl-one', NOW)
  registerAlive('abcd0000-0000-0000-0000-000000000001'); setStatus('owl-one', 'STATUS-ONE')
  writeSelf('abcd0000-0000-0000-0000-000000000002', 'owl-two', NOW)
  registerAlive('abcd0000-0000-0000-0000-000000000002'); setStatus('owl-two', 'STATUS-TWO')
  const r = await describeSessions({ query: 'abcd0000', now: NOW })
  assert.equal(r.mode, 'session')
  assert.equal(r.sessions.length, 2)
  const txt = renderText(r, { now: NOW })
  assert.match(txt, /STATUS-ONE/)
  assert.match(txt, /STATUS-TWO/, '第二个会话的状态不应被丢弃')
})


test('parseArgs：基本别名', () => {
  const p = parseArgs(['jade-owl'])
  assert.equal(p.error, undefined)
  assert.equal(p.opts.query, 'jade-owl')
})

test('parseArgs：--all 与别名互斥', () => {
  const p = parseArgs(['jade-owl', '--all'])
  assert.ok(p.error)
})

test('parseArgs：缺参数', () => {
  const p = parseArgs([])
  assert.ok(p.error)
})

test('parseArgs：-p 取值 + --field + --transcript', () => {
  assert.equal(parseArgs(['x', '-p', '/tmp/a']).opts.projectDir, '/tmp/a')
  assert.equal(parseArgs(['x', '--field', 'cwd']).opts.field, 'cwd')
  assert.equal(parseArgs(['x', '--transcript']).opts.transcript, true)
})

test('parseArgs：-p 各形式 + 拒绝把后随选项当目录', () => {
  assert.equal(parseArgs(['x', '-p=/tmp/a']).opts.projectDir, '/tmp/a')
  assert.equal(parseArgs(['x', '-p/tmp/a']).opts.projectDir, '/tmp/a')
  assert.equal(parseArgs(['x', '--path=/tmp/a']).opts.projectDir, '/tmp/a')
  assert.ok(parseArgs(['x', '-p', '--json']).error, '后随 --json 不应被当作目录')
  assert.ok(parseArgs(['x', '-p']).error, '缺目录值报错')
})

test('parseArgs：过滤标志归一', () => {
  assert.equal(parseArgs(['-a', '--dead']).opts.filter, 'dead')
  assert.equal(parseArgs(['-a', '--online']).opts.filter, 'online')
})

test('parseArgs：未知选项报错；-h 求助', () => {
  assert.ok(parseArgs(['--bogus']).error)
  assert.ok(parseArgs(['-h']).help)
})

// ---------- render 冒烟 ----------

test('renderText 含状态字形与别名', async () => {
  writeSelf('s-r', 'jade-owl', NOW); registerAlive('s-r')
  const r = await describeSessions({ query: 'jade-owl', now: NOW })
  const txt = renderText(r, { now: NOW })
  assert.match(txt, /jade-owl/)
  assert.match(txt, /●/) // ENGAGED 字形
})

test('renderAll 按存活分组并计数', async () => {
  writeSelf('s-e', 'b-eng', NOW); registerAlive('s-e')
  writeSelf('s-d', 'a-dead', NOW); registerRaw('s-d', proj, DEAD_PID)
  const r = await describeSessions({ all: true, now: NOW })
  const txt = renderAll(r, { now: NOW })
  assert.match(txt, /b-eng/)
  assert.match(txt, /a-dead/)
})

// ---------- runCli 端到端 ----------

test('runCli：JSON 输出含 liveness 与 found', async () => {
  writeSelf('s-c', 'jade-owl', NOW); registerAlive('s-c')
  const { code, out } = await runCli(['jade-owl', '--json'], { now: NOW })
  assert.equal(code, 0)
  const parsed = JSON.parse(out)
  assert.equal(parsed.found, 1)
  assert.equal(parsed.sessions[0].liveness, 'ENGAGED')
})

test('runCli：未命中 → 退出码 1', async () => {
  const { code } = await runCli(['nope-fox'], { now: NOW })
  assert.equal(code, 1)
})

test('runCli：参数错误 → 退出码 2', async () => {
  const { code } = await runCli(['a', '--all'], { now: NOW })
  assert.equal(code, 2)
})

test('runCli：--field 仅打印字段值', async () => {
  writeSelf('s-f', 'jade-owl', NOW); registerAlive('s-f', '/some/where')
  const { code, out } = await runCli(['jade-owl', '--field', 'cwd'], { now: NOW })
  assert.equal(code, 0)
  assert.equal(out.trim(), '/some/where')
})
