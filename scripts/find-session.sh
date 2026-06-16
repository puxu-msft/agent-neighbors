#!/usr/bin/env bash
# find-session.sh — 在当前项目内按邻居别名或 session id 查询详细会话信息。
#
# 用法:
#   scripts/find-session.sh <alias|session-id> [-p DIR] [--json]
#   scripts/find-session.sh -a|--all [-p DIR] [--json]
#
# 参数自动辨别：完整 UUID 当作 session id；否则当作别名（别名未命中且形如十六进制
# 时，再回退按 session id 前缀匹配，便于直接粘贴 --all 里显示的短 id）。
#
# 选项:
#   -a, --all          列出该项目所有会话（与别名/ID 互斥）
#   -p, --path DIR     指定查验的项目目录（默认当前工作目录）
#       --json         输出 JSON
#   -h, --help         显示帮助
#
# 作用域与项目内的 neighbors 钩子一致（仓库作用域 / worktree / NEIGHBORS_DIR 等
# 环境覆盖均复用 common/lib/paths.mjs 的解析）；-p 即指定从哪个项目目录解析。
#
# 输出：别名 -> 会话(.self) -> 进程注册表(~/.claude/sessions) -> 转录文件 -> 状态简述。
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LIB_DIR="$SCRIPT_DIR/../common/lib"

usage() {
  cat >&2 <<'EOF'
用法:
  find-session.sh <alias|session-id> [-p DIR] [--json]   # 单会话详情
  find-session.sh -a|--all [-p DIR] [--json]             # 所有会话总览（在线优先）

选项:
  -a, --all          列出该项目所有会话（与别名/ID 互斥）
  -p, --path DIR     指定查验的项目目录（默认当前工作目录）
      --json         输出 JSON
  -h, --help         显示帮助
EOF
  exit "${1:-0}"
}

QUERY=""
AS_JSON=0
ALL=0
PROJECT_DIR=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    -h|--help) usage 0 ;;
    --json) AS_JSON=1 ;;
    -a|--all) ALL=1 ;;
    -p|--path)
      [[ $# -ge 2 ]] || { echo "$1 需要一个目录参数" >&2; usage 2; }
      PROJECT_DIR="$2"; shift ;;
    --path=*) PROJECT_DIR="${1#*=}" ;;
    -p*) PROJECT_DIR="${1#-p}" ;;
    -*) echo "未知选项：$1" >&2; usage 2 ;;
    *)
      if [[ -n "$QUERY" ]]; then echo "只接受一个别名/ID 参数" >&2; usage 2; fi
      QUERY="$1"
      ;;
  esac
  shift
done

if [[ "$ALL" -eq 1 && -n "$QUERY" ]]; then
  echo "--all 与别名/ID 参数互斥（要么看全部，要么看一个）。" >&2
  usage 2
fi
if [[ "$ALL" -eq 0 && -z "$QUERY" ]]; then
  echo "缺少别名/ID 参数（或用 -a|--all 查看所有）。" >&2
  usage 2
fi
# 别名(^[a-z0-9-]+$)与 session id(^[A-Za-z0-9_-]+$)的并集；具体辨别交给 node。
if [[ -n "$QUERY" ]] && ! [[ "$QUERY" =~ ^[A-Za-z0-9_-]+$ ]]; then
  echo "非法别名/ID（仅允许字母、数字、连字符、下划线）：$QUERY" >&2
  exit 2
fi
if [[ ! -d "$LIB_DIR" ]]; then
  echo "找不到 common/lib（$LIB_DIR）——请从 neighbors 仓库内运行此脚本。" >&2
  exit 2
fi

# -p/--path：解析为绝对路径，交给 paths.mjs（经 NEIGHBORS_PROJECT_DIR）做作用域解析。
if [[ -n "$PROJECT_DIR" ]]; then
  if [[ ! -d "$PROJECT_DIR" ]]; then
    echo "项目目录不存在或不是目录：$PROJECT_DIR" >&2
    exit 2
  fi
  export NEIGHBORS_PROJECT_DIR="$(cd "$PROJECT_DIR" && pwd)"
fi

FIND_QUERY="$QUERY" FIND_JSON="$AS_JSON" FIND_ALL="$ALL" NEIGHBORS_LIB="$LIB_DIR" \
  node --input-type=module <<'NODE'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

const LIB = process.env.NEIGHBORS_LIB
const { neighborsDir } = await import(join(LIB, 'paths.mjs'))
const { claudeConfigDir } = await import(join(LIB, 'sessions.mjs'))
const { readJson } = await import(join(LIB, 'store.mjs'))
const { clockOf, nowStamp } = await import(join(LIB, 'timefmt.mjs'))

const query = process.env.FIND_QUERY || ''
const asJson = process.env.FIND_JSON === '1'
const all = process.env.FIND_ALL === '1'
const now = Date.now()

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/
const HEX_RE = /^[0-9a-fA-F]{4,}$/

const die = (msg, code = 2) => { console.error(msg); process.exit(code) }
const isAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' }
}
const humanSize = (n) => {
  if (!Number.isFinite(n)) return ''
  const u = ['B', 'KB', 'MB', 'GB', 'TB']
  let i = 0, v = n
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++ }
  return `${i === 0 ? v : v.toFixed(1)} ${u[i]}`
}

let nd
try { nd = neighborsDir() } catch (e) { die(`解析 neighbors 目录失败：${e.message}`) }

// 1) 读 .self 全部会话记录。
const selfDir = join(nd, '.self')
let selfNames = []
try { selfNames = readdirSync(selfDir) } catch { /* 目录不存在视为无记录 */ }
const selves = []
for (const n of selfNames) {
  if (!n.endsWith('.json')) continue
  const rec = readJson(join(selfDir, n))
  if (rec?.session_id && rec?.alias) selves.push(rec)
}

// 2) 选择匹配集合 + 判定查询模式（all / session / alias）。
let mode = all ? 'all' : 'alias'
let matches
if (all) {
  matches = selves
} else if (UUID_RE.test(query)) {
  mode = 'session'
  matches = selves.filter((s) => s.session_id === query)
} else {
  matches = selves.filter((s) => s.alias === query)
  if (!matches.length && HEX_RE.test(query)) {
    // 别名未命中且形如十六进制 → 回退按 session id 前缀匹配（如 --all 里的短 id）。
    const pre = selves.filter((s) => s.session_id.startsWith(query))
    if (pre.length) { mode = 'session'; matches = pre }
  }
}

// 3) 进程注册表（~/.claude/sessions/*.json）按 sessionId 建索引，取全字段。
const sessDir = join(claudeConfigDir(), 'sessions')
const reg = new Map()
try {
  for (const n of readdirSync(sessDir)) {
    if (!n.endsWith('.json')) continue
    let r
    try { r = JSON.parse(readFileSync(join(sessDir, n), 'utf8')) } catch { continue }
    if (r?.sessionId) reg.set(r.sessionId, r)
  }
} catch { /* 注册表缺失视为全部离线 */ }

// 4) 转录文件：跨所有 projects 目录按 <sid>.jsonl 定位（worktree 的 cwd 也会落到主项目 slug）。
const projDir = join(claudeConfigDir(), 'projects')
let projNames = []
try { projNames = readdirSync(projDir) } catch { /* 无 projects 目录 */ }
const findTranscript = (sid) => {
  for (const d of projNames) {
    const p = join(projDir, d, `${sid}.jsonl`)
    try { const st = statSync(p); return { path: p, size: st.size, mtime: st.mtimeMs } } catch { /* 下一个 */ }
  }
  return null
}

// 5) 状态简述（status/<alias>.json，每别名一份）；缓存避免重复读。
const statusCache = new Map()
const statusOf = (a) => {
  if (!statusCache.has(a)) statusCache.set(a, readJson(join(nd, 'status', `${a}.json`)))
  return statusCache.get(a)
}

const details = matches.map((self) => {
  const r = reg.get(self.session_id) || null
  return {
    alias: self.alias, self, registry: r,
    alive: r ? isAlive(r.pid) : false,
    transcript: findTranscript(self.session_id),
    status: statusOf(self.alias),
  }
})
const beat = (d) => Date.parse(d.self.beat_ts || d.self.ts || 0) || 0
details.sort((a, b) =>
  (Number(b.alive) - Number(a.alive)) ||
  (beat(b) - beat(a)) ||
  a.alias.localeCompare(b.alias))

if (asJson) {
  console.log(JSON.stringify({
    scope: all ? 'all' : query, mode, neighborsDir: nd, now: nowStamp(now),
    sessions: details.map(({ alias, self, registry, alive, transcript, status }) => ({
      alias, self, registry, alive, transcript,
      status: status ? { text: status.text, ts: status.ts } : null,
    })),
    found: details.length,
  }, null, 2))
  process.exit(details.length ? 0 : 1)
}

// ---- 人类可读 ----
if (!details.length) {
  if (all) console.error('本项目没有任何会话记录。')
  else if (mode === 'session') console.error(`未找到 session id「${query}」的会话。`)
  else {
    console.error(`未找到别名「${query}」的会话。`)
    const known = [...new Set(selves.map((s) => s.alias))].sort()
    if (known.length) console.error(`本项目已知别名：${known.join('、')}`)
  }
  console.error(`neighbors 目录：${nd}`)
  process.exit(1)
}

if (all) {
  const out = []
  const online = details.filter((d) => d.alive)
  const offline = details.filter((d) => !d.alive)
  out.push(`所有会话 ${details.length} 个（在线 ${online.length} / 离线 ${offline.length}）  ·  当前时间 ${nowStamp(now)}`)
  out.push(`neighbors 目录：${nd}`)
  const w = Math.max(...details.map((d) => d.alias.length), 8)
  const line = (d) => {
    const sid8 = d.self.session_id.slice(0, 8)
    const pid = d.registry ? `pid ${d.registry.pid}` : 'pid —'
    const cwd = d.registry?.cwd || ''
    return `  ${d.alive ? '●' : '○'} ${d.alias.padEnd(w)}  ${sid8}  ${pid.padEnd(11)}  心跳 ${clockOf(d.self.beat_ts, now) || '—'}  ${cwd}`
  }
  if (online.length) { out.push(''); out.push(`在线 (${online.length}):`); for (const d of online) out.push(line(d)) }
  if (offline.length) { out.push(''); out.push(`离线 (${offline.length}):`); for (const d of offline) out.push(line(d)) }
  console.log(out.join('\n'))
  process.exit(0)
}

// 单会话详情（别名或 session id 模式）。
const out = []
const status = details[0].status
out.push(`${mode === 'session' ? 'session id' : '别名'} ${query}  ·  当前时间 ${nowStamp(now)}`)
out.push(`neighbors 目录：${nd}`)
if (status) out.push(`状态：${status.text}  (${clockOf(status.ts, now)})`)
if (details.length > 1) out.push(`匹配到 ${details.length} 个会话（在线优先，按心跳倒序）：`)
out.push('')
for (const d of details) {
  const { self, registry: r, alive, transcript: t } = d
  out.push(`${alive ? '● 在线' : '○ 离线'}   session ${self.session_id}`)
  out.push(`  别名        ${self.alias}`)
  if (r) {
    out.push(`  pid         ${r.pid}${alive ? '' : '（无存活进程）'}`)
    if (r.cwd) out.push(`  cwd         ${r.cwd}`)
    const meta = [r.version, r.kind, r.entrypoint].filter(Boolean).join(' · ')
    if (meta) out.push(`  版本/入口   ${meta}`)
    if (Number.isFinite(r.startedAt)) out.push(`  启动        ${clockOf(new Date(r.startedAt).toISOString(), now)}`)
  } else {
    out.push('  pid         —（注册表无记录，进程已退出且记录已清理）')
  }
  out.push(`  加入        ${clockOf(self.ts, now)}`)
  out.push(`  心跳        ${clockOf(self.beat_ts, now)}   state=${self.state ?? '?'}`)
  if (t) out.push(`  转录        ${t.path}  (${humanSize(t.size)}, ${clockOf(new Date(t.mtime).toISOString(), now)})`)
  else out.push('  转录        —（未找到 .jsonl）')
  out.push('')
}
console.log(out.join('\n').replace(/\n+$/, ''))
NODE
