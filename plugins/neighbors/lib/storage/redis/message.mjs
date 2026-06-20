// common/lib/storage/redis/message.mjs
// MessageStore 的 Redis 适配器（spec §4.1 / §5.4）。
//
// 排序令牌 = 全局 INCR seq（到达/因果全序），区别于 FS 的 msg.id。生产路径下
// send-core 在 publish 时铸造单调 ULID，故 id 序 == seq 序；契约只断言「单调 publish 保序
// + _order 严格递增」这一共享语义，不依赖令牌形态。
//
// 每个 channel 用两个键：
//   <base>:z  ZSET，score=seq，member=id（按 seq 给出 id 全序）
//   <base>:h  HASH，field=id，value=JSON({...msg, _order:seq})（消息体 + 令牌）
// 信箱 base 按 sid keyed（msg:inbox:<sid>:<box>，§2.1/§6——别名可回收复用、sid 才是稳定身份）。
// 全局 seq 计数器：${prefix}msg:seq（INCR）。
//
// 原子性：publish / claim 各用单条 Lua EVAL（intra-port 单 Lua，不违反 §5.5 的 cross-port 约束）。
import { getRedisClient, redisPrefix } from './conn.mjs'

const ID_RE = /^[A-Za-z0-9_-]+$/ // 防 id 含异常字符（与 FS 对齐）

// channel → 键基址。inbox 形如 msg:inbox:<sid>:<box>（按 sid keyed，§2.1/§6——
// 别名会被回收复用、非稳定身份，sid 才是会话稳定 id）；broadcast 为 msg:broadcast。
function baseOf(channel) {
  const p = redisPrefix()
  if (channel.kind === 'broadcast') return `${p}msg:broadcast`
  if (channel.kind === 'inbox') {
    const box = channel.box || 'new'
    return `${p}msg:inbox:${channel.sid}:${box}`
  }
  throw new Error(`未知 channel：${JSON.stringify(channel)}`)
}
const zKey = (base) => `${base}:z`
const hKey = (base) => `${base}:h`
const seqKey = () => `${redisPrefix()}msg:seq`

// publish：单 Lua —— INCR 全局 seq；ZADD 入 z（score=seq, member=id）；
// 解码消息、盖 _order=seq、HSET 入 h。返回 seq。
// KEYS = [seqKey, zKey, hKey]；ARGV = [id, msgJson]
const PUBLISH_LUA = `
local seq = redis.call('INCR', KEYS[1])
local id = ARGV[1]
redis.call('ZADD', KEYS[2], seq, id)
local m = cjson.decode(ARGV[2])
m._order = seq
redis.call('HSET', KEYS[3], id, cjson.encode(m))
return seq
`

// claim：单 Lua，把 id 从 inbox:new 原子搬到 inbox:cur，单胜出 + 盖 claimed_ts。
// 取 new 的 seq（ZSCORE）以在 cur 保持原序；id 不在 new → 返回 0（已被认领/不存在）。
// 胜出者：ZREM/HDEL 清 new，ZADD（同 seq）/HSET 入 cur（消息加 claimed_ts、保留 _order=seq）。
//
// wake 分轨（§7/§12 HIGH A4）：ARGV[3]=expectWake（'true'/'false'/''=不校验）。channel claim expectWake=true、
// 钩子 claim expectWake=false——使「channel 只认领 wake:true、钩子只认领 wake:false」成为单 Lua 原子性质，
// 而非两进程 JS 纪律。命门：wake 谓词必须**在 ZREM/HDEL 之前**判（否则先删后发现不归我=丢消息）；
// 故先 HGET+decode 取 m.wake 校验，再搬移。Lua 里 nil ~= false 为真，用 (m.wake or false) 归一缺失=false。
// 谓词不符 → 返回 -1（「不归我、跳过」，调用方与 0 同等当「没认到」）。
// KEYS = [newZ, newH, curZ, curH]；ARGV = [id, claimedTsIso, expectWake]
const CLAIM_LUA = `
local id = ARGV[1]
local seq = redis.call('ZSCORE', KEYS[1], id)
if seq == false then return 0 end
local raw = redis.call('HGET', KEYS[2], id)
if raw == false then return 0 end
local m = cjson.decode(raw)
if ARGV[3] == 'true' or ARGV[3] == 'false' then
  local mw = m.wake or false
  local want = ARGV[3] == 'true'
  if mw ~= want then return -1 end
end
redis.call('ZREM', KEYS[1], id)
redis.call('HDEL', KEYS[2], id)
m.claimed_ts = ARGV[2]
m._order = tonumber(seq)
redis.call('ZADD', KEYS[3], seq, id)
redis.call('HSET', KEYS[4], id, cjson.encode(m))
return 1
`

// delete：单 Lua 原子 ZREM(z) + HDEL(h)。KEYS = [zKey, hKey]；ARGV = [id]。
const DELETE_LUA = `
redis.call('ZREM', KEYS[1], ARGV[1])
redis.call('HDEL', KEYS[2], ARGV[1])
return 1
`

export function createRedisMessageStore() {
  return {
    // 返回 { order: seq }（数值令牌，与 list 的 _order 一致）。
    async publish(channel, msg) {
      const c = await getRedisClient()
      const base = baseOf(channel)
      const seq = await c.eval(PUBLISH_LUA, {
        keys: [seqKey(), zKey(base), hKey(base)],
        arguments: [String(msg.id), JSON.stringify(msg)],
      })
      return { order: Number(seq) }
    },

    // 按 seq 升序取 id（ZRANGEBYSCORE），再 HMGET 取消息体；逐条解析（跳过坏记录、永不抛）。
    async list(channel) {
      const c = await getRedisClient()
      const base = baseOf(channel)
      const ids = await c.zRangeByScore(zKey(base), '-inf', '+inf')
      if (!ids.length) return []
      const vals = await c.hmGet(hKey(base), ids)
      const out = []
      for (const v of vals) {
        if (!v) continue // HDEL 后的空洞 / 缺失
        try { out.push(JSON.parse(v)) } catch { /* 跳过坏记录 */ }
      }
      return out
    },

    // 最大 seq（ZRANGE -1 -1 WITHSCORES）即最后一条的 _order；空通道 → null。
    async maxId(channel) {
      const c = await getRedisClient()
      const base = baseOf(channel)
      const top = await c.zRangeWithScores(zKey(base), -1, -1)
      if (!top.length) return null
      return Number(top[0].score)
    },

    // 单胜出原子 claim：new→cur。并发由 Lua 原子性仲裁（exactly-one 返回 1）。
    // sid=信箱所属会话稳定 id（§2.1 内部 sid-keyed），非别名。
    // expectWake（§7/§12）：true=只认 wake:true（channel）、false=只认 wake:false（钩子）、
    //   null/undefined=不校验（契约/通用搬移）。谓词不符返 -1，与 0 同等当「没认到」→ false。
    async claim(sid, id, expectWake = null) {
      if (!ID_RE.test(id)) return false
      const c = await getRedisClient()
      const newBase = baseOf({ kind: 'inbox', sid, box: 'new' })
      const curBase = baseOf({ kind: 'inbox', sid, box: 'cur' })
      const ew = expectWake === true ? 'true' : expectWake === false ? 'false' : ''
      const r = await c.eval(CLAIM_LUA, {
        keys: [zKey(newBase), hKey(newBase), zKey(curBase), hKey(curBase)],
        arguments: [String(id), new Date().toISOString(), ew],
      })
      return Number(r) === 1
    },
    // 删除单条消息（gc 用）。单 Lua ZREM+HDEL 原子（避免 z/h 半删空洞：ZREM 后 HDEL 前的 list 会
    // 漏掉 z 成员而 h 字段悬挂 → 永不被枚举/回收的 HASH 泄漏）。幂等（不存在则 no-op）。id 非法 → no-op。
    async delete(channel, id) {
      if (!ID_RE.test(id)) return
      const c = await getRedisClient()
      const base = baseOf(channel)
      await c.eval(DELETE_LUA, { keys: [zKey(base), hKey(base)], arguments: [String(id)] })
    },
    // 枚举所有有信箱的会话 sid（gcInboxCur 用）。SCAN msg:inbox:*:z → 取 sid 段
    // （sid 是 UUID、无冒号，故前缀后首段即 sid）。
    async listInboxSids() {
      const c = await getRedisClient()
      const pre = `${redisPrefix()}msg:inbox:`
      const set = new Set()
      for await (const k of c.scanIterator({ MATCH: `${pre}*:z`, COUNT: 200 })) {
        const sid = k.slice(pre.length).split(':')[0]
        if (sid) set.add(sid)
      }
      return [...set]
    },
    // 整箱删（gcDeadSessions 回收死会话信箱用）：del 该 sid new+cur 的 z/h 四键。幂等。
    async deleteInbox(sid) {
      const c = await getRedisClient()
      const nb = baseOf({ kind: 'inbox', sid, box: 'new' })
      const cb = baseOf({ kind: 'inbox', sid, box: 'cur' })
      await c.del([zKey(nb), hKey(nb), zKey(cb), hKey(cb)])
    },
  }
}
