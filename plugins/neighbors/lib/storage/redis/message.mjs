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
// 别名会被回收复用、非稳定身份，sid 才是会话稳定 id）。
// room（B1，§6）：room:<rid>（流键 :z/:h），_order 仍用全局 msg:seq（与私信/广播同一单调全序）。
// broadcast（B2，§2.1/§14）：项目室 __project__ 的便捷别名——`{kind:'broadcast'}` 的键基址**就是**
// `room:__project__`（无独立 msg:broadcast 流）。广播=「全员自动加入的项目室」，与命名室同构、共用房间机制。
// rid 校验：与别名同形（/^[a-z0-9][a-z0-9_-]*$/，含保留 __project__）——防键注入 / 异常字符。
const PROJECT_RID = '__project__'
const RID_RE = /^[a-z0-9][a-z0-9_-]*$|^__project__$/
function assertRid(rid) {
  if (typeof rid !== 'string' || !RID_RE.test(rid)) throw new Error(`非法房间名 rid：${rid}`)
  return rid
}
function baseOf(channel) {
  const p = redisPrefix()
  if (channel.kind === 'broadcast') return `${p}room:${PROJECT_RID}` // B2：广播=项目室 __project__ 的别名
  if (channel.kind === 'room') return `${p}room:${assertRid(channel.rid)}`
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

    // ── 房间成员 / 注册 / meta 原语（B1，§6）。全 keyed by sid（成员集 of sid，member:rooms of rid）。──
    // 房间注册：SADD <ns>:rooms（SET of rid），返回 true=本次真新建（原子，供 manageRoom 防重复建房竞态，M1）。
    async roomRegister(rid) {
      const c = await getRedisClient()
      const r = await c.sAdd(`${redisPrefix()}rooms`, assertRid(rid))
      return Number(r) === 1
    },
    async roomUnregister(rid) {
      const c = await getRedisClient()
      await c.sRem(`${redisPrefix()}rooms`, assertRid(rid))
    },
    async roomExists(rid) {
      const c = await getRedisClient()
      const r = await c.sIsMember(`${redisPrefix()}rooms`, assertRid(rid))
      return r === true || r === 1
    },
    async listRooms() {
      const c = await getRedisClient()
      return await c.sMembers(`${redisPrefix()}rooms`)
    },
    // 房间 meta（HASH {description, created_ts, creator_sid, closed}）。closed 存 '1'/'0' 字符串。
    async roomMetaSet(rid, fields) {
      const c = await getRedisClient()
      const key = `${redisPrefix()}room:${assertRid(rid)}:meta`
      const flat = {}
      for (const [k, v] of Object.entries(fields)) flat[k] = v == null ? '' : String(v)
      if (Object.keys(flat).length) await c.hSet(key, flat)
    },
    async roomMeta(rid) {
      const c = await getRedisClient()
      const m = await c.hGetAll(`${redisPrefix()}room:${assertRid(rid)}:meta`)
      return m && Object.keys(m).length ? m : null
    },
    async roomDelete(rid) {
      const c = await getRedisClient()
      const r = assertRid(rid)
      const base = baseOf({ kind: 'room', rid: r })
      await c.del([zKey(base), hKey(base), `${redisPrefix()}room:${r}:members`, `${redisPrefix()}room:${r}:meta`])
      await c.sRem(`${redisPrefix()}rooms`, r)
    },
    // 房间成员集（SET of sid）。SADD 返回新增数（1=真新增，0=已在内）。
    // 命门（C1 防 join 回放）：先 SADD room:members 探测是否真新增；**仅当真新增**才把 rid 加入
    // member:<sid>:rooms（pump/钩子的可见性源）——调用方（room.addMember）须在 SADD member:rooms 之前已写好 join 基线，
    // 故拆成两步：roomAddMember 只动 room:members（返回是否真新增），makeMemberRoomVisible 单独把 rid 加入 member:rooms。
    async roomAddMember(rid, sid) {
      const c = await getRedisClient()
      const r = await c.sAdd(`${redisPrefix()}room:${assertRid(rid)}:members`, String(sid))
      return Number(r) === 1
    },
    // 把房间标记为本会话「可见」（加入 member:<sid>:rooms）——pump/钩子据此扫描。调用方须先写好 join 基线（C1）。
    async makeMemberRoomVisible(rid, sid) {
      const c = await getRedisClient()
      await c.sAdd(`${redisPrefix()}member:${String(sid)}:rooms`, assertRid(rid))
    },
    async roomRemoveMember(rid, sid) {
      const c = await getRedisClient()
      const r = await c.sRem(`${redisPrefix()}room:${assertRid(rid)}:members`, String(sid))
      await c.sRem(`${redisPrefix()}member:${String(sid)}:rooms`, assertRid(rid))
      return Number(r) === 1
    },
    async roomMembers(rid) {
      const c = await getRedisClient()
      return await c.sMembers(`${redisPrefix()}room:${assertRid(rid)}:members`)
    },
    async roomMemberCount(rid) {
      const c = await getRedisClient()
      return Number(await c.sCard(`${redisPrefix()}room:${assertRid(rid)}:members`))
    },
    async roomIsMember(rid, sid) {
      const c = await getRedisClient()
      const r = await c.sIsMember(`${redisPrefix()}room:${assertRid(rid)}:members`, String(sid))
      return r === true || r === 1
    },
    // 会话所在房间集（SET of rid，按 sid keyed）——pump/钩子快查本会话成员房间。
    async memberRooms(sid) {
      const c = await getRedisClient()
      return await c.sMembers(`${redisPrefix()}member:${String(sid)}:rooms`)
    },
    // 死会话清理（gcDeadSessions）：从所有所在房间成员集移除该 sid，并删其 member:rooms 集。幂等。
    async purgeMemberSid(sid) {
      const c = await getRedisClient()
      const s = String(sid)
      const rooms = await c.sMembers(`${redisPrefix()}member:${s}:rooms`)
      for (const rid of rooms) {
        try { await c.sRem(`${redisPrefix()}room:${rid}:members`, s) } catch { /* 忽略畸形 rid */ }
      }
      await c.del(`${redisPrefix()}member:${s}:rooms`)
    },
  }
}
