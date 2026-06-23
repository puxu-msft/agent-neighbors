#!/usr/bin/env node
// find-session.mjs — 按同伴别名或 session id 查询项目内会话详情（可复用模块 + CLI）。
//
// 设计：数据层 describeSessions() 纯读 fs、注入 now 可测；渲染层与 parseArgs/runCli 亦导出，
// 便于单测。CLI 入口在文件末尾以 isMain 守卫，import 本模块无副作用。
//
// 复用稳定的 lib 导出（paths/sessions/store/status/locks/timefmt/transcript）。注册表全字段读取是
// 本模块自有（scanRegistry 只给存活子集），与之刻意分离：这里要全字段 + 含死会话。
import { readdirSync, readFileSync, statSync, existsSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { intercomDir, intercomDirFor, assertSid } from '../lib/paths.mjs'
import { claudeConfigDir, registryLooksStale, localPidLiveness, aliveStateFromRec } from '../lib/sessions.mjs'
import { getSessionStore, getMessageStore } from '../lib/storage/index.mjs'
import { repoKeyFor } from '../lib/storage/redis/conn.mjs'
import { getStatus } from '../lib/status.mjs'
import { lockList } from '../lib/locks.mjs'
import { clockOf, nowStamp } from '../lib/timefmt.mjs'
import { findTranscript, readSessionTitle, readLastPrompt, countTurns } from '../lib/transcript.mjs'

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/
const HEX_RE = /^[0-9a-fA-F]{4,}$/
const QUERY_RE = /^[A-Za-z0-9_-]+$/ // 别名(^[a-z0-9-]+$)∪ session id(^[A-Za-z0-9_-]+$) 的并集

const GLYPH = { ENGAGED: '●', AMBIGUOUS: '◐', DEAD: '○' }
const RANK = { ENGAGED: 0, AMBIGUOUS: 1, DEAD: 2 }
const FILTERS = {
  engaged: (l) => l === 'ENGAGED',
  idle: (l) => l === 'AMBIGUOUS',
  dead: (l) => l === 'DEAD',
  online: (l) => l !== 'DEAD',
}

// ---------- 底层读取 ----------

// session id → 注册表全字段记录（含死会话；仅要求 shape 合规：sessionId + 整数 pid）。
function readRegistry(configDir) {
  const dir = join(configDir, 'sessions')
  const map = new Map()
  let names
  try { names = readdirSync(dir) } catch { return map }
  for (const n of names) {
    if (!n.endsWith('.json')) continue
    let r
    try { r = JSON.parse(readFileSync(join(dir, n), 'utf8')) } catch { continue }
    if (r && r.sessionId && Number.isInteger(r.pid)) map.set(r.sessionId, r)
  }
  return map
}
// 经 SessionStore 枚举本 namespace 全部 self 记录（SCAN session:<sid> 前缀）。
// 仅保留 session_id + alias 齐备者；session_id 取自存储、可能畸形 → 统一 assertSid 守门（畸形即丢弃，
// 使所有下游（findTranscript 拼 <sid>.jsonl、reg.get(sid) 等）都拿不到越界 sid。正常记录必过，故只挡恶意/损坏）。
async function listSelves() {
  const out = []
  for (const { obj: rec } of await getSessionStore().listSelf()) {
    if (!rec?.session_id || !rec?.alias) continue
    try { assertSid(rec.session_id) } catch { continue }
    out.push(rec)
  }
  return out
}
// global + Redis 专用：按会话 cwd 定位其工作区 namespace（repoKeyFor），临时切到该 namespace 经端口读 self，读后复原。
// 隔离安全:只对本机注册表已知的 cwd 派生前缀（绝不盲扫无关工作区）。用显式-namespace 分支（不缓存、即时生效、
// adapters 每方法现读 redisPrefix → 无需 __resetStores/__resetRepoKey）。env 进程级串行变更,一次性 CLI 可接受。
async function readSelfInNamespace(cwd, sid) {
  const saved = process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE
  try {
    process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE = repoKeyFor(cwd || '')
    return await getSessionStore().readSelf(sid)
  } catch { return null } finally {
    if (saved === undefined) delete process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE
    else process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE = saved
  }
}
// beat_ts 解析：兼容 Redis 服务端 epoch-ms 数值 与 FS ISO 串；缺失/无效 → null。
function parseBeat(bt) {
  if (typeof bt === 'number') return Number.isFinite(bt) ? bt : null
  const ms = Date.parse(bt ?? '')
  return Number.isNaN(ms) ? null : ms
}
// 注入 now − beat → ageMs（喂运行时 aliveStateFromRec：与运行时同一存活分类，且 now 可注入保测试确定性）；无 beat → null。
const ageOf = (beatTs, now) => { const b = parseBeat(beatTs); return b === null ? null : now - b }
// 信箱未读计数：经 MessageStore（信箱按 sid keyed，§2.1）。读错 → 0。
async function countInbox(sid) {
  try { return (await getMessageStore().list({ kind: 'inbox', sid, box: 'new' })).length } catch { return 0 }
}
const beatMs = (d) => parseBeat(d.self?.beat_ts ?? d.self?.ts) ?? 0

// ---------- 数据层 ----------

// opts: { query, all, global, filter, now }。返回 { intercomDir, mode, query, sessions, registryStale }。
export async function describeSessions({ query = null, all = false, global = false, filter = null, now = Date.now() } = {}) {
  const configDir = claudeConfigDir()
  const reg = readRegistry(configDir)
  // 本机 PID 快路径集（一次扫描），与运行时同源；喂 aliveStateFromRec 做存活分类（叠加注入 now 算的 beat 年龄）。
  const { aliveSids, deadLocalSids } = localPidLiveness()

  if (global) {
    // 跨项目：以注册表为枚举源（只含有记录的会话；纯离线的跨项目会话无索引可枚举，故不含）。
    // self 富化：按各会话 cwd 的工作区 namespace 经 Redis 端口读（隔离安全，只对注册表已知 cwd 派生前缀）。
    const sessions = []
    for (const rec of reg.values()) {
      const sid = rec.sessionId
      // sid 来自磁盘注册表；统一在枚举入口 assertSid 守门——畸形即整条跳过，防 .self 读取与
      // findTranscript 拼出越界路径（与非 global 的 listSelves 对称）。
      try { assertSid(sid) } catch { continue }
      let nd = null
      try { nd = intercomDirFor(rec.cwd || '') } catch { nd = null }
      const self = await readSelfInNamespace(rec.cwd, sid)
      const liveness = aliveStateFromRec({ sid, ageMs: ageOf(self?.beat_ts, now) }, aliveSids, deadLocalSids)
      const transcript = findTranscript(configDir, sid)
      const t = readSessionTitle(transcript?.path)
      sessions.push({
        alias: self?.alias ?? null, sessionId: sid, self, registry: rec, liveness,
        online: liveness !== 'DEAD', transcript, title: t?.title ?? null, titleSource: t?.source ?? null,
        lastPrompt: readLastPrompt(transcript?.path), turns: null, // global 多会话：不做全文扫描的轮次计数
        status: null, locks: [], inboxUnread: null, project: nd,
      })
    }
    // global 完全由 PID 注册表驱动，注册表健康度在此最关键 → 与非 global 路径一致地上报 staleness。
    return finalize({ intercomDir: null, mode: 'global', query: null, registryStale: registryLooksStale() }, sessions, filter)
  }

  const nd = intercomDir()
  const selves = await listSelves()
  let mode = 'alias'
  let matched
  if (all) {
    mode = 'all'; matched = selves
  } else if (UUID_RE.test(query)) {
    mode = 'session'; matched = selves.filter((s) => s.session_id === query)
  } else {
    matched = selves.filter((s) => s.alias === query)
    if (!matched.length && HEX_RE.test(query)) {
      const pre = selves.filter((s) => s.session_id.startsWith(query))
      if (pre.length) { mode = 'session'; matched = pre }
    }
  }

  // 锁按持有者分组（一次 lockList，避免每会话重复扫）。now 注入 → reclaimable 用确定性时间（与 liveness 显示同时钟）。
  const lockByHolder = new Map()
  for (const lk of await lockList(now)) {
    const arr = lockByHolder.get(lk.holder) || []
    arr.push({ resource: lk.resource, state: lk.state, note: lk.note })
    lockByHolder.set(lk.holder, arr)
  }
  const statusCache = new Map()
  const inboxCache = new Map()
  // status/inbox 按 sid keyed（§2.1）：以 session_id 预解析进 cache（逐个自守——单个读错不崩整次列举），
  // 之后 statusFor/inboxFor 同步按 sid 读 cache。
  await Promise.all([...new Set(matched.map((s) => s.session_id))].map(async (sid) => {
    try { statusCache.set(sid, await getStatus(sid)) } catch { statusCache.set(sid, null) }
    inboxCache.set(sid, await countInbox(sid))
  }))
  const statusFor = (sid) => statusCache.get(sid) ?? null
  const inboxFor = (sid) => inboxCache.get(sid) ?? 0

  // 轮次计数须全文扫描转录（可能数百 MB），仅在单会话视图（alias/session）做；--all 列举时跳过。
  const withTurns = mode === 'alias' || mode === 'session'
  const sessions = matched.map((self) => {
    const sid = self.session_id
    const registry = reg.get(sid) || null
    const liveness = aliveStateFromRec({ sid, ageMs: ageOf(self.beat_ts, now) }, aliveSids, deadLocalSids)
    const transcript = findTranscript(configDir, sid)
    const t = readSessionTitle(transcript?.path)
    return {
      alias: self.alias, sessionId: sid, self, registry, liveness,
      online: liveness !== 'DEAD', transcript, title: t?.title ?? null, titleSource: t?.source ?? null,
      lastPrompt: readLastPrompt(transcript?.path), turns: withTurns ? countTurns(transcript?.path) : null,
      status: statusFor(sid), locks: lockByHolder.get(self.alias) || [],
      inboxUnread: inboxFor(sid),
    }
  })
  return finalize({ intercomDir: nd, mode, query, registryStale: registryLooksStale() }, sessions, filter)
}

function finalize(head, sessions, filter) {
  let out = sessions
  if (filter && FILTERS[filter]) out = out.filter((d) => FILTERS[filter](d.liveness))
  out.sort((a, b) =>
    (RANK[a.liveness] - RANK[b.liveness]) ||
    (beatMs(b) - beatMs(a)) ||
    String(a.alias).localeCompare(String(b.alias)))
  return { ...head, sessions: out, found: out.length }
}

// ---------- 参数解析 ----------

const FILTER_FLAGS = { '--engaged': 'engaged', '--idle': 'idle', '--dead': 'dead', '--online': 'online' }

export function parseArgs(argv) {
  const opts = { query: null, all: false, global: false, projectDir: null, filter: null, json: false, transcript: false, field: null }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '-h' || a === '--help') return { help: true }
    else if (a === '--json') opts.json = true
    else if (a === '-a' || a === '--all') opts.all = true
    else if (a === '-g' || a === '--global') opts.global = true
    else if (a === '--transcript') opts.transcript = true
    else if (a in FILTER_FLAGS) opts.filter = FILTER_FLAGS[a]
    else if (a === '-p' || a === '--path') {
      const v = argv[i + 1]
      if (v === undefined || v.startsWith('-')) return { error: `${a} 需要一个目录参数` }
      opts.projectDir = argv[++i]
    } else if (a.startsWith('--path=')) opts.projectDir = a.slice('--path='.length)
    else if (a.startsWith('-p=')) opts.projectDir = a.slice('-p='.length)
    else if (a.startsWith('-p') && a.length > 2) opts.projectDir = a.slice(2)
    else if (a === '--field') {
      if (i + 1 >= argv.length) return { error: '--field 需要一个字段名' }
      opts.field = argv[++i].toLowerCase()
    } else if (a.startsWith('--field=')) opts.field = a.slice('--field='.length).toLowerCase()
    else if (a.startsWith('-')) return { error: `未知选项：${a}` }
    else {
      if (opts.query !== null) return { error: '只接受一个别名/ID 参数' }
      opts.query = a
    }
  }
  // 组合校验
  const targets = [opts.all, opts.global, opts.query !== null].filter(Boolean).length
  if (opts.all && opts.global) return { error: '--all 与 --global 互斥' }
  if ((opts.all || opts.global) && opts.query !== null) return { error: '--all/--global 与别名/ID 参数互斥（要么看全部，要么看一个）' }
  if (targets === 0) return { error: '缺少别名/ID 参数（或用 -a|--all / -g|--global）' }
  if (opts.query !== null && !QUERY_RE.test(opts.query)) return { error: `非法别名/ID（仅允许字母、数字、连字符、下划线）：${opts.query}` }
  if (opts.field !== null && !(opts.field in FIELD_GETTERS)) return { error: `未知字段：${opts.field}（可选：${Object.keys(FIELD_GETTERS).join('、')}）` }
  return { opts }
}

// ---------- 渲染 ----------

const FIELD_GETTERS = {
  alias: (d) => d.alias ?? '',
  sid: (d) => d.sessionId, sessionid: (d) => d.sessionId, session: (d) => d.sessionId,
  title: (d) => d.title ?? '',
  lastprompt: (d) => d.lastPrompt ?? '',
  pid: (d) => d.registry?.pid ?? '',
  cwd: (d) => d.registry?.cwd ?? '',
  liveness: (d) => d.liveness,
  state: (d) => d.self?.state ?? '',
  version: (d) => d.registry?.version ?? '',
  transcript: (d) => d.transcript?.path ?? '',
}

const humanSize = (n) => {
  if (!Number.isFinite(n)) return ''
  const u = ['B', 'KB', 'MB', 'GB', 'TB']
  let i = 0, v = n
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++ }
  return `${i === 0 ? v : v.toFixed(1)} ${u[i]}`
}

// 时长（毫秒→精简「3d4h / 2h5m / 13m / 45s / <1s」，取两个最大量级）。负/非数 → ''。
function humanDur(ms) {
  if (!Number.isFinite(ms) || ms < 0) return ''
  const s = Math.floor(ms / 1000)
  if (s < 1) return '<1s'
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600)
  const m = Math.floor((s % 3600) / 60), sec = s % 60
  if (d) return h ? `${d}d${h}h` : `${d}d`
  if (h) return m ? `${h}h${m}m` : `${h}h`
  if (m) return sec ? `${m}m${sec}s` : `${m}m`
  return `${sec}s`
}

// 把家目录前缀缩成 ~（仅展示用）。
const HOME = process.env.HOME || ''
const tildify = (p) => (HOME && p && (p === HOME || p.startsWith(HOME + '/')) ? '~' + p.slice(HOME.length) : p)

// 截断到 n 个「显示宽度」（中日韩全角字计 2，其余计 1），超出加省略号。用于最近输入/状态等长文本。
// 按 code point 迭代（for...of），避免在代理对（emoji）中间切断。
function truncWidth(str, n) {
  if (!str) return ''
  let w = 0, out = ''
  for (const ch of str) {
    const code = ch.codePointAt(0)
    const wide = code >= 0x1100 && (code <= 0x115f || (code >= 0x2e80 && code <= 0xa4cf) ||
      (code >= 0xac00 && code <= 0xd7a3) || (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xff00 && code <= 0xff60) || (code >= 0xffe0 && code <= 0xffe6))
    const cw = wide ? 2 : 1
    if (w + cw > n) return out + '…'
    w += cw; out += ch
  }
  return out
}

// ANSI 着色工厂：on=false 时所有方法恒等返回（管道/--json/NO_COLOR 时不染色，保字节纯净可解析）。
function makeColor(on) {
  const wrap = (code) => on ? (s) => `\x1b[${code}m${s}\x1b[0m` : (s) => s
  return { bold: wrap(1), dim: wrap(2), green: wrap(32), yellow: wrap(33), magenta: wrap(35), cyan: wrap(36), gray: wrap(90) }
}
const NOCOLOR = makeColor(false)
// 存活三态 → 着色器键（活跃绿 / 空闲卡死黄 / 离线灰）。
const LIVENESS_TINT = { ENGAGED: 'green', AMBIGUOUS: 'yellow', DEAD: 'gray' }

// 紧凑分组版式：每会话一个块——头行「字形 别名 · 标题」、副头「sid pid cwd」，
// 其下按 活动/最近/协作/轮次/转录/版本 分组（缺省项整行省略）。时间一律绝对（timefmt 约定），
// 时长（已运行）为派生跨度。color 注入（默认无色），便于测试确定性与管道纯净。
export function renderText(result, { now = Date.now(), color = NOCOLOR } = {}) {
  const c = color
  const out = []
  const head = result.mode === 'session' ? 'session id' : '别名'
  out.push(`${c.bold(`${head} ${result.query}`)}  ·  当前时间 ${nowStamp(now)}`)
  out.push(c.dim(`intercom 目录：${result.intercomDir}`))
  // alias 模式下所有匹配会话同一别名 → 状态共享，置顶一次即可。session 模式（含前缀回退命中多个
  // 不同别名）下状态各异，改为在每个会话块内打印，避免只显示 sessions[0] 而丢掉其余。
  const status0 = result.sessions[0]?.status
  if (result.mode === 'alias' && status0) out.push(`状态：${status0.text}  ${c.dim(`(${clockOf(status0.ts, now)})`)}`)
  if (result.registryStale) out.push(c.yellow('提示：PID 注册表疑似平台格式变更，存活判定可能失真。'))
  if (result.sessions.length > 1) out.push(c.dim(`匹配到 ${result.sessions.length} 个会话（活跃优先，按心跳倒序）：`))
  const sep = (s) => c.dim(s)
  for (const d of result.sessions) {
    const r = d.registry
    const tint = c[LIVENESS_TINT[d.liveness]]
    out.push('')
    // 头行：字形 + 别名（按存活着色）+ 标题（青；自定义标题加标记）。
    const titleStr = d.title ? `${sep(' · ')}${c.cyan(d.title)}${d.titleSource === 'custom' ? c.dim(' (自定义)') : ''}` : ''
    out.push(`${tint(GLYPH[d.liveness])} ${tint(c.bold(d.alias ?? '—'))}${titleStr}`)
    // 副头：sid + pid + cwd。
    const pidStr = r ? `pid ${r.pid}${d.liveness === 'DEAD' ? '(无存活进程)' : ''}` : 'pid —(注册表无记录)'
    const cwdStr = r?.cwd ? `  ${tildify(r.cwd)}` : ''
    out.push(c.dim(`  ${d.sessionId}  ${pidStr}${cwdStr}`))
    out.push('')
    const row = (label, body) => out.push(`  ${sep(label.padEnd(4))}  ${body}`)
    // 活动：state · 心跳(绝对) · 已运行(派生时长)。
    const beat = clockOf(d.self?.beat_ts, now)
    const ran = Number.isFinite(r?.startedAt) ? humanDur(now - r.startedAt) : ''
    const act = [`state=${d.self?.state ?? '?'}`, beat ? `心跳 ${beat}` : '心跳 —', ran && `已运行 ${ran}`].filter(Boolean).join(sep(' · '))
    row('活动', act)
    if (d.lastPrompt) row('最近', truncWidth(d.lastPrompt, 120))
    // 协作：状态（不截断）/ 持锁 / 未读，按需多行。
    if (result.mode !== 'alias' && d.status) row('状态', `${d.status.text}  ${c.dim(`(${clockOf(d.status.ts, now)})`)}`)
    const coop = []
    if (d.locks?.length) coop.push(`持锁 ${d.locks.map((l) => l.resource + (l.state && l.state !== 'ENGAGED' ? `(${l.state})` : '')).join('、')}`)
    if (d.inboxUnread) coop.push(c.magenta(`未读 ${d.inboxUnread}`))
    if (coop.length) row('协作', coop.join(sep(' · ')))
    if (d.turns) row('轮次', c.dim(`user ${d.turns.user} · assistant ${d.turns.assistant}`))
    if (d.transcript) row('转录', `${tildify(d.transcript.path)}  ${c.dim(`${humanSize(d.transcript.size)} · ${clockOf(new Date(d.transcript.mtime).toISOString(), now)}`)}`)
    const meta = r && [r.version, r.kind, r.entrypoint].filter(Boolean).join(' · ')
    if (meta) row('版本', c.dim(meta))
  }
  return out.join('\n').replace(/\n+$/, '')
}

export function renderAll(result, { now = Date.now(), color = NOCOLOR } = {}) {
  const c = color
  const ss = result.sessions
  const out = []
  const isGlobal = result.mode === 'global'
  const n = (l) => ss.filter((d) => d.liveness === l).length
  out.push(`${c.bold(`${isGlobal ? '全局会话' : '所有会话'} ${ss.length} 个`)}（活跃 ${c.green(n('ENGAGED'))} / 空闲卡死 ${c.yellow(n('AMBIGUOUS'))} / 离线 ${c.gray(n('DEAD'))}）  ·  当前时间 ${nowStamp(now)}`)
  if (!isGlobal) out.push(c.dim(`intercom 目录：${result.intercomDir}`))
  if (result.registryStale) out.push(c.yellow('提示：PID 注册表疑似平台格式变更，存活判定可能失真。'))
  const w = Math.max(8, ...ss.map((d) => (d.alias ?? '—').length))
  const line = (d) => {
    const tint = c[LIVENESS_TINT[d.liveness]]
    const sid8 = d.sessionId.slice(0, 8)
    const pid = d.registry ? `pid ${d.registry.pid}` : 'pid —'
    const cwd = d.registry?.cwd ? tildify(d.registry.cwd) : ''
    const title = d.title ? `  ${c.dim('·')} ${c.cyan(d.title)}` : '' // 标题=最易读的人类标签，置行尾不破坏列对齐
    return `  ${tint(GLYPH[d.liveness])} ${tint((d.alias ?? '—').padEnd(w))}  ${c.dim(sid8)}  ${c.dim(pid.padEnd(11))}  心跳 ${clockOf(d.self?.beat_ts, now) || '—'}  ${c.dim(cwd)}${title}`
  }
  for (const [state, label] of [['ENGAGED', '活跃'], ['AMBIGUOUS', '空闲/卡死'], ['DEAD', '离线']]) {
    const grp = ss.filter((d) => d.liveness === state)
    if (!grp.length) continue
    out.push(''); out.push(c[LIVENESS_TINT[state]](`${label} (${grp.length}):`))
    for (const d of grp) out.push(line(d))
  }
  return out.join('\n')
}

export function renderField(result, field, { now = Date.now() } = {}) {
  const get = FIELD_GETTERS[field]
  return result.sessions.map((d) => {
    const v = get(d)
    return field === 'transcript' || field === 'cwd' || field === 'version' ? String(v) : (v === '' ? '' : String(v))
  }).join('\n')
}

export function renderTranscript(result) {
  return result.sessions.map((d) => d.transcript?.path).filter(Boolean).join('\n')
}

export function renderJson(result, { now = Date.now() } = {}) {
  return JSON.stringify({
    scope: result.mode === 'all' ? 'all' : result.mode === 'global' ? 'global' : result.query,
    mode: result.mode, intercomDir: result.intercomDir, now: nowStamp(now),
    registryStale: result.registryStale ?? false,
    sessions: result.sessions.map((d) => ({
      alias: d.alias, sessionId: d.sessionId, title: d.title ?? null, titleSource: d.titleSource ?? null,
      lastPrompt: d.lastPrompt ?? null, turns: d.turns ?? null, liveness: d.liveness, online: d.online,
      self: d.self, registry: d.registry, transcript: d.transcript,
      status: d.status ? { text: d.status.text, ts: d.status.ts } : null,
      locks: d.locks, inboxUnread: d.inboxUnread, ...(d.project ? { project: d.project } : {}),
    })),
    found: result.found,
  }, null, 2)
}

const HELP = `用法:
  find-session.sh <alias|session-id> [-p DIR] [过滤] [--json|--field F|--transcript]
  find-session.sh -a|--all [-p DIR] [过滤] [--json]
  find-session.sh -g|--global [过滤] [--json]

参数自动辨别：完整 UUID 当作 session id；否则当作别名（别名未命中且形如十六进制时，
回退按 session id 前缀匹配，便于直接粘贴 --all 里的短 id）。

选项:
  -a, --all          列出该项目所有会话（活跃优先）
  -g, --global       跨所有项目列出会话（以 PID 注册表为枚举源）
  -p, --path DIR     指定查验的项目目录（默认当前工作目录）
      --engaged      只看活跃（心跳新鲜）
      --idle         只看空闲/卡死（进程在、心跳陈旧）
      --online       只看在线（进程存活：活跃+空闲）
      --dead         只看离线
      --field F      只打印某字段（${Object.keys(FIELD_GETTERS).join('/')}），便于脚本管道
      --transcript   只打印转录文件路径
      --json         输出 JSON
  -h, --help         显示帮助

存活三态：${GLYPH.ENGAGED} 活跃 / ${GLYPH.AMBIGUOUS} 空闲·卡死（进程在但心跳陈旧≈空闲或卡死）/ ${GLYPH.DEAD} 离线
「标题」优先用户手设的 custom-title，其次 Claude 生成的 ai-title（取转录中最后一条）；未生成时显示 —。
「最近」为会话最近一条用户输入（转录 last-prompt）；「轮次」仅单会话视图统计（须全文扫描转录）。
颜色在终端（TTY）自动开启，管道/重定向/--json/--field/NO_COLOR 时自动关闭。`

// ---------- CLI 编排 ----------

// 返回 { code, out, err }。out/err 不含尾换行约定由调用方补；这里 out 末尾不强制换行。
// color：是否着色（默认 false，保测试确定性/管道纯净）；json/field/transcript 输出恒不着色。
export async function runCli(argv, { now = Date.now(), color = false } = {}) {
  const p = parseArgs(argv)
  if (p.help) return { code: 0, out: HELP, err: '' }
  if (p.error) return { code: 2, out: '', err: `${p.error}\n\n${HELP}` }
  const opts = p.opts

  if (opts.projectDir) {
    if (!existsSync(opts.projectDir)) return { code: 2, out: '', err: `项目目录不存在：${opts.projectDir}` }
    let abs
    try { abs = realpathSync(opts.projectDir) } catch { return { code: 2, out: '', err: `无法解析项目目录：${opts.projectDir}` } }
    if (!statSync(abs).isDirectory()) return { code: 2, out: '', err: `不是目录：${opts.projectDir}` }
    process.env.INTERCOM_PROJECT_DIR = abs
  }

  const result = await describeSessions({ query: opts.query, all: opts.all, global: opts.global, filter: opts.filter, now })
  const code = result.found ? 0 : 1

  if (opts.json) return { code, out: renderJson(result, { now }), err: '' }
  if (opts.field) return { code, out: renderField(result, opts.field, { now }), err: '' }
  if (opts.transcript) return { code, out: renderTranscript(result), err: '' }

  if (!result.found) {
    let err
    if (opts.all || opts.global) err = opts.filter ? `没有符合「${opts.filter}」的会话。` : (opts.global ? 'PID 注册表中没有任何会话记录。' : '本项目没有任何会话记录。')
    else if (result.mode === 'session') err = `未找到 session id「${opts.query}」的会话。`
    else {
      const known = [...new Set((await listSelves()).map((s) => s.alias))].sort()
      err = `未找到别名「${opts.query}」的会话。` + (known.length ? `\n本项目已知别名：${known.join('、')}` : '')
    }
    if (result.intercomDir) err += `\nintercom 目录：${result.intercomDir}`
    return { code: 1, out: '', err }
  }
  const c = makeColor(color) // json/field/transcript 不走到这（提前 return），故无需再判
  const out = (opts.all || opts.global) ? renderAll(result, { now, color: c }) : renderText(result, { now, color: c })
  return { code, out, err: '' }
}

function isMain() {
  if (!process.argv[1]) return false
  try { return import.meta.url === `file://${realpathSync(process.argv[1])}` } catch { return false }
}
if (isMain()) {
  // 着色仅当 stdout 是 TTY 且无 NO_COLOR；管道/重定向/CI 自动无色（runCli 内对 json/field/transcript 再强制无色）。
  const color = !!process.stdout.isTTY && !process.env.NO_COLOR
  const { code, out, err } = await runCli(process.argv.slice(2), { color })
  if (out) process.stdout.write(out.endsWith('\n') ? out : `${out}\n`)
  if (err) process.stderr.write(err.endsWith('\n') ? err : `${err}\n`)
  process.exit(code)
}
