// scripts/migrate-fs-to-redis.mjs
// 一次性管理工具:把 FS 后端持久用户数据迁移到 Redis 后端。
// core 纯、后端无关(只用注入的 source/target 端口句柄,绝不调 getMessageStore() 单例);
// CLI 在 main() 设 env 后才动态 import 真适配器。设计:docs/superpowers/specs/2026-06-18-fs-to-redis-migration-design.md

import { kvKey } from '../lib/storage/keys.mjs'
import { aliveStateFromRec } from '../lib/sessions.mjs'

// ULID 定长 26 字符,字典序==时间序。
const byUlidIdAsc = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)

// 广播:目标已有 id 跳过;其余按 ULID 升序 publish(_order 由 Redis 重铸为递增 seq,正确——跨后端 ULID 串无法作数值 score)。
export async function migrateBroadcast(source, target, dryRun) {
  const ch = { kind: 'broadcast' }
  const existing = new Set((await target.message.list(ch)).map((m) => m.id))
  const src = (await source.message.list(ch)).slice().sort(byUlidIdAsc)
  let migrated = 0, skipped = 0
  for (const msg of src) {
    if (existing.has(msg.id)) { skipped++; continue }
    if (!dryRun) await target.message.publish(ch, msg)
    migrated++
  }
  return { migrated, skipped }
}

// 信箱:每别名 new∪cur 按 id 去重(cur 胜=已认领/已读),合并后按 ULID 升序各归箱 publish。
// cur 直接 publish 保 claimed_ts(PUBLISH_LUA 只覆盖 _order);_order 重铸——游标全部重建、gcInboxCur 按 claimed_ts 回收,无害。
export async function migrateInbox(source, target, dryRun) {
  const aliases = await source.message.listInboxAliases()
  let nMig = 0, nSkip = 0, cMig = 0, cSkip = 0
  for (const alias of aliases) {
    const cur = await source.message.list({ kind: 'inbox', alias, box: 'cur' })
    let neu = await source.message.list({ kind: 'inbox', alias, box: 'new' })
    const curIds = new Set(cur.map((m) => m.id))
    neu = neu.filter((m) => !curIds.has(m.id)) // new∩cur 崩溃残留:已认领 → cur 胜,丢 new 副本
    const existCur = new Set((await target.message.list({ kind: 'inbox', alias, box: 'cur' })).map((m) => m.id))
    const existNew = new Set((await target.message.list({ kind: 'inbox', alias, box: 'new' })).map((m) => m.id))
    const merged = [
      ...cur.map((m) => ({ m, box: 'cur' })),
      ...neu.map((m) => ({ m, box: 'new' })),
    ].sort((a, b) => byUlidIdAsc(a.m, b.m))
    for (const { m, box } of merged) {
      const exist = box === 'cur' ? existCur : existNew
      if (exist.has(m.id)) { box === 'cur' ? cSkip++ : nSkip++; continue }
      if (!dryRun) await target.message.publish({ kind: 'inbox', alias, box }, m)
      box === 'cur' ? cMig++ : nMig++
    }
  }
  return { aliases: aliases.length, new: { migrated: nMig, skipped: nSkip }, cur: { migrated: cMig, skipped: cSkip } }
}

// status:createIfAbsent 天然幂等(已存返 false 跳过);ts 随整对象写入不丢。语义=已有同别名则保留目标值。
export async function migrateStatus(source, target, dryRun) {
  let migrated = 0, skipped = 0
  for (const { id: alias, obj } of await source.kv.list('status')) {
    let wrote
    if (dryRun) wrote = !(await target.kv.get(kvKey('status', alias)))      // 注意 await
    else wrote = await target.kv.createIfAbsent(kvKey('status', alias), obj) // 注意 await
    wrote ? migrated++ : skipped++
  }
  return { migrated, skipped }
}

// 编排:广播 → 信箱 → status,逐段 log,返回结构化 report。
export async function migrateFsToRedis({ source, target, dryRun = false, log = () => {} }) {
  const broadcast = await migrateBroadcast(source, target, dryRun)
  log(`广播: +${broadcast.migrated} ~${broadcast.skipped}`)
  const inbox = await migrateInbox(source, target, dryRun)
  log(`信箱(${inbox.aliases} 别名): new +${inbox.new.migrated} ~${inbox.new.skipped} / cur +${inbox.cur.migrated} ~${inbox.cur.skipped}`)
  const status = await migrateStatus(source, target, dryRun)
  log(`status: +${status.migrated} ~${status.skipped}`)
  return { broadcast, inbox, status, dryRun }
}

// ── CLI ───────────────────────────────────────────────────────────────────
export function parseArgs(argv) {
  const o = { dryRun: false, force: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--dry-run') o.dryRun = true
    else if (a === '--force') o.force = true
    else if (a === '--to') o.to = argv[++i]
    else if (a === '--namespace') o.namespace = argv[++i]
    else if (a === '--from') o.from = argv[++i]
    else if (a.startsWith('--to=')) o.to = a.slice(5)
    else if (a.startsWith('--namespace=')) o.namespace = a.slice(12)
    else if (a.startsWith('--from=')) o.from = a.slice(7)
  }
  return o
}

// 设 env 必须在动态 import 任何 storage 模块之前(conn 惰性读 env、缓存 client/repoKey)。
export function applyEnv(o) {
  if (!o.to) throw new Error('--to <redis-url> 必填(目标 Redis,吃 redis:// / rediss:// scheme)')
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = o.to
  if (o.namespace) process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE = o.namespace
  if (o.from) process.env.NEIGHBORS_DIR = o.from
}

// quiescent 判活:对源 listFresh 记录套 aliveStateFromRec(新鲜度 + 本机 PID),留 != DEAD 者。
// 绕开 getLivenessStore()/onlineAliases() 单例——main() 此时 env 已指向 Redis 目标,单例会误查目标库。
export function liveSessionsFrom(recs, aliveSids, deadLocalSids) {
  return recs.filter((r) => aliveStateFromRec(r, aliveSids, deadLocalSids) !== 'DEAD')
}
