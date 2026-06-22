// scripts/export-fs-archive.mjs
// 一次性管理工具:把残留的 FS 后端 neighbors 数据导出为**可读归档文件**(无损 JSON + 可读 Markdown)。
// 背景:项目已迁纯 Redis 架构(FS 适配器/后端选择已删,见 docs/channel-centric-architecture-design.md)。
// 旧 FS 数据(广播/信箱/状态)来自已死会话、且新架构内部按 sid keyed,无法有意义地迁回 Redis;
// 故此工具只**导出归档**(读 fs、写归档文件、绝不碰 Redis),供人留存查阅,之后 fs 目录可自行删。
// 自包含:只依赖 node: 内建,不引用任何已删的 FS 后端适配器。

import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

// ULID 定长 26 字符,字典序==到达序。
const byIdAsc = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
const byAliasAsc = (a, b) => (a.alias < b.alias ? -1 : a.alias > b.alias ? 1 : 0)

// 读一个目录下的所有 *.json,逐个解析;跳过非 .json(如 .tmp 子目录)与坏 JSON;目录不存在 → []。
function readJsonDir(dir) {
  let names
  try { names = readdirSync(dir) } catch { return [] }
  const out = []
  for (const n of names) {
    if (!n.endsWith('.json')) continue
    try { out.push(JSON.parse(readFileSync(join(dir, n), 'utf8'))) } catch { /* 跳过坏记录 */ }
  }
  return out
}

// 读 fs neighbors 目录,产出确定性归档对象(纯——不含时间戳,供 main 包裹 exportedAt)。
export function buildArchive(neighborsDir) {
  const broadcast = readJsonDir(join(neighborsDir, 'broadcast')).sort(byIdAsc)

  const inbox = {}
  let inboxNew = 0, inboxCur = 0, aliasesWithMsgs = 0
  let aliasDirs = []
  try { aliasDirs = readdirSync(join(neighborsDir, 'inbox')) } catch { /* 无 inbox 目录 */ }
  for (const alias of aliasDirs.slice().sort()) {
    const adir = join(neighborsDir, 'inbox', alias)
    const neu = readJsonDir(join(adir, 'new')).sort(byIdAsc)
    const cur = readJsonDir(join(adir, 'cur')).sort(byIdAsc)
    if (!neu.length && !cur.length) continue
    inbox[alias] = { new: neu, cur }
    inboxNew += neu.length
    inboxCur += cur.length
    aliasesWithMsgs++
  }

  const status = readJsonDir(join(neighborsDir, 'status')).sort(byAliasAsc)

  return {
    sourceDir: neighborsDir,
    counts: { broadcast: broadcast.length, inboxNew, inboxCur, status: status.length, aliases: aliasesWithMsgs },
    broadcast,
    inbox,
    status,
  }
}

const shortRef = (id) => (typeof id === 'string' && id.length >= 6 ? id.slice(-6) : (id ?? '?'))

// 单条消息渲染为一行可读骨架:`- [#shortref ts (claimed)] from→to (↩reply) (⏳expects): body`。
// 多行 body 压平为单行(无损全文在 JSON 归档里)。
function renderMsgLine(m) {
  const claimed = m.claimed_ts ? ` claimed=${m.claimed_ts}` : ''
  const reply = m.reply_to ? ` ↩${shortRef(m.reply_to)}` : ''
  const exp = m.expects_reply ? ' ⏳' : ''
  const body = String(m.body ?? '').replace(/\s*\n\s*/g, ' ')
  return `- [#${shortRef(m.id)} ${m.ts ?? '?'}${claimed}] ${m.from ?? '?'}→${m.to ?? '?'}${reply}${exp}: ${body}`
}

// 把归档对象渲染为人类可读 Markdown 视图。
export function renderMarkdown(archive) {
  const c = archive.counts
  const L = []
  L.push('# neighbors FS 归档', '')
  L.push(`- 源目录: ${archive.sourceDir}`)
  if (archive.exportedAt) L.push(`- 导出时间: ${archive.exportedAt}`)
  L.push(`- 计数: 广播 ${c.broadcast} / 信箱 new ${c.inboxNew} cur ${c.inboxCur}(${c.aliases} 别名) / 状态 ${c.status}`, '')

  L.push(`## 广播 (${archive.broadcast.length})`)
  for (const m of archive.broadcast) L.push(renderMsgLine(m))
  L.push('')

  L.push('## 信箱')
  for (const alias of Object.keys(archive.inbox)) {
    const box = archive.inbox[alias]
    L.push(`### ${alias}`)
    L.push(`#### 未读 new (${box.new.length})`)
    for (const m of box.new) L.push(renderMsgLine(m))
    L.push(`#### 已读 cur (${box.cur.length})`)
    for (const m of box.cur) L.push(renderMsgLine(m))
    L.push('')
  }

  L.push(`## 状态 (${archive.status.length})`)
  for (const s of archive.status) L.push(`- **${s.alias}** (${s.ts}): ${String(s.text ?? '').replace(/\s*\n\s*/g, ' ')}`)
  L.push('')
  return L.join('\n')
}

// ── CLI ───────────────────────────────────────────────────────────────────
export function parseArgs(argv) {
  const o = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--from') o.from = argv[++i]
    else if (a === '--out') o.out = argv[++i]
    else if (a.startsWith('--from=')) o.from = a.slice(7)
    else if (a.startsWith('--out=')) o.out = a.slice(6)
  }
  return o
}

function defaultNeighborsDir() {
  return process.env.NEIGHBORS_DIR || join(process.cwd(), '.claude', 'neighbors')
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const from = opts.from || defaultNeighborsDir()
  const archive = buildArchive(from)
  archive.exportedAt = new Date().toISOString()

  const prefix = opts.out || 'neighbors-fs-archive'
  const jsonPath = prefix.endsWith('.json') ? prefix : `${prefix}.json`
  const mdPath = prefix.endsWith('.json') ? prefix.replace(/\.json$/, '.md') : `${prefix}.md`
  writeFileSync(jsonPath, JSON.stringify(archive, null, 2))
  writeFileSync(mdPath, renderMarkdown(archive))

  const c = archive.counts
  console.error(`源: ${from}`)
  console.error(`导出: 广播 ${c.broadcast} / 信箱 new ${c.inboxNew} cur ${c.inboxCur}(${c.aliases} 别名) / 状态 ${c.status}`)
  console.error(`写入: ${jsonPath}(无损) + ${mdPath}(可读)`)
  if (c.broadcast + c.inboxNew + c.inboxCur + c.status === 0) console.error('⚠️ 源目录无数据(空归档)——核对 --from 路径是否指向 .claude/neighbors')
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
if (isMain) main().catch((e) => { console.error(e); process.exit(1) })
