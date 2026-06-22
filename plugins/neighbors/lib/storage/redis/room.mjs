// common/lib/storage/redis/room.mjs
// RoomStore 的 Redis 适配器（storage-ports-refactor §1/§2.4/§2.7/§4/§5 R2）。
// 「关于房间的一切」从 MessageStore 迁出，归本端口单一所有：
//   - room 流（room:<rid>:{z,h}）经 streambase（与 inbox 流同构、共用全局 msg:seq → 跨流单调全序）。
//   - 注册（room:index = SET of rid）/ meta（room:<rid>:meta = HASH）/ deleteRoom。
//   - 成员双向图：正向 room:<rid>:members（SET of sid）、反向 room:member:<sid>（SET of rid）。
//   - per-(会话,房间)双水位（room:cur:chan|hook:<sid>:<rid>，经 kvbase 单 JSON {order}）——吸收原 roomcursor.mjs。
//
// rid 校验：与别名同形（/^[a-z0-9][a-z0-9_-]*$/，含保留 __project__）——防键注入 / 异常字符。
// 全部键经 redisPrefix()=`neighbors:{<ns>}:`，哈希标签 {<ns>} 使同 namespace 全键同 slot（多键 Lua 原子可行，§2.7）。
//
// CRITICAL（§2.7）：addMemberWithBaseline 是单个 EVAL 全原子——空房基线=0、SADD 探真新增、
// 仅真新增才写双水位基线 + 反向 SADD（可见性标记），基线写**先于**反向 SADD。
// 「C1 基线先于可见」从域层调用顺序纪律升格为单 Lua 原子性质。
import { getRedisClient, redisPrefix } from './conn.mjs'
import { createStreamBase } from './streambase.mjs'

const PROJECT_RID = '__project__'
const RID_RE = /^[a-z0-9][a-z0-9_-]*$|^__project__$/
function assertRid(rid) {
  if (typeof rid !== 'string' || !RID_RE.test(rid)) throw new Error(`非法房间名 rid：${rid}`)
  return rid
}

// 键构造（§4 taxonomy）。room 流键基址 = room:<rid>（streambase 加 :z/:h）。
const roomBase = (rid) => `${redisPrefix()}room:${rid}`
const indexKey = () => `${redisPrefix()}room:index` // 注册 SET（原 `rooms`）
const metaKey = (rid) => `${redisPrefix()}room:${rid}:meta`
const membersKey = (rid) => `${redisPrefix()}room:${rid}:members` // 正向：成员 SET of sid
const memberRoomsKey = (sid) => `${redisPrefix()}room:member:${sid}` // 反向（原 `member:<sid>:rooms`）：所在房间 SET of rid
const chanCurKey = (sid, rid) => `${redisPrefix()}room:cur:chan:${sid}:${rid}` // chan 水位（原 kv:roomcur:chan:*）
const hookCurKey = (sid, rid) => `${redisPrefix()}room:cur:hook:${sid}:${rid}` // hook 水位（原 kv:roomcur:hook:*）
const zKey = (base) => `${base}:z`
const hKey = (base) => `${base}:h`

// 水位记录格式：单 JSON `{"order":<seq|null>}`，读取取 `.order`（与原 roomcursor.mjs 经 kvbase put/get 的形态逐字一致）。
// null = 尚未读该房间任何消息（基线未建）。
const encodeWatermark = (order) => JSON.stringify({ order: order ?? null })
const decodeWatermark = (s) => {
  if (!s) return null
  try { return JSON.parse(s)?.order ?? null } catch { return null }
}

// streambase 实例：room 流的四原语（post/list/maxId/deleteMessage）的内部基座（与 inbox 流共用全局 msg:seq）。
const stream = createStreamBase()

// addMemberWithBaseline 单 Lua（§2.7 CRITICAL）：
//   KEYS = [room:<rid>:z, room:<rid>:members, room:cur:chan:<sid>:<rid>, room:cur:hook:<sid>:<rid>, room:member:<sid>]
//   ARGV = [sid, rid]（顺序铁律：ARGV[1]=sid 入正向成员集、ARGV[2]=rid 入反向 room:member:<sid> 集——勿调换 arguments[s,r]）
//   ① ZREVRANGE z 0 0 WITHSCORES 取房间当前 max _order 作基线；空房（#r<2）→ 0。
//      （#r>=2=至少一对 [member,score]；scores 恒为整数 msg:seq，故 baseline..'' 拼出 {"order":N} 无小数。）
//   ② SADD members sid 探真新增（返 1=真新增 / 0=已在内）。
//   ③ 仅真新增：写双水位基线（{"order":baseline}）——基线先于（④）反向 SADD（可见性标记）——再 SADD room:member sid。
//   返回 {added, baseline}（cjson 数组 [added, baseline]）。
// 水位写裸 SET 单 JSON 串，与 RoomStore.read{Chan,Hook}Watermark 的 decodeWatermark 解析格式逐字一致（含 baseline=0→{"order":0}→读回 0 非 null）。
const ADD_MEMBER_BASELINE_LUA = `
local r = redis.call('ZREVRANGE', KEYS[1], 0, 0, 'WITHSCORES')
local baseline = 0
if #r >= 2 then baseline = tonumber(r[2]) end
local added = redis.call('SADD', KEYS[2], ARGV[1])
if added == 1 then
  local wm = '{"order":' .. baseline .. '}'
  redis.call('SET', KEYS[3], wm)
  redis.call('SET', KEYS[4], wm)
  redis.call('SADD', KEYS[5], ARGV[2])
end
return {added, baseline}
`

export function createRedisRoomStore() {
  return {
    // ── room 流（经 streambase；流键基址=room:<rid>）。msg.id 单调 ULID，_order=全局 msg:seq。──
    // 发一条室消息（私信/广播/命名室同一单调全序）。返回 { order: seq }。
    async post(rid, msg) {
      const seq = await stream.publish(roomBase(assertRid(rid)), msg)
      return { order: seq }
    },
    async list(rid) {
      return await stream.list(roomBase(assertRid(rid)))
    },
    async maxId(rid) {
      return await stream.maxId(roomBase(assertRid(rid)))
    },
    async deleteMessage(rid, id) {
      await stream.deleteMessage(roomBase(assertRid(rid)), id)
    },

    // ── 注册（SET of rid，键 room:index）。register 原子 SADD-returns-1（建房竞态判据 M1）。──
    async register(rid) {
      const c = await getRedisClient()
      const r = await c.sAdd(indexKey(), assertRid(rid))
      return Number(r) === 1
    },
    async unregister(rid) {
      const c = await getRedisClient()
      await c.sRem(indexKey(), assertRid(rid))
    },
    async exists(rid) {
      const c = await getRedisClient()
      const r = await c.sIsMember(indexKey(), assertRid(rid))
      return r === true || r === 1
    },
    async listRooms() {
      const c = await getRedisClient()
      return await c.sMembers(indexKey())
    },

    // ── meta（HASH {description, created_ts, creator_sid, closed}；closed 存 '1'/'0' 串）。──
    async metaSet(rid, fields) {
      const c = await getRedisClient()
      const key = metaKey(assertRid(rid))
      const flat = {}
      for (const [k, v] of Object.entries(fields)) flat[k] = v == null ? '' : String(v)
      if (Object.keys(flat).length) await c.hSet(key, flat)
    },
    async meta(rid) {
      const c = await getRedisClient()
      const m = await c.hGetAll(metaKey(assertRid(rid)))
      return m && Object.keys(m).length ? m : null
    },
    // 删整个房间：流 z/h + 成员集 + meta + 注册条目（注：反向 member:<sid> 由 removeMember/purgeMemberSid 维护）。
    async deleteRoom(rid) {
      const c = await getRedisClient()
      const r = assertRid(rid)
      const base = roomBase(r)
      await c.del([zKey(base), hKey(base), membersKey(r), metaKey(r)])
      await c.sRem(indexKey(), r)
    },

    // ── 成员（双向）。──
    // CRITICAL 单 Lua（§2.7）：原子取基线 + 探真新增 + 条件写双水位基线（先）+ 反向 SADD（后，可见性标记）。
    // 返回 { added: boolean, baseline: number }。重复 add → added=false、不重写基线（防覆盖已有成员的水位）。
    async addMemberWithBaseline(rid, sid) {
      const c = await getRedisClient()
      const r = assertRid(rid)
      const s = String(sid)
      const base = roomBase(r)
      const res = await c.eval(ADD_MEMBER_BASELINE_LUA, {
        keys: [zKey(base), membersKey(r), chanCurKey(s, r), hookCurKey(s, r), memberRoomsKey(s)],
        arguments: [s, r],
      })
      // cjson 数组 → [added, baseline]。
      const added = Number(res?.[0]) === 1
      const baseline = Number(res?.[1] ?? 0)
      return { added, baseline }
    },
    async members(rid) {
      const c = await getRedisClient()
      return await c.sMembers(membersKey(assertRid(rid)))
    },
    async memberCount(rid) {
      const c = await getRedisClient()
      return Number(await c.sCard(membersKey(assertRid(rid))))
    },
    async isMember(rid, sid) {
      const c = await getRedisClient()
      const r = await c.sIsMember(membersKey(assertRid(rid)), String(sid))
      return r === true || r === 1
    },
    // 真移除（之前在内）→ 双向都移：正向 members + 反向 member:<sid>。返回 true=真移除。
    async removeMember(rid, sid) {
      const c = await getRedisClient()
      const r = await c.sRem(membersKey(assertRid(rid)), String(sid))
      await c.sRem(memberRoomsKey(String(sid)), assertRid(rid))
      return Number(r) === 1
    },
    // 会话所在房间集（反向 SET of rid，按 sid keyed）——pump/钩子快查本会话成员房间。
    async memberRooms(sid) {
      const c = await getRedisClient()
      return await c.sMembers(memberRoomsKey(String(sid)))
    },
    // 死会话清理（gcDeadSessions）：从所有所在房间正向成员集移除该 sid，并删其反向 member:<sid> 集。幂等。
    async purgeMemberSid(sid) {
      const c = await getRedisClient()
      const s = String(sid)
      const rooms = await c.sMembers(memberRoomsKey(s))
      for (const rid of rooms) {
        try { await c.sRem(membersKey(rid), s) } catch { /* 忽略畸形 rid */ }
      }
      await c.del(memberRoomsKey(s))
    },

    // ── per-(会话,房间)双水位（room:cur:chan|hook:<sid>:<rid>，单 JSON {order}）。吸收原 roomcursor.mjs。──
    // chan=channel（send-resolve/pump）推进、hook=残留钩子（collectUnread）推进。拆两键=单写者隔离（零跨进程 RMW）。
    // 令牌=streambase 的 _order（seq）。null=尚未读该房间任何消息（基线未建）。
    async readChanWatermark(sid, rid) {
      const c = await getRedisClient()
      return decodeWatermark(await c.get(chanCurKey(String(sid), assertRid(rid))))
    },
    async writeChanWatermark(sid, rid, order) {
      const c = await getRedisClient()
      await c.set(chanCurKey(String(sid), assertRid(rid)), encodeWatermark(order))
    },
    async readHookWatermark(sid, rid) {
      const c = await getRedisClient()
      return decodeWatermark(await c.get(hookCurKey(String(sid), assertRid(rid))))
    },
    async writeHookWatermark(sid, rid, order) {
      const c = await getRedisClient()
      await c.set(hookCurKey(String(sid), assertRid(rid)), encodeWatermark(order))
    },
    // 死会话清理（gcDeadSessions）：删该 sid 在某房间的两条水位键。幂等。
    async deleteWatermarks(sid, rid) {
      const c = await getRedisClient()
      await c.del([chanCurKey(String(sid), assertRid(rid)), hookCurKey(String(sid), assertRid(rid))])
    },
  }
}
