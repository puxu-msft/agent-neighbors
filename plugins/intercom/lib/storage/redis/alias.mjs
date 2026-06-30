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
// ── takeover：版本族谱（=审计/历史）+ 重申不涨版（spec docs/archive/specs/2026-06-25-alias-takeover-design.md）──
// 每个别名一条**独立 append-only 历史键** `<prefix>aliases:hist:<name>`（LIST），记 `{version, sid, ts, by}`，
// 在 claim/preempt 的**同一 EVAL 内** RPUSH（原子，单节点 Redis）+ LTRIM 200 封顶。`by`=发起者 sid（claim 默认=自己，
// preempt/takeover=发起者，由服务器注入、绝不信模型）。族谱**持久**：不随别名/会话 GC 删（占空间小、作 provenance）。
// reaffirm（重申不涨版）：resume 时校验「字段仍属自己且 version 未变」→ 仅刷 claimed_ts、**不 version++、不写族谱**
//（与 preempt 的 version++ 刻意相反；防 resume 污染审计 + TOCTOU 偷回——expected 由调用方传自己的 names 快照）。
//
// 本端口只提供**原语**（claimIfAbsent / read HGET / preempt EVAL / reaffirm EVAL / releaseIfVersion EVAL /
// listClaims HGETALL / listHistory LRANGE）。**业务判定**（reclaimability、aliveStateBySid、grace、谓词、自愈 retry）
// 留域层 alias-claim.mjs / takeover.mjs，AliasStore 不含。
import { getRedisClient, redisPrefix } from './conn.mjs'

// 单 HASH 键 `<prefix>aliases`：所有别名注册收口于此（field=别名名）。
const aliasesKey = () => `${redisPrefix()}aliases`
// 每别名一条独立历史 LIST 键 `<prefix>aliases:hist:<name>`（append-only 族谱；与 aliases HASH 物理分离，
// 不进 aliases SCAN）。单节点 Redis → 与 aliases 多键原子 EVAL 直接可行（无 Cluster CROSSSLOT 顾虑）。
const histKey = (name) => `${redisPrefix()}aliases:hist:${name}`
const HIST_CAP = 200 // LTRIM 防单名族谱无界刷顶（spec §3.3）。

// claim（缺失即建 + 族谱根）：HSETNX field=<json version:1> → 成功(1)则同 EVAL RPUSH 族谱根 + LTRIM；
// 字段已存在则返 0、不写族谱。原子（单节点）。ARGV = [field, sid, claimed_ts, by]。
const CLAIM_LUA = `
local r = redis.call('HSETNX', KEYS[1], ARGV[1], cjson.encode({ version = 1, sid = ARGV[2], claimed_ts = ARGV[3] }))
if r == 1 then
  redis.call('RPUSH', KEYS[2], cjson.encode({ version = 1, sid = ARGV[2], ts = ARGV[3], by = ARGV[4] }))
  redis.call('LTRIM', KEYS[2], -${HIST_CAP}, -1)
end
return r
`

// preempt（version 守卫的抢占——「偷别名」的原子落地）+ 族谱：HGET field → 仅当存在且 version===expectedVersion
// 才 HSET version+1 的新记录 + RPUSH 族谱条目 + LTRIM，返回新 version；否则返失败哨兵 -1。单 EVAL 强原子（含两键），
// 防并发双抢（两抢占者只一个的 expectedVersion 命中）+ 族谱条目与 version bump 同原子（绝不丢条目）。
// KEYS = [aliasesKey, histKey(name)]；ARGV = [field, expectedVersion, sid, claimed_ts, by]。
const PREEMPT_LUA = `
local s = redis.call('HGET', KEYS[1], ARGV[1])
if not s then return -1 end
local ok, o = pcall(cjson.decode, s)
if not ok then return -1 end
if tostring(o.version) ~= ARGV[2] then return -1 end
local nv = tonumber(ARGV[2]) + 1
redis.call('HSET', KEYS[1], ARGV[1], cjson.encode({ version = nv, sid = ARGV[3], claimed_ts = ARGV[4] }))
redis.call('RPUSH', KEYS[2], cjson.encode({ version = nv, sid = ARGV[3], ts = ARGV[4], by = ARGV[5] }))
redis.call('LTRIM', KEYS[2], -${HIST_CAP}, -1)
return nv
`

// reaffirm（重申不涨版，resume 用）：HGET field → 仅当存在 ∧ version===expectedVersion ∧ sid===自己 →
// 仅刷 claimed_ts（version 不变、不写族谱），返回 version；否则（缺失/被夺/version 不符）返 -1。单键、单 EVAL。
// 与 preempt 的语义差：不 version++、不 RPUSH——resume 重申不是「获取事件」，不应污染族谱、不应涨版。
// ARGV = [field, expectedVersion, sid, claimed_ts]。
const REAFFIRM_LUA = `
local s = redis.call('HGET', KEYS[1], ARGV[1])
if not s then return -1 end
local ok, o = pcall(cjson.decode, s)
if not ok then return -1 end
if tostring(o.version) ~= ARGV[2] then return -1 end
if tostring(o.sid) ~= ARGV[3] then return -1 end
redis.call('HSET', KEYS[1], ARGV[1], cjson.encode({ version = o.version, sid = ARGV[3], claimed_ts = ARGV[4] }))
return tonumber(o.version)
`

// releaseIfVersion（version 守卫的删除）：HGET field → 仅当其 version === expectedVersion 才 HDEL field，
// 返回 1；否则（缺失/被新版本占用 → version 不符）no-op 返回 0。防「抢占后字段已是新 version → 误删新版本」。
// 注：族谱**不删**（持久 provenance，spec §3.3）——release 只释放当前持有，历史保留。ARGV = [field, expectedVersion]。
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
    // 原子「缺失即建」认领 + 族谱根：HSETNX aliases name <json version:1>，成功则同 EVAL RPUSH 族谱根。
    // 首建→true；字段已存在→false（跨进程/跨机互斥）。`by` 缺省=sid（系统分配/自认领，发起者即自己）。
    async claimIfAbsent(name, { sid, claimed_ts, by }) {
      const c = await getRedisClient()
      const r = await c.eval(CLAIM_LUA, {
        keys: [aliasesKey(), histKey(name)],
        arguments: [name, sid, claimed_ts, by ?? sid],
      })
      return Number(r) === 1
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
    // version 守卫的抢占（「偷别名」）+ 族谱：仅当字段存在且 version===expectedVersion 才落 version+1 的新记录
    // 并 RPUSH 族谱条目，返回新 version；否则 null。单 EVAL 原子（两键），防并发双抢、族谱与 bump 同原子。
    // `by` 缺省=sid（发起者；takeover 显式传发起者 sid）。
    async preempt(name, expectedVersion, { sid, claimed_ts, by }) {
      const c = await getRedisClient()
      const r = await c.eval(PREEMPT_LUA, {
        keys: [aliasesKey(), histKey(name)],
        arguments: [name, String(expectedVersion), sid, claimed_ts, by ?? sid],
      })
      const nv = Number(r)
      return nv === -1 ? null : nv
    },
    // 重申不涨版（resume）：仅当字段存在 ∧ version===expectedVersion ∧ sid===自己 → 刷 claimed_ts（不涨版、
    // 不写族谱），返回 version；否则 null（被夺/缺失/version 不符 → 调用方剔除该名）。单 EVAL 原子。
    async reaffirm(name, expectedVersion, { sid, claimed_ts }) {
      const c = await getRedisClient()
      const r = await c.eval(REAFFIRM_LUA, {
        keys: [aliasesKey()],
        arguments: [name, String(expectedVersion), sid, claimed_ts],
      })
      const v = Number(r)
      return v === -1 ? null : v
    },
    // version 守卫的删除（取代旧 release(alias, lease)）：仅当字段 version===expectedVersion 才 HDEL，
    // 返回是否删除。被新版本占用（抢占后 version 已变）则 no-op，绝不误删。缺失/不符 → false。族谱不删（持久）。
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
    // 别名族谱（审计/「谁何时持过该名」）：LRANGE hist 全量 → [{version, sid, ts, by}, ...]（旧→新）。
    // 持久、不随别名 GC 删（spec §3.3）。供 query 审计 / 接管后定位老 sid 读旧消息（query(as=old_sid)）。
    // 经 eval(LRANGE) 读：运行时无关（Bun 原生客户端无 lRange，但两 runtime 都支持 eval，与本端口其余原语同源）。
    async listHistory(name) {
      const c = await getRedisClient()
      const arr = await c.eval(`return redis.call('LRANGE', KEYS[1], 0, -1)`, {
        keys: [histKey(name)],
        arguments: [],
      })
      const out = []
      for (const s of arr ?? []) {
        try { out.push(JSON.parse(s)) } catch { continue }
      }
      return out
    },
  }
}
