// lib/storage/redis/alias.mjs
// AliasStore 的 Redis 适配器（存活重构阶段4：别名键统一进一个带版本号的 HASH）。
// 「别名注册表」单一所有权：单 HASH 键 `<prefix>aliases`，**field=别名名 → value=JSON `{ version, sid, claimed_ts }`**。
// 一名一字段 ＝ 天然「同名只一个活跃版本」不变量（HASH field 唯一）。由 gcAliasClaims（HGETALL + version 守卫 HDEL）
// 清孤儿 —— 与 SessionStore（per-sid、gcDeadSessions 清）物理分离（两个 gc 函数 = 两端口边界硬证据）。
//
// ── version 取代随机 lease 做 CAS 守卫（阶段4，best-solution：删掉 uuid lease）──
// 旧版一别名一个 Redis 键 `alias:<别名>`，值含随机 uuid lease，作 release/casDelete 的守卫。HASH 化后改用
// **单调递增的 version**：claim 落 version=1；偷别名（preempt）落 version=expected+1；释放（releaseIfVersion）
// 仅当字段 version 仍等于读到的值才删。version 守卫挡住「抢占后误删新版本」「并发双抢」，无需随机 lease。
//
// 本端口只提供**原语**（claimIfAbsent HSETNX / read HGET / preempt EVAL / releaseIfVersion EVAL / listClaims HGETALL）。
// **业务判定**（reclaimability、aliveStateBySid、grace、自愈 retry 循环）留域层 alias-claim.mjs，AliasStore 不含。
import { getRedisClient, redisPrefix } from './conn.mjs'

// 单 HASH 键 `<prefix>aliases`：所有别名注册收口于此（field=别名名）。
const aliasesKey = () => `${redisPrefix()}aliases`

// preempt（version 守卫的抢占——「偷别名」的原子落地）：HGET field → 仅当存在且其 version === expectedVersion
// 才 HSET field=<json with version: expectedVersion+1, sid, claimed_ts>，返回新 version；否则（缺失/被他人改过/
// 已抢占 → version 不符）返回失败哨兵 -1。单 EVAL 强原子，防并发双抢（两抢占者只一个的 expectedVersion 命中）。
// ARGV = [field, expectedVersion, sid, claimed_ts]。
const PREEMPT_LUA = `
local s = redis.call('HGET', KEYS[1], ARGV[1])
if not s then return -1 end
local ok, o = pcall(cjson.decode, s)
if not ok then return -1 end
if tostring(o.version) ~= ARGV[2] then return -1 end
local nv = tonumber(ARGV[2]) + 1
local rec = cjson.encode({ version = nv, sid = ARGV[3], claimed_ts = ARGV[4] })
redis.call('HSET', KEYS[1], ARGV[1], rec)
return nv
`

// releaseIfVersion（version 守卫的删除）：HGET field → 仅当其 version === expectedVersion 才 HDEL field，
// 返回 1；否则（缺失/被新版本占用 → version 不符）no-op 返回 0。防「抢占后字段已是新 version → 误删新版本」。
// ARGV = [field, expectedVersion]。
const RELEASE_LUA = `
local s = redis.call('HGET', KEYS[1], ARGV[1])
if not s then return 0 end
local ok, o = pcall(cjson.decode, s)
if not ok then return 0 end
if tostring(o.version) ~= ARGV[2] then return 0 end
redis.call('HDEL', KEYS[1], ARGV[1])
return 1
`

export function createRedisAliasStore() {
  return {
    // 原子「缺失即建」认领：HSETNX aliases name <json with version:1>。首建→true；字段已存在→false
    // （跨进程/跨机互斥）。{ sid, claimed_ts } 由调用方给，version 恒为 1（新认领的初代）。
    async claimIfAbsent(name, { sid, claimed_ts }) {
      const c = await getRedisClient()
      const rec = JSON.stringify({ version: 1, sid, claimed_ts })
      const r = await c.hSetNX(aliasesKey(), name, rec)
      return r === true || r === 1
    },
    // 读注册字段（原语；sidForAlias / reclaimable 判定的底层读）。缺失 → null。
    // 返回 { version, sid, claimed_ts }。
    async read(name) {
      if (!name) return null
      const c = await getRedisClient()
      const s = await c.hGet(aliasesKey(), name)
      if (s == null) return null
      try { return JSON.parse(s) } catch { return null }
    },
    // 别名 → 当前持有者 sid（寻址逆查）。未认领 → null。
    async sidForAlias(name) {
      const cur = await this.read(name)
      return cur?.sid ?? null
    },
    // version 守卫的抢占（「偷别名」）：仅当字段存在且 version===expectedVersion 才落 version+1 的新记录，
    // 返回新 version；否则 null（被他人改过/已抢占/缺失 → 重试循环）。单 EVAL 原子，防并发双抢。
    async preempt(name, expectedVersion, { sid, claimed_ts }) {
      const c = await getRedisClient()
      const r = await c.eval(PREEMPT_LUA, {
        keys: [aliasesKey()],
        arguments: [name, String(expectedVersion), sid, claimed_ts],
      })
      const nv = Number(r)
      return nv === -1 ? null : nv
    },
    // version 守卫的删除（取代旧 release(alias, lease)）：仅当字段 version===expectedVersion 才 HDEL，
    // 返回是否删除。被新版本占用（抢占后 version 已变）则 no-op，绝不误删。缺失/不符 → false。
    async releaseIfVersion(name, expectedVersion) {
      const c = await getRedisClient()
      const r = await c.eval(RELEASE_LUA, {
        keys: [aliasesKey()],
        arguments: [name, String(expectedVersion)],
      })
      return Number(r) === 1
    },
    // 枚举全部注册字段（gcAliasClaims 用）。HGETALL aliases → [{ alias, version, sid, claimed_ts }, ...]。
    // 跳过不可解析字段（防畸形值崩 GC）。
    async listClaims() {
      const c = await getRedisClient()
      const map = await c.hGetAll(aliasesKey())
      const out = []
      for (const [alias, s] of Object.entries(map ?? {})) {
        let rec
        try { rec = JSON.parse(s) } catch { continue }
        out.push({ alias, version: rec.version, sid: rec.sid, claimed_ts: rec.claimed_ts })
      }
      return out
    },
  }
}
