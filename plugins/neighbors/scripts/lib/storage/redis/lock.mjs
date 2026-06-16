// common/lib/storage/redis/lock.mjs
// LockStore 的 Redis 适配器（端口原语；不含跨进程双发/verify-min 域逻辑，那是 P6）。
// 每个锁存为单个 JSON 字符串：${prefix}lock:${id}。
// tryCreate 用 SET NX；remove/steal 的 lease 守卫用单条 Lua EVAL（GET→cjson 比对 lease→DEL）。
// 与 FS LockStore 语义逐条对齐（lock-contract 是仲裁者）。
import { getRedisClient, redisPrefix } from './conn.mjs'

const ID_RE = /^[A-Za-z0-9_-]+$/ // 防 id 含异常字符（与 FS lockPath 守卫对齐）
function keyOf(id) {
  if (!ID_RE.test(id)) throw new Error(`非法 lockId：${id}`)
  return `${redisPrefix()}lock:${id}`
}
const scanPrefix = () => `${redisPrefix()}lock:`

// remove：GET→无则 0（no-op）；有则 decode，若指定了 lease（ARGV[1]='1'）且 rec.lease≠lease 则 0；
// 否则 DEL 返回 1。lease nullish（ARGV[1]='' ）→ 无条件删。
// 与 FS remove 对齐：缺失时早退（不删，no-op）。
const REMOVE_LUA = `
local v = redis.call('GET', KEYS[1])
if not v then return 0 end
local r = cjson.decode(v)
if ARGV[1] ~= '' and r.lease ~= ARGV[2] then return 0 end
redis.call('DEL', KEYS[1])
return 1
`

// steal：GET→若有则 decode，指定了 lease 且 rec.lease≠lease 则 0（防 ABA，仅删观测到的那代）；
// 否则 DEL 返回 1。注意缺失时不早退——落到 DEL（对不存在 id 是 no-op，幂等）。
// 与 FS steal 对齐：remove 缺失早退、steal 缺失贯穿至 DEL 的非对称由此保留。
const STEAL_LUA = `
local v = redis.call('GET', KEYS[1])
if v then
  local r = cjson.decode(v)
  if ARGV[1] ~= '' and r.lease ~= ARGV[2] then return 0 end
end
redis.call('DEL', KEYS[1])
return 1
`

export function createRedisLockStore() {
  return {
    // SET key JSON NX：首建返回 'OK'→true；已存在返回 null→false。
    async tryCreate(id, rec) {
      const c = await getRedisClient()
      const r = await c.set(keyOf(id), JSON.stringify(rec), { NX: true })
      return r === 'OK'
    },
    async read(id) {
      const c = await getRedisClient()
      const s = await c.get(keyOf(id))
      return s ? JSON.parse(s) : null
    },
    // SCAN ${prefix}lock:*，逐键 GET+parse，返回 [{id, ...rec}]；跳过不可解析，永不抛。
    async list() {
      const c = await getRedisClient()
      const prefix = scanPrefix()
      const out = []
      for await (const fullKey of c.scanIterator({ MATCH: `${prefix}*`, COUNT: 200 })) {
        const s = await c.get(fullKey)
        if (!s) continue
        let rec
        try { rec = JSON.parse(s) } catch { continue }
        out.push({ id: fullKey.slice(prefix.length), ...rec })
      }
      return out
    },
    // lease 守卫删除：lease nullish → 强删；否则仅当 rec.lease 匹配才删（非持有者不可释放）。
    async remove(id, lease) {
      const c = await getRedisClient()
      const hasLease = lease != null
      await c.eval(REMOVE_LUA, {
        keys: [keyOf(id)],
        arguments: [hasLease ? '1' : '', hasLease ? String(lease) : ''],
      })
    },
    // ABA 安全 + 幂等 ensure-gone：观测到的那代 lease 匹配（或缺失/lease nullish）才删。
    async steal(id, lease) {
      const c = await getRedisClient()
      const hasLease = lease != null
      await c.eval(STEAL_LUA, {
        keys: [keyOf(id)],
        arguments: [hasLease ? '1' : '', hasLease ? String(lease) : ''],
      })
    },
  }
}
