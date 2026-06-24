// lib/storage/redis/message.mjs
// MessageStore 的 Redis 适配器（R2 后瘦身为 inbox 专属）。
//
// 排序令牌 = 全局 INCR seq（到达/因果全序），区别于 FS 的 msg.id。生产路径下
// send-core 在 publish 时铸造单调 ULID，故 id 序 == seq 序；契约只断言「单调 publish 保序
// + _order 严格递增」这一共享语义，不依赖令牌形态。
//
// 信箱用两个键（base 形如 msg:inbox:<sid>:<box>，按 sid keyed，§2.1/§6——别名可回收复用、sid 才是稳定身份）：
//   <base>:z  ZSET，score=seq，member=id（按 seq 给出 id 全序）
//   <base>:h  HASH，field=id，value=JSON({...msg, _order:seq})（消息体 + 令牌）
// 全局 seq 计数器（${prefix}msg:seq）由 streambase 内部独占（inbox/room 流共用，跨流全序）。
//
// R2 端口边界：「关于房间的一切」已迁出至 RoomStore（room 流/注册/meta/成员/单游标）。MessageStore 只留 inbox：
//   post/list/maxId/claim/deleteMessage + listInboxSids/deleteInbox。claim（new→cur 单胜出搬移）是 inbox maildir 专属、不入 streambase。
//   消息流四原语（post/list/maxId/deleteMessage）委托 streambase（流键基址=inbox base）。
import { getRedisClient, redisPrefix } from './conn.mjs'
import { createStreamBase } from './streambase.mjs'

const ID_RE = /^[A-Za-z0-9_-]+$/ // 防 id 含异常字符（与 FS 对齐）

// inbox 键基址：msg:inbox:<sid>:<box>（按 sid keyed，§2.1/§6——别名会被回收复用、非稳定身份，sid 才是会话稳定 id）。
function baseOf({ sid, box = 'new' }) {
  return `${redisPrefix()}msg:inbox:${sid}:${box}`
}
const zKey = (base) => `${base}:z`
const hKey = (base) => `${base}:h`

// streambase 实例：消息流四原语（publish/list/maxId/deleteMessage）的内部基座，inbox/room 流共用。
const stream = createStreamBase()

// claim：单 Lua，把 id 从 inbox:new 原子搬到 inbox:cur，单胜出 + 盖 claimed_ts。
// 取 new 的 seq（ZSCORE）以在 cur 保持原序；id 不在 new → 返回 0（已被认领/不存在）。
// 胜出者：ZREM/HDEL 清 new，ZADD（同 seq）/HSET 入 cur（消息加 claimed_ts、保留 _order=seq）。
//
// 返回 1=本调用胜出认领（应投这条）/ 0=不在 new（已被另一面认领/不存在，应跳过）——claim-then-emit 跨进程去重的私信原语。
//
// expectWake 守卫（ARGV[3]='true'/'false'/''=不校验）——**投递游标统一后已沦为 vestigial**：现所有调用方一律传消息
// **自身 wake**（`!!m.wake`，见 deliver.mjs/channel-server pump），故 `mw === want` 恒成立、`-1` 分支不可达。
// 保留为防御性守卫（若误传常数会拒认），但不再承载旧「channel 只认 wake:true、钩子只认 wake:false」的分轨语义
// （wake 已降为打断标志、不再路由）。命门仍在：wake 谓词必须**在 ZREM/HDEL 之前**判（否则先删后发现不归我=丢消息）；
// Lua 里 nil ~= false 为真，用 (m.wake or false) 归一缺失=false。谓词不符 → 返回 -1（调用方与 0 同等当「没认到」）。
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

export function createRedisMessageStore() {
  return {
    // 发一条私信到 inbox:<sid>:<box>。返回 { order: seq }（数值令牌，与 list 的 _order 一致）。委托 streambase.publish。
    async post(channel, msg) {
      const seq = await stream.publish(baseOf(channel), msg)
      return { order: seq }
    },

    // 按 seq 升序取消息体（委托 streambase.list）。
    async list(channel) {
      return await stream.list(baseOf(channel))
    },

    // 最大 seq（委托 streambase.maxId）；空信箱 → null。
    async maxId(channel) {
      return await stream.maxId(baseOf(channel))
    },

    // 单胜出原子 claim：new→cur。并发由 Lua 原子性仲裁（exactly-one 返回 1）——claim-then-emit 跨进程去重原语。
    // sid=信箱所属会话稳定 id（§2.1 内部 sid-keyed），非别名。
    // expectWake：true/false=校验消息 wake 须等于此值（不符返 -1，与 0 同等当「没认到」）、null=不校验。
    //   **vestigial**：投递游标统一后所有调用方传消息自身 wake（`!!m.wake`）→ 守卫恒过、-1 不可达；wake 不再分轨（见 Lua 头注）。
    async claim(sid, id, expectWake = null) {
      if (!ID_RE.test(id)) return false
      const c = await getRedisClient()
      const newBase = baseOf({ sid, box: 'new' })
      const curBase = baseOf({ sid, box: 'cur' })
      const ew = expectWake === true ? 'true' : expectWake === false ? 'false' : ''
      const r = await c.eval(CLAIM_LUA, {
        keys: [zKey(newBase), hKey(newBase), zKey(curBase), hKey(curBase)],
        arguments: [String(id), new Date().toISOString(), ew],
      })
      return Number(r) === 1
    },
    // 删除单条消息（gc 用）。委托 streambase.deleteMessage（单 Lua ZREM+HDEL 原子；幂等；id 非法 → no-op）。
    async deleteMessage(channel, id) {
      await stream.deleteMessage(baseOf(channel), id)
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
      const nb = baseOf({ sid, box: 'new' })
      const cb = baseOf({ sid, box: 'cur' })
      await c.del([zKey(nb), hKey(nb), zKey(cb), hKey(cb)])
    },
  }
}
