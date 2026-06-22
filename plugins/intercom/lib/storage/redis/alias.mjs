// common/lib/storage/redis/alias.mjs
// AliasStore 的 Redis 适配器（storage-ports-refactor §1/§2.5/§4/§5 R3）。
// 「别名认领（寻址 claim 状态机）」独立端口：键 alias:<alias>（原 kv:alias:<alias>，仅去 `kv:` 前缀）。
// 由独立 gcAliasClaims（lease casDelete）清、keyed by alias —— 与 SessionStore（per-sid、gcDeadSessions 清）
// 物理分离（§2.5 两个 gc 函数 = 两端口边界硬证据）。
//
// 本端口只提供**原语**（createIfAbsent NX / get / casDelete lease 守卫 / list）。
// **业务判定**（reclaimable/aliveState、grace、自愈回收 retry 循环）留域层 alias-claim.mjs，AliasStore 不含。
import { createKvBase } from './kvbase.mjs'
import { redisPrefix } from './conn.mjs'

// 键 schema：alias:<alias>（经 kvbase，自有键 schema，去 `kv:` 前缀）。
const aliasKv = createKvBase({
  keyOf: ({ id }) => `${redisPrefix()}alias:${id}`,
  scanPrefix: () => `${redisPrefix()}alias:`,
})

export function createRedisAliasStore() {
  return {
    // 原子「缺失即建」认领：SET alias JSON NX。首建→true；已存在→false（跨进程/跨机互斥）。
    async claim(alias, rec) {
      return aliasKv.createIfAbsent({ id: alias }, rec)
    },
    // 读认领记录（原语；sidForAlias / reclaimable 判定的底层读）。缺失 → null。
    async read(alias) {
      return aliasKv.get({ id: alias })
    },
    // 别名 → 当前持有者 sid（寻址逆查）。未认领 → null。
    async sidForAlias(alias) {
      if (!alias) return null
      const cur = await aliasKv.get({ id: alias })
      return cur?.sid ?? null
    },
    // CAS 释放：lease 守卫条件删（仅 lease 匹配才删）。缺失/不符 → no-op（false）。
    async release(alias, lease) {
      return aliasKv.casDelete({ id: alias }, 'lease', lease)
    },
    // 枚举全部认领记录（gcAliasClaims 用）。返回 [{ id: alias, obj: rec }]。
    async listClaims() {
      return aliasKv.list()
    },
  }
}
