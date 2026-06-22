// common/lib/storage/redis/kvbase.mjs
// kvbase —— 单 JSON 记录的 scalar RMW 内部基座。每条记录存为单个 JSON 字符串。
// 默认键 schema：${prefix}kv:${ns}:${id}（{ns,id} 入参）；域 store 可经 createKvBase({ keyOf, scanPrefix })
// 注入自有键 schema（如 SessionStore 的 `session:status:<id>`、AliasStore 的 `alias:<id>`），把 id 直接当键尾段。
// RMW 操作（patch/casNumber/incr）用 Lua EVAL 保证跨进程原子性。
// 适配器对象同步构造（不持有 client）；每个方法内部 await getRedisClient()，连接按需懒建。
// 内部基座（不出现在 index.mjs 的 get*Store 工厂；R3 后由 SessionStore/AliasStore/RoomStore 复用）。
import { getRedisClient, redisPrefix } from './conn.mjs'

// 默认键 schema：{ns,id} → ${prefix}kv:${ns}:${id}。scanPrefix(ns) 给 list 的前缀；其 slice 截断长度须与 keyOf 一致。
const defaultKeyOf = ({ ns, id }) => `${redisPrefix()}kv:${ns}:${id}`
const defaultScanPrefix = (ns) => `${redisPrefix()}kv:${ns}:`

// patch：GET → decode（或 {}）→ 逐字段以 JSON 解码后写入 → SET。原子。
// ARGV = [field1, valueJson1, field2, valueJson2, ...]
const PATCH_LUA = `
local s = redis.call('GET', KEYS[1])
local o = {}
if s then o = cjson.decode(s) end
for i = 1, #ARGV, 2 do
  o[ARGV[i]] = cjson.decode(ARGV[i + 1])
end
redis.call('SET', KEYS[1], cjson.encode(o))
return 1
`

// casNumber：GET → decode → 比较 o[field]（以 cjson 重编码）与 expectJson 是否相等 →
// 相等则 set field=nextJson 并 SET，返回 1；否则返回 0。原子。
// 缺失字段编码为 'null'（与 JS (o[field] ?? null) 语义对齐）。
const CAS_LUA = `
local s = redis.call('GET', KEYS[1])
local o = {}
if s then o = cjson.decode(s) end
local cur = 'null'
if o[ARGV[1]] ~= nil then cur = cjson.encode(o[ARGV[1]]) end
if cur == ARGV[2] then
  o[ARGV[1]] = cjson.decode(ARGV[3])
  redis.call('SET', KEYS[1], cjson.encode(o))
  return 1
end
return 0
`

// incr：GET → decode → o[field] = (数值 or 0) + 1 → SET → 返回新值。原子。
const INCR_LUA = `
local s = redis.call('GET', KEYS[1])
local o = {}
if s then o = cjson.decode(s) end
local n = 0
if type(o[ARGV[1]]) == 'number' then n = o[ARGV[1]] end
n = n + 1
o[ARGV[1]] = n
redis.call('SET', KEYS[1], cjson.encode(o))
return n
`

// casDelete：GET → 无则 0（缺失早退,非贯穿 DEL）→ decode → 比较 o[field]（cjson 重编码）与 expectJson →
// 相等则 DEL 返回 1,否则 0。单段 EVAL 原子（Redis 单线程,强原子,无 read-then-delete 窗口）。
const CASDELETE_LUA = `
local v = redis.call('GET', KEYS[1])
if not v then return 0 end
local o = cjson.decode(v)
local cur = 'null'
if o[ARGV[1]] ~= nil then cur = cjson.encode(o[ARGV[1]]) end
if cur == ARGV[2] then
  redis.call('DEL', KEYS[1])
  return 1
end
return 0
`

// createKvBase({ keyOf, scanPrefix }?)：默认 `kv:<ns>:<id>` schema；域 store 注入自有键 schema 复用同一套 RMW 原语。
// keyOf({ns,id})→ 完整 redis 键；scanPrefix(ns)→ list 扫描前缀（其长度须与 keyOf 产出的键尾段切点一致）。
export function createKvBase({ keyOf = defaultKeyOf, scanPrefix = defaultScanPrefix } = {}) {
  return {
    async get(key) {
      const c = await getRedisClient()
      const s = await c.get(keyOf(key))
      return s ? JSON.parse(s) : null
    },
    async put(key, obj) {
      const c = await getRedisClient()
      await c.set(keyOf(key), JSON.stringify(obj))
    },
    async delete(key) {
      const c = await getRedisClient()
      await c.del(keyOf(key))
    },
    // 原子「缺失即建」：SET key JSON NX。首建 'OK'→true；已存在 null→false。跨进程/跨机互斥。
    async createIfAbsent(key, rec) {
      const c = await getRedisClient()
      const r = await c.set(keyOf(key), JSON.stringify(rec), { NX: true })
      return r === 'OK'
    },
    // CAS 删除（字段守卫）：缺失→false 早退；rec[field]≠expect→false；匹配→DEL 返回 true。单段 Lua 强原子。
    async casDelete(key, field, expect) {
      const c = await getRedisClient()
      const r = await c.eval(CASDELETE_LUA, { keys: [keyOf(key)], arguments: [field, JSON.stringify(expect ?? null)] })
      return Number(r) === 1
    },
    async patch(key, fields) {
      const c = await getRedisClient()
      const argv = []
      for (const [f, v] of Object.entries(fields)) {
        argv.push(f, JSON.stringify(v))
      }
      await c.eval(PATCH_LUA, { keys: [keyOf(key)], arguments: argv })
    },
    async casNumber(key, field, expect, next) {
      const c = await getRedisClient()
      const r = await c.eval(CAS_LUA, {
        keys: [keyOf(key)],
        arguments: [field, JSON.stringify(expect ?? null), JSON.stringify(next)],
      })
      return Number(r) === 1
    },
    async incr(key, field) {
      const c = await getRedisClient()
      const r = await c.eval(INCR_LUA, { keys: [keyOf(key)], arguments: [field] })
      return Number(r)
    },
    async list(ns) {
      const c = await getRedisClient()
      const prefix = scanPrefix(ns)
      const out = []
      for await (const fullKey of c.scanIterator({ MATCH: `${prefix}*`, COUNT: 200 })) {
        const s = await c.get(fullKey)
        if (!s) continue
        let obj
        try { obj = JSON.parse(s) } catch { continue } // 跳过不可解析
        out.push({ id: fullKey.slice(prefix.length), obj })
      }
      return out
    },
  }
}
