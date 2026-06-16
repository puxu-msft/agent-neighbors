#!/usr/bin/env node
// find-session.mjs — 按邻居别名或 session id 查询项目内会话详情（可复用模块 + CLI）。
//
// 设计：数据层 describeSessions() 纯读 fs、注入 now 可测；渲染层与 parseArgs/runCli 亦导出，
// 便于单测。CLI 入口在文件末尾以 isMain 守卫，import 本模块无副作用。
//
// 复用稳定的 common/lib 导出（paths/sessions/store/status/locks/config/timefmt），不改任何既有文件，
// 故不触发插件 lib 镜像（common/lib → plugins/.../lib）的 freshness 重建。注册表全字段读取是
// 本模块自有（scanRegistry 只给存活子集），与之刻意分离：这里要全字段 + 含死会话。
import { readdirSync, readFileSync, statSync, existsSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { neighborsDir, neighborsDirFor, assertSid } from '../common/lib/paths.mjs'
import { claudeConfigDir, registryLooksStale, localPidLiveness, aliveStateFromRec } from '../common/lib/sessions.mjs'
import { readJson } from '../common/lib/store.mjs'
import { getKvStore, getMessageStore, backendFor } from '../common/lib/storage/index.mjs'
import { repoKeyFor } from '../common/lib/storage/redis/conn.mjs'
import { getStatus } from '../common/lib/status.mjs'
import { lockList } from '../common/lib/locks.mjs'
import { clockOf, nowStamp } from '../common/lib/timefmt.mjs'

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/
const HEX_RE = /^[0-9a-fA-F]{4,}$/
const QUERY_RE = /^[A-Za-z0-9_-]+$/ // 别名(^[a-z0-9-]+$)∪ session id(^[A-Za-z0-9_-]+$) 的并集

const GLYPH = { ENGAGED: '●', AMBIGUOUS: '◐', DEAD: '○' }
const LABEL = { ENGAGED: '活跃', AMBIGUOUS: '空闲/卡死', DEAD: '离线' }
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
// 经 KVStore 'self' 枚举本 namespace 全部 self 记录（后端无关：FS 读 .self 目录、Redis SCAN kv:self 前缀）。
// 仅保留 session_id + alias 齐备者；session_id 取自存储、可能畸形 → 统一 assertSid 守门（畸形即丢弃，
// 使所有下游（findTranscript 拼 <sid>.jsonl、reg.get(sid) 等）都拿不到越界 sid。正常记录必过，故只挡恶意/损坏）。
async function listSelves() {
  const out = []
  for (const { obj: rec } of await getKvStore().list('self')) {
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
  const saved = process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE
  try {
    process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE = repoKeyFor(cwd || '')
    return await getKvStore().get({ ns: 'self', id: sid })
  } catch { return null } finally {
    if (saved === undefined) delete process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE
    else process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE = saved
  }
}
// 跨所有 projects 目录按 <sid>.jsonl 定位转录（worktree 的 cwd 也落到主项目 slug）。
function findTranscript(configDir, sid) {
  const projDir = join(configDir, 'projects')
  let names
  try { names = readdirSync(projDir) } catch { return null }
  for (const d of names) {
    const p = join(projDir, d, `${sid}.jsonl`)
    try { const st = statSync(p); return { path: p, size: st.size, mtime: st.mtimeMs } } catch { /* next */ }
  }
  return null
}
// beat_ts 解析：兼容 Redis 服务端 epoch-ms 数值 与 FS ISO 串；缺失/无效 → null。
function parseBeat(bt) {
  if (typeof bt === 'number') return Number.isFinite(bt) ? bt : null
  const ms = Date.parse(bt ?? '')
  return Number.isNaN(ms) ? null : ms
}
// 注入 now − beat → ageMs（喂运行时 aliveStateFromRec：与运行时同一存活分类，且 now 可注入保测试确定性）；无 beat → null。
const ageOf = (beatTs, now) => { const b = parseBeat(beatTs); return b === null ? null : now - b }
// 信箱未读计数：经 MessageStore（后端无关）。畸形别名 → 0（list 内 assertAlias 抛，吞掉）。
async function countInbox(alias) {
  try { return (await getMessageStore().list({ kind: 'inbox', alias, box: 'new' })).length } catch { return 0 }
}
const beatMs = (d) => parseBeat(d.self?.beat_ts ?? d.self?.ts) ?? 0

// ---------- 数据层 ----------

// opts: { query, all, global, filter, now }。返回 { neighborsDir, mode, query, sessions, registryStale }。
export async function describeSessions({ query = null, all = false, global = false, filter = null, now = Date.now() } = {}) {
  const configDir = claudeConfigDir()
  const reg = readRegistry(configDir)
  // 本机 PID 快路径集（一次扫描），与运行时同源；喂 aliveStateFromRec 做存活分类（叠加注入 now 算的 beat 年龄）。
  const { aliveSids, deadLocalSids } = localPidLiveness()

  if (global) {
    // 跨项目：以注册表为枚举源（只含有记录的会话；纯离线的跨项目会话无索引可枚举，故不含）。
    // self 富化按后端分流：FS 直读各项目 .self（零变化）；Redis 按各会话 cwd 的工作区 namespace 经端口读（隔离安全）。
    const kvRedis = backendFor('KV') === 'redis'
    const sessions = []
    for (const rec of reg.values()) {
      const sid = rec.sessionId
      // sid 来自磁盘注册表；统一在枚举入口 assertSid 守门——畸形即整条跳过，防 .self 读取与
      // findTranscript 拼出越界路径（与非 global 的 listSelves 对称）。
      try { assertSid(sid) } catch { continue }
      let nd = null
      try { nd = neighborsDirFor(rec.cwd || '') } catch { nd = null }
      const self = kvRedis
        ? await readSelfInNamespace(rec.cwd, sid)
        : (nd ? readJson(join(nd, '.self', `${sid}.json`)) : null)
      const liveness = aliveStateFromRec({ sid, ageMs: ageOf(self?.beat_ts, now) }, aliveSids, deadLocalSids)
      sessions.push({
        alias: self?.alias ?? null, sessionId: sid, self, registry: rec, liveness,
        online: liveness !== 'DEAD', transcript: findTranscript(configDir, sid),
        status: null, locks: [], inboxUnread: null, project: nd,
      })
    }
    // global 完全由 PID 注册表驱动，注册表健康度在此最关键 → 与非 global 路径一致地上报 staleness。
    return finalize({ neighborsDir: null, mode: 'global', query: null, registryStale: registryLooksStale() }, sessions, filter)
  }

  const nd = neighborsDir()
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
  // alias 取自磁盘 .self，可能畸形（非 ^[a-z0-9-]+$）；getStatus→statusFile→assertAlias 会抛。
  // getStatus/countInbox 现为 async：单次 Promise.all 预解析所有 matched 别名的状态 + 未读计数进 cache
  // （逐个自守——单个坏文件/畸形别名不崩整次列举），之后 statusFor/inboxFor 同步读 cache（保持下方 map 同步）。
  await Promise.all([...new Set(matched.map((s) => s.alias))].map(async (a) => {
    try { statusCache.set(a, await getStatus(a)) } catch { statusCache.set(a, null) }
    inboxCache.set(a, await countInbox(a))
  }))
  const statusFor = (a) => statusCache.get(a) ?? null
  const inboxFor = (a) => inboxCache.get(a) ?? 0

  const sessions = matched.map((self) => {
    const sid = self.session_id
    const registry = reg.get(sid) || null
    const liveness = aliveStateFromRec({ sid, ageMs: ageOf(self.beat_ts, now) }, aliveSids, deadLocalSids)
    return {
      alias: self.alias, sessionId: sid, self, registry, liveness,
      online: liveness !== 'DEAD', transcript: findTranscript(configDir, sid),
      status: statusFor(self.alias), locks: lockByHolder.get(self.alias) || [],
      inboxUnread: inboxFor(self.alias),
    }
  })
  return finalize({ neighborsDir: nd, mode, query, registryStale: registryLooksStale() }, sessions, filter)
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

export function renderText(result, { now = Date.now() } = {}) {
  const out = []
  const head = result.mode === 'session' ? 'session id' : '别名'
  out.push(`${head} ${result.query}  ·  当前时间 ${nowStamp(now)}`)
  out.push(`neighbors 目录：${result.neighborsDir}`)
  // alias 模式下所有匹配会话同一别名 → 状态共享，置顶一次即可。session 模式（含前缀回退命中多个
  // 不同别名）下状态各异，改为在每个会话块内打印，避免只显示 sessions[0] 而丢掉其余。
  const status0 = result.sessions[0]?.status
  if (result.mode === 'alias' && status0) out.push(`状态：${status0.text}  (${clockOf(status0.ts, now)})`)
  if (result.registryStale) out.push('提示：PID 注册表疑似平台格式变更，存活判定可能失真。')
  if (result.sessions.length > 1) out.push(`匹配到 ${result.sessions.length} 个会话（活跃优先，按心跳倒序）：`)
  out.push('')
  for (const d of result.sessions) {
    const r = d.registry
    out.push(`${GLYPH[d.liveness]} ${LABEL[d.liveness]}   session ${d.sessionId}`)
    out.push(`  别名        ${d.alias ?? '—'}`)
    if (result.mode !== 'alias' && d.status) out.push(`  状态        ${d.status.text}  (${clockOf(d.status.ts, now)})`)
    if (r) {
      out.push(`  pid         ${r.pid}${d.liveness === 'DEAD' ? '（无存活进程）' : ''}`)
      if (r.cwd) out.push(`  cwd         ${r.cwd}`)
      const meta = [r.version, r.kind, r.entrypoint].filter(Boolean).join(' · ')
      if (meta) out.push(`  版本/入口   ${meta}`)
      if (Number.isFinite(r.startedAt)) out.push(`  启动        ${clockOf(new Date(r.startedAt).toISOString(), now)}`)
    } else {
      out.push('  pid         —（注册表无记录，进程已退出且记录已清理）')
    }
    out.push(`  加入        ${clockOf(d.self?.ts, now)}`)
    out.push(`  心跳        ${clockOf(d.self?.beat_ts, now) || '—'}   state=${d.self?.state ?? '?'}`)
    if (d.locks?.length) out.push(`  持锁        ${d.locks.map((l) => l.resource).join('、')}`)
    if (d.inboxUnread) out.push(`  未读私信    ${d.inboxUnread}`)
    if (d.transcript) out.push(`  转录        ${d.transcript.path}  (${humanSize(d.transcript.size)}, ${clockOf(new Date(d.transcript.mtime).toISOString(), now)})`)
    else out.push('  转录        —（未找到 .jsonl）')
    out.push('')
  }
  return out.join('\n').replace(/\n+$/, '')
}

export function renderAll(result, { now = Date.now() } = {}) {
  const ss = result.sessions
  const out = []
  const isGlobal = result.mode === 'global'
  const n = (l) => ss.filter((d) => d.liveness === l).length
  out.push(`${isGlobal ? '全局会话' : '所有会话'} ${ss.length} 个（活跃 ${n('ENGAGED')} / 空闲卡死 ${n('AMBIGUOUS')} / 离线 ${n('DEAD')}）  ·  当前时间 ${nowStamp(now)}`)
  if (!isGlobal) out.push(`neighbors 目录：${result.neighborsDir}`)
  if (result.registryStale) out.push('提示：PID 注册表疑似平台格式变更，存活判定可能失真。')
  const w = Math.max(8, ...ss.map((d) => (d.alias ?? '—').length))
  const line = (d) => {
    const sid8 = d.sessionId.slice(0, 8)
    const pid = d.registry ? `pid ${d.registry.pid}` : 'pid —'
    const cwd = d.registry?.cwd || ''
    return `  ${GLYPH[d.liveness]} ${(d.alias ?? '—').padEnd(w)}  ${sid8}  ${pid.padEnd(11)}  心跳 ${clockOf(d.self?.beat_ts, now) || '—'}  ${cwd}`
  }
  for (const [state, title] of [['ENGAGED', '活跃'], ['AMBIGUOUS', '空闲/卡死'], ['DEAD', '离线']]) {
    const grp = ss.filter((d) => d.liveness === state)
    if (!grp.length) continue
    out.push(''); out.push(`${title} (${grp.length}):`)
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
    mode: result.mode, neighborsDir: result.neighborsDir, now: nowStamp(now),
    registryStale: result.registryStale ?? false,
    sessions: result.sessions.map((d) => ({
      alias: d.alias, sessionId: d.sessionId, liveness: d.liveness, online: d.online,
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

存活三态：${GLYPH.ENGAGED} 活跃 / ${GLYPH.AMBIGUOUS} 空闲·卡死（进程在但心跳陈旧≈空闲或卡死）/ ${GLYPH.DEAD} 离线`

// ---------- CLI 编排 ----------

// 返回 { code, out, err }。out/err 不含尾换行约定由调用方补；这里 out 末尾不强制换行。
export async function runCli(argv, { now = Date.now() } = {}) {
  const p = parseArgs(argv)
  if (p.help) return { code: 0, out: HELP, err: '' }
  if (p.error) return { code: 2, out: '', err: `${p.error}\n\n${HELP}` }
  const opts = p.opts

  if (opts.projectDir) {
    if (!existsSync(opts.projectDir)) return { code: 2, out: '', err: `项目目录不存在：${opts.projectDir}` }
    let abs
    try { abs = realpathSync(opts.projectDir) } catch { return { code: 2, out: '', err: `无法解析项目目录：${opts.projectDir}` } }
    if (!statSync(abs).isDirectory()) return { code: 2, out: '', err: `不是目录：${opts.projectDir}` }
    process.env.NEIGHBORS_PROJECT_DIR = abs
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
    if (result.neighborsDir) err += `\nneighbors 目录：${result.neighborsDir}`
    return { code: 1, out: '', err }
  }
  const out = (opts.all || opts.global) ? renderAll(result, { now }) : renderText(result, { now })
  return { code, out, err: '' }
}

function isMain() {
  if (!process.argv[1]) return false
  try { return import.meta.url === `file://${realpathSync(process.argv[1])}` } catch { return false }
}
if (isMain()) {
  const { code, out, err } = await runCli(process.argv.slice(2))
  if (out) process.stdout.write(out.endsWith('\n') ? out : `${out}\n`)
  if (err) process.stderr.write(err.endsWith('\n') ? err : `${err}\n`)
  process.exit(code)
}
