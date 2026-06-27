// lib/storage/redis/room.mjs
// RoomStore 的 Redis 适配器（storage-ports-refactor §1/§2.4/§2.7/§4/§5 R2）。
// 「关于房间的一切」从 MessageStore 迁出，归本端口单一所有：
//   - room 流（room:<rid>:{z,h}）经 streambase（与 inbox 流同构、共用全局 msg:seq → 跨流单调全序）。
//   - 注册（room:index = SET of rid）/ meta（room:<rid>:meta = HASH）/ deleteRoom。
//   - 成员双向图：正向 room:<rid>:members（SET of sid）、反向 room:member:<sid>（SET of rid）。
//   - per-(会话,房间) 单游标（room:cur:<sid>:<rid>，单 JSON {order}）——投递游标重设计：chan/hook 双水位塌缩为一，channel 与 hook 共享。
//
// rid 校验：与别名同形（/^[a-z0-9][a-z0-9_-]*$/，含保留 __project__）——防键注入 / 异常字符。
// 全部键经 redisPrefix()=`intercom:{<ns>}:`，哈希标签 {<ns>} 使同 namespace 全键同 slot（多键 Lua 原子可行，§2.7）。
//
// CRITICAL（§2.7）：addMemberWithBaseline 是单个 EVAL 全原子——空房基线=0、SADD 探真新增、
// 仅真新增才写单游标基线 + 反向 SADD（可见性标记），基线写**先于**反向 SADD。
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
const roomCurKey = (sid, rid) => `${redisPrefix()}room:cur:${sid}:${rid}` // 单游标（投递游标重设计：chan/hook 双水位塌缩为一）
const chanCurKey = (sid, rid) => `${redisPrefix()}room:cur:chan:${sid}:${rid}` // 旧 chan 水位（仅 readWatermark 迁移回落读）
const hookCurKey = (sid, rid) => `${redisPrefix()}room:cur:hook:${sid}:${rid}` // 旧 hook 水位（仅 readWatermark 迁移回落读）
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
//   KEYS = [room:<rid>:z, room:<rid>:members, room:cur:<sid>:<rid>, room:member:<sid>]
//   ARGV = [sid, rid, memberRecordJSON]（顺序铁律：ARGV[1]=sid 入正向成员 HASH 的 field、ARGV[2]=rid 入反向 room:member:<sid> 集、ARGV[3]=成员 record JSON `{"join_ts":<ms>}`——勿调换）
//   ① ZREVRANGE z 0 0 WITHSCORES 取房间当前 max _order 作基线；空房（#r<2）→ 0。
//      （#r>=2=至少一对 [member,score]；scores 恒为整数 msg:seq，故 baseline..'' 拼出 {"order":N} 无小数。）
//   ② HSETNX members sid record 探真新增（返 1=真新增 / 0=已在内）——与旧 SADD-returns-1 语义一致，且已在内时**不覆盖**其 record（保 join_ts）。
//   ③ 仅真新增：写单游标基线（{"order":baseline}）——基线先于（④）反向 SADD（可见性标记）——再 SADD room:member sid。
//   返回 {added, baseline}（cjson 数组 [added, baseline]）。
//   正向成员从 SET 升级为 HASH（field=sid → JSON record，可扩展 join_ts/role/… per-成员属性）；反向仍 SET（纯索引）；watermark 仍独立键（热路径，绝不并入）。
const ADD_MEMBER_BASELINE_LUA = `
local r = redis.call('ZREVRANGE', KEYS[1], 0, 0, 'WITHSCORES')
local baseline = 0
if #r >= 2 then baseline = tonumber(r[2]) end
local added = redis.call('HSETNX', KEYS[2], ARGV[1], ARGV[3])
if added == 1 then
  local wm = '{"order":' .. baseline .. '}'
  redis.call('SET', KEYS[3], wm)
  redis.call('SADD', KEYS[4], ARGV[2])
end
return {added, baseline}
`
// 单游标原子 CAS 前进（投递游标重设计 load-bearing + claim-then-emit 去重）：channel(pump:sid 锁) 与 hook(独立钩子进程)
// 是**两个进程**——`withKeyLock` 仅进程内互斥、对它们无效，故跨面去重唯一可行机制是**这段 Redis 端原子 CAS**：
//   `if order > cur then set; return 1（我抢到、应投）else return 0（已被另一面越过、应跳过）`。
// 「commit 失败（返 0）→ 游标已被改 → 不投这条」正是另一面的「赢者」已认领。同语义单调 max、永不回退（非 §151 异语义灾难）。
// order 恒整数 seq → 字符串拼接无小数。返回 1=本调用前进了（赢）/ 0=未前进（cur 已 ≥ order，输）。
const ADVANCE_WATERMARK_LUA = `
local cur = redis.call('GET', KEYS[1])
local curOrder = -1
if cur then
  local ok, d = pcall(cjson.decode, cur)
  if ok and d and d.order ~= nil then curOrder = tonumber(d.order) end
end
local n = tonumber(ARGV[1])
if n > curOrder then redis.call('SET', KEYS[1], '{"order":' .. n .. '}'); return 1 end
return 0
`

// 迁移单房成员 SET → HASH（一条 TYPE-guarded 原子 Lua，幂等、race-safe）：
//   非 'set'（已迁移的 'hash' / 不存在的 'none'）→ 早返 0；'set' → SMEMBERS 取旧成员 → DEL → 逐个 HSET（field=sid, value=ARGV[1]）。
//   全在一个 EVAL 内：TYPE+SMEMBERS+DEL+HSET 原子,两会话并发只一个见 'set'、另一个见 'hash' 早返。
//   ARGV[1] = 迁移成员的 record JSON `{"join_ts":0}`（0=未知，展示层「—」；Date.now() 恒非 0 故不撞真值）。
const MIGRATE_MEMBERS_LUA = `
local t = redis.call('TYPE', KEYS[1])
if t.ok ~= 'set' then return 0 end
local m = redis.call('SMEMBERS', KEYS[1])
redis.call('DEL', KEYS[1])
for i=1,#m do redis.call('HSET', KEYS[1], m[i], ARGV[1]) end
return #m
`

// 遍历所有房间跑迁移 Lua（每房一条原子 EVAL）。返回迁移的房间数。
async function runMembersMigration(c) {
  const rids = await c.sMembers(indexKey())
  let migrated = 0
  for (const rid of rids) {
    try {
      const n = await c.eval(MIGRATE_MEMBERS_LUA, { keys: [membersKey(rid)], arguments: ['{"join_ts":0}'] })
      if (Number(n) > 0) migrated++
    } catch { /* 畸形 rid / 单房失败不阻断其余 */ }
  }
  return migrated
}

export function createRedisRoomStore() {
  // 一次性迁移守卫（每 store 实例一次;__resetStores 重建实例即重置,故测试可隔离）:SET→HASH 是类型变更,未迁移 SET 撞
  // HASH op（HSETNX/HKEYS…）会 WRONGTYPE。每个成员 op 前先确保本实例已迁移（首调触发全量迁移、缓存 promise;后续仅 await
  // 已解析 promise，近零成本）。失败清缓存允许重试。
  let _migrated = null
  const ensureMembersMigrated = (c) => (_migrated ??= runMembersMigration(c).catch((e) => { _migrated = null; throw e }))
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
    // CRITICAL 单 Lua（§2.7）：原子取基线 + 探真新增 + 条件写单游标基线（先）+ 反向 SADD（后，可见性标记）。
    // 返回 { added: boolean, baseline: number }。重复 add → added=false、不重写基线（防覆盖已有成员的水位）。
    async addMemberWithBaseline(rid, sid) {
      const c = await getRedisClient()
      await ensureMembersMigrated(c)
      const r = assertRid(rid)
      const s = String(sid)
      const base = roomBase(r)
      // join_ts 在此**单一来源**取（Date.now()，普通 store 路径，非 workflow 脚本）——故所有经 addMember 的路径
      // （manage_room add、创建者自动加入、SessionStart __project__ auto-join）都自动带真 join_ts，绝不从调用方穿入。
      const record = JSON.stringify({ join_ts: Date.now() })
      const res = await c.eval(ADD_MEMBER_BASELINE_LUA, {
        keys: [zKey(base), membersKey(r), roomCurKey(s, r), memberRoomsKey(s)],
        arguments: [s, r, record],
      })
      // cjson 数组 → [added, baseline]。
      const added = Number(res?.[0]) === 1
      const baseline = Number(res?.[1] ?? 0)
      return { added, baseline }
    },
    // 成员 sid 列表（正向 HASH 的 field 集）。
    async members(rid) {
      const c = await getRedisClient()
      await ensureMembersMigrated(c)
      return await c.hKeys(membersKey(assertRid(rid)))
    },
    // 成员 record 列表（含 per-成员 payload）：[{ sid, join_ts }]。join_ts=0 → 迁移来的旧成员（未知，展示层「—」）。
    async memberRecords(rid) {
      const c = await getRedisClient()
      await ensureMembersMigrated(c)
      const all = await c.hGetAll(membersKey(assertRid(rid))) // { sid: recordJSON }
      return Object.entries(all).map(([sid, raw]) => {
        let join_ts = 0
        try { const d = JSON.parse(raw); if (d && Number.isFinite(d.join_ts)) join_ts = d.join_ts } catch { /* 畸形 record → join_ts 未知 */ }
        return { sid, join_ts }
      })
    },
    async memberCount(rid) {
      const c = await getRedisClient()
      await ensureMembersMigrated(c)
      return Number(await c.hLen(membersKey(assertRid(rid))))
    },
    async isMember(rid, sid) {
      const c = await getRedisClient()
      await ensureMembersMigrated(c)
      return await c.hExists(membersKey(assertRid(rid)), String(sid))
    },
    // 真移除（之前在内）→ 双向都移：正向 members HASH 的 field + 反向 member:<sid> SET。返回 true=真移除。
    async removeMember(rid, sid) {
      const c = await getRedisClient()
      await ensureMembersMigrated(c)
      const r = await c.hDel(membersKey(assertRid(rid)), String(sid))
      await c.sRem(memberRoomsKey(String(sid)), assertRid(rid))
      return Number(r) === 1
    },
    // 会话所在房间集（反向 SET of rid，按 sid keyed）——pump/钩子快查本会话成员房间。
    async memberRooms(sid) {
      const c = await getRedisClient()
      return await c.sMembers(memberRoomsKey(String(sid)))
    },
    // 死会话清理（gcDeadSessions）：从所有所在房间正向成员 HASH 移除该 sid field，并删其反向 member:<sid> 集。幂等。
    async purgeMemberSid(sid) {
      const c = await getRedisClient()
      await ensureMembersMigrated(c) // 与其它成员 op 同守卫:gcDeadSessions 先于 gcRooms 跑,可能是本进程首个成员 op,未迁移 SET 撞 hDel 会 WRONGTYPE
      const s = String(sid)
      const rooms = await c.sMembers(memberRoomsKey(s))
      for (const rid of rooms) {
        try { await c.hDel(membersKey(rid), s) } catch { /* 忽略畸形 rid */ }
      }
      await c.del(memberRoomsKey(s))
    },
    // 迁移所有房间的正向成员 SET → HASH（显式触发,幂等,不经进程级缓存）。成员 op 已自带 ensureMembersMigrated 守卫,
    // 此方法供测试 / 运维显式调用。SET→HASH 是类型变更:未迁移 SET 撞 HASH op 会 WRONGTYPE,故守卫确保「首个成员 op 前迁完」。
    async migrateMembersToHash() {
      return runMembersMigration(await getRedisClient())
    },

    // ── per-(会话,房间) 单游标（room:cur:<sid>:<rid>，单 JSON {order}）。投递游标重设计：
    //    双水位(chan/hook)塌缩为一个共享游标——channel(实时唤醒) 与 hook(补课) 共享、皆经 advanceWatermark 原子 CAS（单调 max + 返回赢/输）认领。
    //    令牌=streambase 的 _order（seq）。null=尚未读该房间任何消息（基线未建）。
    // 读游标：单键缺 → 迁移回落 min(旧 chan, 旧 hook)（保守、绝不漏投；上界差仅一次性有界重投 (min,max] 间隙），
    //    write-through 落单键、删旧对。两旧皆缺 → null（视为未读全部，投递后 commit 经 advanceWatermark 自建单键、自愈）。
    async readWatermark(sid, rid) {
      const c = await getRedisClient()
      const s = String(sid), r = assertRid(rid)
      const cur = decodeWatermark(await c.get(roomCurKey(s, r)))
      if (cur !== null) return cur
      // 迁移回落：单键缺 → 单调播种 min(旧 chan, 旧 hook)、删旧对。播种用 advanceWatermark 的原子单调 max（**非裸 set**）
      // ——防与并发 advanceWatermark / 另一进程迁移竞态回退（M1）。末尾**回读**单键：覆盖「并发迁移/advance 已建更高单键」
      // 或「两旧键并发被删」的情形；旧键皆缺且无并发单键 → 仍 null（视为未读全部、commit 经 advanceWatermark 自建、自愈）。
      const chan = decodeWatermark(await c.get(chanCurKey(s, r)))
      const hook = decodeWatermark(await c.get(hookCurKey(s, r)))
      if (chan !== null && hook !== null) {
        const seed = chan < hook ? chan : hook
        await c.eval(ADVANCE_WATERMARK_LUA, { keys: [roomCurKey(s, r)], arguments: [String(seed)] })
        await c.del([chanCurKey(s, r), hookCurKey(s, r)])
      }
      return decodeWatermark(await c.get(roomCurKey(s, r)))
    },
    // 原子 CAS 前进单游标（生产投递 claim 路径）。返回 true=本调用抢到（cur<order，应投这条）/ false=已被另一面越过（应跳过）。
    // order=null → no-op 返 false。自发/越过-skip 场景调用方忽略返回值（无论赢输，调用后 cur≥order）。
    async advanceWatermark(sid, rid, order) {
      if (order == null) return false
      const c = await getRedisClient()
      const r = await c.eval(ADVANCE_WATERMARK_LUA, { keys: [roomCurKey(String(sid), assertRid(rid))], arguments: [String(order)] })
      return Number(r) === 1
    },
    // 裸写单游标（测试种子 / 基线场景；生产前进一律用 advanceWatermark 以保原子单调）。
    async writeWatermark(sid, rid, order) {
      const c = await getRedisClient()
      await c.set(roomCurKey(String(sid), assertRid(rid)), encodeWatermark(order))
    },
    // 死会话清理（gcDeadSessions）：删该 sid 在某房间的单游标（兼删旧双键残留）。幂等。
    async deleteWatermark(sid, rid) {
      const c = await getRedisClient()
      const s = String(sid), r = assertRid(rid)
      await c.del([roomCurKey(s, r), chanCurKey(s, r), hookCurKey(s, r)])
    },
  }
}
