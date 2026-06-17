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
