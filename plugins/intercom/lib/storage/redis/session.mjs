// common/lib/storage/redis/session.mjs
// SessionStore 的 Redis 适配器（storage-ports-refactor §1/§2.5/§2.6/§4/§5 R3）。
// 「会话级 per-sid scalar 状态」单一所有权：被 gcDeadSessions 清的 per-sid 记录全归本端口。
//   - self+liveness 合一记录 session:self:<sid>（原 kv:self:<sid>，含 alias/state/ts/beat_ts）：
//     专用服务端 TIME Lua（register/beat/freshness/listFresh）+ readSelf/purgeSelf。
//   - status session:status:<sid>（原 kv:status:<sid>）：经 kvbase（自有键 schema）。
//   - cont   session:cont:<sid>（原 kv:cont:<sid>）：经 kvbase（自有键 schema，incr 原子自增）。
//     三族键两段前缀两两不互含（self|status|cont）→ SCAN 物理隔离，self 枚举绝不串扫 status/cont。
//
// CRITICAL（§2.6 治③）：self+liveness 由本端口单一拥有（读/写/beat/删）。liveness 的服务端 TIME Lua
// 是 session:self:<sid> 这条记录的专用 register/beat —— 自 R2 前的 liveness.mjs **逐字搬入**，语义零变化、
// **仅把键名 `kv:self:`→`session:self:`**。它与 status/cont 的通用 kvbase 操作**物理隔离不同键**
// （session:self:<sid> vs session:status:<sid> / session:cont:<sid>），故通用 kvbase RMW **绝不碰** beat_ts 字段。
//
// 时间权威（§6a）：所有时间取自 redis.call('TIME')（Redis 服务端时钟），绝不用 Date.now()/客户端墙钟——
// 跨机 beat 在「同一个时钟」上可比，无时钟偏移。beat_ts 存为「服务端 epoch-ms 数值」（非 ISO 串）。
// 契约只校验 freshness/listFresh 产出数值 age 且 beat_ts 存在，不断言 beat_ts 形态。
import { getRedisClient, redisPrefix } from './conn.mjs'
import { createKvBase } from './kvbase.mjs'

// self+liveness 合一记录键 session:self:<sid>（原 kv:self:<sid>）。
// 关键：必须是 `session:self:` 两段前缀，**不能**用裸 `session:<sid>` —— 否则 self 的 SCAN glob `session:*`
// 会扫进同前缀段的 `session:status:<sid>`/`session:cont:<sid>` 兄弟键（status 记录还带 alias 字段 →
// 会被 listFresh 的 `r.alias ~= nil` 过滤器误纳为幻影 self 记录）。三族（self/status/cont）各用
// 互不前缀包含的两段键 → SCAN 物理隔离，彼此不串扫。
const selfKey = (sid) => `${redisPrefix()}session:self:${sid}`
const selfScanPrefix = () => `${redisPrefix()}session:self:`

// status/cont 各自键 schema（经 kvbase，物理隔离于 selfKey）。三族 SCAN 前缀两两不互含（self|status|cont）。
const statusKv = createKvBase({
  keyOf: ({ id }) => `${redisPrefix()}session:status:${id}`,
  scanPrefix: () => `${redisPrefix()}session:status:`,
})
const contKv = createKvBase({
  keyOf: ({ id }) => `${redisPrefix()}session:cont:${id}`,
  scanPrefix: () => `${redisPrefix()}session:cont:`,
})

// beat：GET → 无则 0（no-op，与 .self 未播种早退一致）；
// 有则 decode，逐字段以 cjson 解码后合并，beat_ts 盖为服务端 TIME（epoch-ms 数值），SET，返回 1。
// ARGV = [field1, valueJson1, field2, valueJson2, ...]
const BEAT_LUA = `
local v = redis.call('GET', KEYS[1])
if not v then return 0 end
local r = cjson.decode(v)
for i = 1, #ARGV, 2 do
  r[ARGV[i]] = cjson.decode(ARGV[i + 1])
end
local t = redis.call('TIME')
r.beat_ts = t[1] * 1000 + math.floor(t[2] / 1000)
redis.call('SET', KEYS[1], cjson.encode(r))
return 1
`

// register：单 EVAL 建/覆盖记录（逐字段 decode）+ 服务端 TIME 设 beat_ts → SET。**无「有记录无 beat_ts」窗口**
// （根因消除 seed-then-crash 孤儿）。与 beat 区别：beat 缺记录则 no-op；register 总建（含初始 beat）。
// ARGV = [field1, valueJson1, ...]。注：fields 恒非空（alias 等）→ cjson.encode 产出 object 非空表。
const REGISTER_LUA = `
local r = {}
for i = 1, #ARGV, 2 do
  r[ARGV[i]] = cjson.decode(ARGV[i + 1])
end
local t = redis.call('TIME')
r.beat_ts = t[1] * 1000 + math.floor(t[2] / 1000)
redis.call('SET', KEYS[1], cjson.encode(r))
return 1
`

// freshness：GET → 无则 -1；decode → 无 beat_ts 则 -1；
// 否则 now（服务端 TIME，epoch-ms）- beat_ts，返回 age（ms）。now 与 beat_ts 同为服务端时间 → 单时钟，无偏移。
const FRESHNESS_LUA = `
local v = redis.call('GET', KEYS[1])
if not v then return -1 end
local r = cjson.decode(v)
if not r.beat_ts then return -1 end
local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
return now - r.beat_ts
`

// listFresh：单 Lua 跑遍传入的全部 self 键（KEYS），TIME 只读一次（单服务端时间快照），
// 对每个键返回 {sid, alias, ts, beat_ts, ageMs} 的扁平五元组序列（含 seed ts，供 gc 对无-beat 记录兜底回收）：
//   [sid1, alias1, ts1, beat_ts1, age1, sid2, ...]
// 无 alias / 不可 decode 的记录跳过；**无 beat_ts 的记录仍纳入**（beat_ts/age 哨兵 -1→JS 映射 null），
// 使 gc 看得到 seed-then-crash 孤儿、用 ts 兜底回收（②）。
const LIST_FRESH_LUA = `
local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
local out = {}
for i = 1, #KEYS do
  local v = redis.call('GET', KEYS[i])
  if v then
    local ok, r = pcall(cjson.decode, v)
    if ok and r.alias ~= nil then
      out[#out + 1] = ARGV[i]
      out[#out + 1] = r.alias
      out[#out + 1] = r.ts or ''
      if r.beat_ts ~= nil then
        out[#out + 1] = r.beat_ts
        out[#out + 1] = now - r.beat_ts
      else
        out[#out + 1] = -1
        out[#out + 1] = -1
      end
    end
  end
end
return out
`

export function createRedisSessionStore() {
  return {
    // ── self+liveness 合一记录 session:self:<sid>（专用服务端 TIME Lua）。──
    // beat：fields 合并 + 服务端 TIME 盖 beat_ts。记录缺失 no-op。state ∈ active|waiting。
    async beat(sid, fields = {}) {
      const c = await getRedisClient()
      const argv = []
      for (const [f, v] of Object.entries(fields)) {
        argv.push(f, JSON.stringify(v))
      }
      await c.eval(BEAT_LUA, { keys: [selfKey(sid)], arguments: argv })
    },
    // register：原子建/覆盖记录 + 即时服务端 TIME beat_ts（无窗口；根因消除孤儿）。会话首登记/resume 刷新。
    async register(sid, fields = {}) {
      const c = await getRedisClient()
      const argv = []
      for (const [f, v] of Object.entries(fields)) {
        argv.push(f, JSON.stringify(v))
      }
      await c.eval(REGISTER_LUA, { keys: [selfKey(sid)], arguments: argv })
    },
    // freshness：服务端单时钟 age；-1（缺失/无 beat_ts）→ null。
    async freshness(sid) {
      const c = await getRedisClient()
      const r = await c.eval(FRESHNESS_LUA, { keys: [selfKey(sid)], arguments: [] })
      const age = Number(r)
      return age < 0 ? null : age
    },
    // readSelf：读 self+liveness 合一记录（原 KVStore.get({ns:'self'}）；缺失 → null。
    async readSelf(sid) {
      const c = await getRedisClient()
      const s = await c.get(selfKey(sid))
      return s ? JSON.parse(s) : null
    },
    // listSelf：枚举本 namespace 全部 self 记录（find-session 的 listSelves 用；原 KVStore.list('self')）。
    // 返回 [{ id: sid, obj: rec }]，跳过不可解析记录。
    async listSelf() {
      const c = await getRedisClient()
      const prefix = selfScanPrefix()
      const out = []
      for await (const fullKey of c.scanIterator({ MATCH: `${prefix}*`, COUNT: 200 })) {
        const s = await c.get(fullKey)
        if (!s) continue
        let obj
        try { obj = JSON.parse(s) } catch { continue }
        out.push({ id: fullKey.slice(prefix.length), obj })
      }
      return out
    },
    // listFresh：SCAN 收键 → 单 Lua 在一个服务端 TIME 快照下产出全部记录的 age。
    async listFresh() {
      const c = await getRedisClient()
      const prefix = selfScanPrefix()
      const keys = []
      const sids = []
      for await (const fullKey of c.scanIterator({ MATCH: `${prefix}*`, COUNT: 200 })) {
        keys.push(fullKey)
        sids.push(fullKey.slice(prefix.length))
      }
      if (keys.length === 0) return []
      const flat = await c.eval(LIST_FRESH_LUA, { keys, arguments: sids })
      const out = []
      for (let i = 0; i < flat.length; i += 5) {
        const beatRaw = Number(flat[i + 3])
        const ageRaw = Number(flat[i + 4])
        out.push({
          sid: flat[i],
          alias: flat[i + 1],
          ts: flat[i + 2] || null,
          beat_ts: beatRaw === -1 ? null : beatRaw,
          ageMs: ageRaw === -1 ? null : ageRaw,
        })
      }
      return out
    },
    // purgeSelf：删 self+liveness 合一记录（gcDeadSessions 的清理哨兵——最后删）。幂等。
    async purgeSelf(sid) {
      const c = await getRedisClient()
      await c.del(selfKey(sid))
    },

    // ── status session:status:<sid>（经 kvbase；按 sid keyed，记录内嵌 alias 作展示名）。──
    async setStatus(sid, rec) {
      await statusKv.put({ id: sid }, rec)
    },
    async getStatus(sid) {
      return statusKv.get({ id: sid })
    },
    async deleteStatus(sid) {
      await statusKv.delete({ id: sid })
    },

    // ── cont session:cont:<sid>（经 kvbase；incr 原子自增，§5.3 消除丢更）。──
    async readChain(sid) {
      return (await contKv.get({ id: sid }))?.chain ?? 0
    },
    async bumpChain(sid) {
      return contKv.incr({ id: sid }, 'chain')
    },
    async resetChain(sid) {
      return contKv.put({ id: sid }, { chain: 0 })
    },
    async deleteChain(sid) {
      await contKv.delete({ id: sid })
    },
  }
}
