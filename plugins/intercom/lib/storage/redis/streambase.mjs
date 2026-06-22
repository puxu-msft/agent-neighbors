// common/lib/storage/redis/streambase.mjs
// streambase —— 消息流的内部基座（从 message.mjs 抽出的四个通用原语）。
// inbox 流（msg:inbox:<sid>:<box>）与 room 流（room:<rid>）真同构 → 共用这四原语：
//   publish / list / maxId / deleteMessage。
// 入参「流键基址」（streamKey base）由调用方算出传入（inbox 或 room），故 streambase 不持域语义。
//
// 每条流用两个键：
//   <base>:z  ZSET，score=seq，member=id（按 seq 给出 id 全序）
//   <base>:h  HASH，field=id，value=JSON({...msg, _order:seq})（消息体 + 令牌）
//
// 全局 seq 计数器 ${prefix}msg:seq 是 streambase 内部独占常量 key（seqKey），
// inbox 流与 room 流经 publish **共用同一 seq** → 跨流单调全序不变（collectUnread 归并依赖）。
// 它不归任何域 store，谁都不"拥有"——streambase 的内部细节。
//
// 内部基座（不出现在 index.mjs 的 get*Store 工厂；由 MessageStore/RoomStore 复用）。
import { getRedisClient, redisPrefix } from './conn.mjs'

const ID_RE = /^[A-Za-z0-9_-]+$/ // 防 id 含异常字符（与 FS 对齐）

const zKey = (base) => `${base}:z`
const hKey = (base) => `${base}:h`
// 全局 seq 计数器：${prefix}msg:seq（INCR）。streambase 内部独占，两类流共用。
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

// delete：单 Lua 原子 ZREM(z) + HDEL(h)。KEYS = [zKey, hKey]；ARGV = [id]。
const DELETE_LUA = `
redis.call('ZREM', KEYS[1], ARGV[1])
redis.call('HDEL', KEYS[2], ARGV[1])
return 1
`

export function createStreamBase() {
  return {
    // publish：在流键基址 streamKey 上发一条消息。返回 seq（数值令牌，与 list 的 _order 一致）。
    async publish(streamKey, msg) {
      const c = await getRedisClient()
      const seq = await c.eval(PUBLISH_LUA, {
        keys: [seqKey(), zKey(streamKey), hKey(streamKey)],
        arguments: [String(msg.id), JSON.stringify(msg)],
      })
      return Number(seq)
    },

    // list：按 seq 升序取 id（ZRANGEBYSCORE），再 HMGET 取消息体；逐条解析（跳过坏记录、永不抛）。
    async list(streamKey) {
      const c = await getRedisClient()
      const ids = await c.zRangeByScore(zKey(streamKey), '-inf', '+inf')
      if (!ids.length) return []
      const vals = await c.hmGet(hKey(streamKey), ids)
      const out = []
      for (const v of vals) {
        if (!v) continue // HDEL 后的空洞 / 缺失
        try { out.push(JSON.parse(v)) } catch { /* 跳过坏记录 */ }
      }
      return out
    },

    // maxId：最大 seq（ZRANGE -1 -1 WITHSCORES）即最后一条的 _order；空流 → null。
    async maxId(streamKey) {
      const c = await getRedisClient()
      const top = await c.zRangeWithScores(zKey(streamKey), -1, -1)
      if (!top.length) return null
      return Number(top[0].score)
    },

    // deleteMessage：删单条消息（gc 用）。单 Lua ZREM+HDEL 原子（避免 z/h 半删空洞：ZREM 后 HDEL 前的
    // list 会漏掉 z 成员而 h 字段悬挂 → 永不被枚举/回收的 HASH 泄漏）。幂等（不存在则 no-op）。id 非法 → no-op。
    async deleteMessage(streamKey, id) {
      if (!ID_RE.test(id)) return
      const c = await getRedisClient()
      await c.eval(DELETE_LUA, { keys: [zKey(streamKey), hKey(streamKey)], arguments: [String(id)] })
    },
  }
}
