// scripts/migrate-fs-to-redis.mjs
// 一次性管理工具:把 FS 后端持久用户数据迁移到 Redis 后端。
// core 纯、后端无关(只用注入的 source/target 端口句柄,绝不调 getMessageStore() 单例);
// CLI 在 main() 设 env 后才动态 import 真适配器。设计:docs/superpowers/specs/2026-06-18-fs-to-redis-migration-design.md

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
