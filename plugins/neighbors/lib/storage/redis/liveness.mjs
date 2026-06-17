// common/lib/storage/redis/liveness.mjs
// LivenessStore 的 Redis 适配器（spec §6a：服务端 TIME 权威）。
//
// 寄生于 KV self 命名空间同一条记录：${prefix}kv:self:${sid}（JSON 字符串）。
// 故 KV `self` 与 Liveness 操作同一记录，与 FS 下二者共用 .self 记录一致。
//
// 时间权威（§6a）：所有时间取自 redis.call('TIME')（Redis 服务端时钟），绝不用
// Date.now()/客户端墙钟——这样跨机 beat 在「同一个时钟」上可比，无时钟偏移。
//   - beat_ts 存为「服务端 epoch-ms 数值」（非客户端 ISO 串）。这是与 FS 的有意分歧：
//     FS 单机单时钟用 ISO；Redis 跨机用服务端数值时间。契约只校验 freshness/listFresh
//     产出数值 age 且 beat_ts 存在，不断言 beat_ts 形态，故此分歧契约安全。
import { getRedisClient, redisPrefix } from './conn.mjs'

const keyOf = (sid) => `${redisPrefix()}kv:self:${sid}`
const scanPrefix = () => `${redisPrefix()}kv:self:`

// beat：GET → 无则 0（no-op，与 FS .self 未播种早退一致）；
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
// 否则 now（服务端 TIME，epoch-ms）- beat_ts，返回 age（ms）。
// now 与 beat_ts 同为服务端时间 → 单时钟，无偏移。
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
// 与 FS listFresh 对齐——使 gc 看得到 seed-then-crash 孤儿、用 ts 兜底回收（②）。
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

export function createRedisLivenessStore() {
  return {
    // beat：寄生 kv:self:sid；fields 合并 + 服务端 TIME 盖 beat_ts。记录缺失 no-op。
    async beat(sid, fields = {}) {
      const c = await getRedisClient()
      const argv = []
      for (const [f, v] of Object.entries(fields)) {
        argv.push(f, JSON.stringify(v))
      }
      await c.eval(BEAT_LUA, { keys: [keyOf(sid)], arguments: argv })
    },
    // register：原子建/覆盖记录 + 即时服务端 TIME beat_ts（无窗口；根因消除孤儿）。会话首登记/resume 刷新。
    async register(sid, fields = {}) {
      const c = await getRedisClient()
      const argv = []
      for (const [f, v] of Object.entries(fields)) {
        argv.push(f, JSON.stringify(v))
      }
      await c.eval(REGISTER_LUA, { keys: [keyOf(sid)], arguments: argv })
    },
    // freshness：服务端单时钟 age；-1（缺失/无 beat_ts）→ null。
    async freshness(sid) {
      const c = await getRedisClient()
      const r = await c.eval(FRESHNESS_LUA, { keys: [keyOf(sid)], arguments: [] })
      const age = Number(r)
      return age < 0 ? null : age
    },
    // listFresh：SCAN 收键 → 单 Lua 在一个服务端 TIME 快照下产出全部记录的 age。
    async listFresh() {
      const c = await getRedisClient()
      const prefix = scanPrefix()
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
  }
}
