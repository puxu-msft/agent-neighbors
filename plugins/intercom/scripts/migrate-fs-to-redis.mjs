// scripts/migrate-fs-to-redis.mjs
// 一次性管理工具:把某仓库残留的 **FS 后端** intercom 数据迁移进 Redis(当前 sid-keyed schema)。
//
// 解耦设计(重生版,前身因与已删 FS 适配器耦合而被一并删除):
//   - 读:直读 fs 原始文件(node: 内建),**不依赖**任何已删的 lib/storage/fs/* 适配器。
//   - 写:经**当前** Redis 端口(MessageStore/SessionStore/AliasStore),随产品 schema 演进。
//   - core(buildPlan/applyPlan)端口无关、纯,注入 fake 端口即可完整单测,无需真 redis。
//
// 语义:旧 FS 数据 alias-keyed,当前 redis inbox/status 按 **sid** keyed;经 `.self`(alias↔session_id)
// 建 alias→sid 映射(别名复用取最新 ts 的 sid),把 inbox(new/cur 保 claimed_ts)+ status 写到对应 sid 键,
// 并建 alias 认领(使 query 工具按别名可达)。不写 self/liveness 记录(避免死会话冒充在线;sid 再次在线时自注册)。
// broadcast(=项目室)/锁/cursors/watch 等不迁(瞬态或本迁移无对应源)。

import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const byIdAsc = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)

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

// 从 .self 记录建 alias→sid 映射;别名复用(多 sid)取 **最新 ts** 的 sid(当前/最近持有者)。
export function buildAliasSidMap(selfRecords) {
  const latest = new Map() // alias -> {sid, ts}
  for (const r of selfRecords) {
    if (!r || !r.alias || !r.session_id) continue
    const prev = latest.get(r.alias)
    if (!prev || String(r.ts || '') > String(prev.ts || '')) latest.set(r.alias, { sid: r.session_id, ts: r.ts })
  }
  const map = new Map()
  for (const [alias, { sid }] of latest) map.set(alias, sid)
  return map
}

// 读 fs neighbors 目录,产出确定性迁移计划(纯)。
export function buildPlan(neighborsDir) {
  const selfRecords = readJsonDir(join(neighborsDir, '.self'))
  const aliasToSid = buildAliasSidMap(selfRecords)

  // self 身份记录(sid→alias):全部 .self 都迁(含复用别名的旧 sid),保留原始 ts/beat_ts。
  // beat_ts:源是 ISO 串,Redis listFresh 的 Lua 按数值算 age → 转 epoch-ms 数值。原始(旧)beat → 判死、不冒充在线。
  const selfOps = []
  for (const r of selfRecords) {
    if (!r || !r.session_id || !r.alias) continue
    const beatIso = r.beat_ts || r.ts
    const beatMs = Number.isFinite(Date.parse(beatIso)) ? Date.parse(beatIso) : null
    selfOps.push({ sid: r.session_id, rec: { alias: r.alias, session_id: r.session_id, ts: r.ts ?? null, state: r.state ?? 'inactive', beat_ts: beatMs } })
  }

  const inboxOps = []
  const skippedInbox = []
  let inboxNew = 0, inboxCur = 0, skippedNoId = 0
  const hasId = (m) => m && typeof m.id === 'string' && m.id.length > 0
  let aliasDirs = []
  try { aliasDirs = readdirSync(join(neighborsDir, 'inbox')) } catch { /* 无 inbox */ }
  for (const alias of aliasDirs.slice().sort()) {
    const sid = aliasToSid.get(alias)
    const neu = readJsonDir(join(neighborsDir, 'inbox', alias, 'new')).sort(byIdAsc)
    const cur = readJsonDir(join(neighborsDir, 'inbox', alias, 'cur')).sort(byIdAsc)
    if (!neu.length && !cur.length) continue
    if (!sid) { skippedInbox.push(alias); continue } // 别名无 .self 映射 → 无法定 sid,跳过
    // 缺 id 的消息绝不放行:redis ZADD member=String(msg.id) 会把多条坍缩到 "undefined" 互相覆盖 → 静默丢。
    for (const msg of neu) { if (!hasId(msg)) { skippedNoId++; continue } inboxOps.push({ sid, box: 'new', alias, msg }); inboxNew++ }
    for (const msg of cur) { if (!hasId(msg)) { skippedNoId++; continue } inboxOps.push({ sid, box: 'cur', alias, msg }); inboxCur++ }
  }

  const statusOps = []
  const skippedStatus = []
  for (const rec of readJsonDir(join(neighborsDir, 'status'))) {
    if (!rec || !rec.alias) continue
    const sid = aliasToSid.get(rec.alias)
    if (!sid) { skippedStatus.push(rec.alias); continue }
    statusOps.push({ sid, alias: rec.alias, rec })
  }

  // 每个被迁数据涉及的别名 → 一条 claim(alias→sid),去重。
  const claimMap = new Map()
  for (const o of inboxOps) claimMap.set(o.alias, o.sid)
  for (const o of statusOps) claimMap.set(o.alias, o.sid)
  const claims = [...claimMap].map(([alias, sid]) => ({ alias, sid }))

  return {
    aliasToSid,
    selfOps,
    inboxOps,
    statusOps,
    claims,
    skipped: { inboxAliases: skippedInbox, statusAliases: skippedStatus, noId: skippedNoId },
    counts: { self: selfOps.length, inboxNew, inboxCur, status: statusOps.length, claims: claims.length },
  }
}

// 经注入端口幂等写入。ports = { message:{list,post}, session:{getStatus,setStatus,readSelf,writeSelfRaw}, alias:{read,claim} }。
export async function applyPlan(plan, ports, dryRun) {
  // self 身份记录(sid→alias):readSelf 探测跳已存;writeSelfRaw 直写键(含原始数值 beat_ts → 判死不冒充在线)。
  let slMig = 0, slSkip = 0
  for (const { sid, rec } of (plan.selfOps || [])) {
    const has = await ports.session.readSelf(sid)
    if (has) { slSkip++; continue }
    if (!dryRun) await ports.session.writeSelfRaw(sid, rec)
    slMig++
  }

  // inbox:按 (sid,box) 建已存 id 集合去重。
  const existing = new Map() // `${sid}:${box}` -> Set(id)
  async function existSet(sid, box) {
    const k = `${sid}:${box}`
    if (!existing.has(k)) existing.set(k, new Set((await ports.message.list({ sid, box })).map((m) => m.id)))
    return existing.get(k)
  }
  let inMig = 0, inSkip = 0
  for (const { sid, box, msg } of plan.inboxOps) {
    const set = await existSet(sid, box)
    if (set.has(msg.id)) { inSkip++; continue }
    if (!dryRun) { await ports.message.post({ sid, box }, msg); set.add(msg.id) }
    inMig++
  }

  // claims:createIfAbsent 幂等(已存返 false)。dryRun 用 read 预测。
  let clMig = 0, clSkip = 0
  for (const { alias, sid } of plan.claims) {
    let wrote
    if (dryRun) wrote = !(await ports.alias.read(alias))
    else wrote = await ports.alias.claim(alias, { sid, claimed_ts: new Date().toISOString(), lease: `migrated-${sid}` })
    wrote ? clMig++ : clSkip++
  }

  // status:已存跳过(幂等合并)。
  let stMig = 0, stSkip = 0
  for (const { sid, rec } of plan.statusOps) {
    const has = await ports.session.getStatus(sid)
    if (has) { stSkip++; continue }
    if (!dryRun) await ports.session.setStatus(sid, rec)
    stMig++
  }

  return {
    self: { migrated: slMig, skipped: slSkip },
    inbox: { migrated: inMig, skipped: inSkip },
    claims: { migrated: clMig, skipped: clSkip },
    status: { migrated: stMig, skipped: stSkip },
    skippedAliases: plan.skipped,
    dryRun,
  }
}

// ── CLI ───────────────────────────────────────────────────────────────────
export function parseArgs(argv) {
  const o = { dryRun: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--dry-run') o.dryRun = true
    else if (a === '--from') o.from = argv[++i]
    else if (a === '--to') o.to = argv[++i]
    else if (a === '--namespace') o.namespace = argv[++i]
    else if (a.startsWith('--from=')) o.from = a.slice(7)
    else if (a.startsWith('--to=')) o.to = a.slice(5)
    else if (a.startsWith('--namespace=')) o.namespace = a.slice(12)
  }
  return o
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (!opts.from) throw new Error('--from <fs-neighbors-dir> 必填(如 /path/.claude/neighbors)')
  if (!opts.to) throw new Error('--to <redis-url> 必填(目标 Redis)')
  // env 必须在动态 import 任何 storage 模块之前设好(conn 惰性读 env)。
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = opts.to
  if (opts.namespace) process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE = opts.namespace

  const plan = buildPlan(opts.from)
  console.error(`源: ${opts.from}`)
  console.error(`映射: ${plan.aliasToSid.size} 别名→sid`)
  console.error(`计划: self ${plan.counts.self} / inbox new ${plan.counts.inboxNew} cur ${plan.counts.inboxCur} / status ${plan.counts.status} / claims ${plan.counts.claims}`)
  if (plan.skipped.inboxAliases.length) console.error(`⚠️ 无 .self 映射跳过的 inbox 别名: ${plan.skipped.inboxAliases.join(', ')}`)
  if (plan.skipped.noId) console.error(`⚠️ 缺 id 跳过的消息: ${plan.skipped.noId} 条(防 redis member 坍缩丢数据)`)

  const { getMessageStore, getSessionStore, getAliasStore } = await import('../lib/storage/index.mjs')
  const { getRedisClient, redisUrl, redisPrefix, __closeRedis } = await import('../lib/storage/redis/conn.mjs')
  let client
  try { client = await getRedisClient() } catch (e) { console.error(`✗ Redis 不可达(${redisUrl()}):${e?.message || e}`); process.exit(1) }
  console.error(`目标 namespace 前缀: ${redisPrefix()}`)

  // self 身份记录无高层「指定 beat_ts」写法(register/beat 强盖 fresh server-time)→ 直写键。
  // 形态匹配 register 的产物 {alias,session_id,ts,state,beat_ts:<数值>},供 readSelf/listFresh 读。
  const sessionStore = getSessionStore()
  const selfKey = (sid) => `${redisPrefix()}session:self:${sid}`
  const sessionPort = {
    getStatus: (sid) => sessionStore.getStatus(sid),
    setStatus: (sid, rec) => sessionStore.setStatus(sid, rec),
    readSelf: (sid) => sessionStore.readSelf(sid),
    writeSelfRaw: (sid, rec) => client.set(selfKey(sid), JSON.stringify(rec)),
  }
  const ports = { message: getMessageStore(), session: sessionPort, alias: getAliasStore() }
  console.error(opts.dryRun ? '【dry-run】只报不写' : '开始迁移…')
  const report = await applyPlan(plan, ports, opts.dryRun)
  console.log(JSON.stringify(report, null, 2))
  await __closeRedis()
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
if (isMain) main().catch((e) => { console.error(e); process.exit(1) })
