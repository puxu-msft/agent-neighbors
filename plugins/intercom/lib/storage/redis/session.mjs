// lib/storage/redis/session.mjs
// SessionStore 的 Redis 适配器（storage-ports-refactor §1/§2.5/§2.6/§4/§5 R3；存活重构阶段2 beat 拆子键、阶段3 status 并入 self）。
// 「会话级 per-sid scalar 状态」单一所有权：被 gcDeadSessions 清的 per-sid 记录全归本端口。
//   - self 主记录 session:self:<sid>（含 alias/ts + status_text/status_ts，**不含 beat_ts**）：register 原子建 + setStatus RMW patch + readSelf/purgeSelf。
//   - beat 子键 session:self:<sid>:beat（裸数值 epoch-ms）：register/beat 经服务端 TIME Lua 专写。
//   - cont   session:cont:<sid>（原 kv:cont:<sid>）：经 kvbase（自有键 schema，incr 原子自增）。
//     两族键两段前缀互不包含（self|cont）→ SCAN 物理隔离，self 枚举绝不串扫 cont。
//
// ── 阶段3：status 并入 self 主记录（删独立 session:status:<sid> 键族）──
// beat_ts 拆出 self 后（阶段2），self 主记录再无「RMW 绝不碰」的字段——status 原先单列一个键纯粹是为躲开
// beat_ts，那条铁律既已消失，status 随之并入 self 走通用 RMW（SET_STATUS_LUA：GET self → patch
// status_text/status_ts → SET，self 不存在则 no-op，与原 session:status 依附会话语义对齐、更安全）。
// 收益：少一族键 + 少一次往返（getStatus 直接读 self；status 随 self 被 purgeSelf 一并清，gc 删序去掉 deleteStatus 步）。
//
// ── 阶段2：写分离、读合并（消除「通用 kvbase RMW 绝不碰 beat_ts」铁律）──
// beat_ts 从 self 记录字段物理搬到独立子键 session:self:<sid>:beat（裸服务端 epoch-ms 数值）：
//   - 写入彻底分离：self 主记录与 beat 子键各自独立写（self 经 register/RMW；beat 经 beat 子键专写 Lua）。
//     → 通用 kvbase RMW 改 self 主记录时**物理上碰不到 beat**，铁律自然消失。
//   - 读取可合并：readSelf/listSelf 读 self 主记录 + beat 子键，返回 {...self, beat_ts} 合并视图，
//     使所有 readSelf 消费者（find-session 的 beat_ts 时钟、mcp-beat 读 readSelf().beat_ts）零改动。
// SCAN 隔离新碰撞源：`session:self:*` 同时命中 self 主键与 :beat 子键 → 按结构化分区剔除子键
//   （selfSidFromKey：剥前缀后余串含冒号者为非-self 主键），得纯 self 键集；从 self 键解析 sid 派生对应 beat 子键。
//
// 时间权威（§6a）：所有时间取自 redis.call('TIME')（Redis 服务端时钟），绝不用 Date.now()/客户端墙钟——
// 跨机 beat 在「同一个时钟」上可比，无时钟偏移。beat 子键存为「服务端 epoch-ms 数值」（非 ISO 串）。
// 契约只校验 freshness/listFresh 产出数值 age 且 beat_ts 存在，不断言 beat_ts 形态。
import { getRedisClient, redisPrefix } from './conn.mjs'
import { createKvBase } from './kvbase.mjs'

// self 主记录键 session:self:<sid>（含 alias/ts + status_text/status_ts，阶段2 后不含 beat_ts）。
// 关键：必须是 `session:self:` 两段前缀，**不能**用裸 `session:<sid>` —— 否则 self 的 SCAN glob `session:*`
// 会扫进同前缀段的 `session:cont:<sid>` 兄弟键。两族（self/cont）各用互不前缀包含的两段键 → SCAN 物理隔离。
const selfKey = (sid) => `${redisPrefix()}session:self:${sid}`
// beat 子键 session:self:<sid>:beat（裸服务端 epoch-ms 数值）。注意：它落在 `session:self:*` glob 下，
// 故 listFresh/listSelf 的 SCAN 须把它从 self 键集排除（见 selfSidFromKey 的结构化分区）。
const beatKey = (sid) => `${redisPrefix()}session:self:${sid}:beat`
// names 子键 session:self:<sid>:names（takeover：1 sid:N alias 的「自己持有的名册 + 每名元数据」HASH，
// field=别名 → JSON `{acquired_ts, source, by, version}`，spec §2）。**与 beat 子键同待遇**：落在
// `session:self:*` glob 下、由 selfSidFromKey 的「余串含 ':' ⟺ 非 self 主键」规则自动排除出 self 主键 SCAN。
// 独立 HASH 键（非嵌 self 主记录）→ 可被第三方 takeover 原子 HSET 单字段写、不与持有者的 status/beat RMW 抢。
const namesKey = (sid) => `${redisPrefix()}session:self:${sid}:names`
const selfScanPrefix = () => `${redisPrefix()}session:self:`
// SCAN `session:self:*` 同时命中 self 主键(`…self:<sid>`)与 beat 子键(`…self:<sid>:beat`)。
// 结构化分区：剥掉 selfScanPrefix 后，self 主键的余串 = sid（sid 形态禁含冒号，见 SID_RE），
// beat 子键的余串 = `<sid>:beat`（含冒号）。故「余串含 ':' ⟺ 非 self 主键」——比 endsWith(':beat')
// 更稳健（即便某 sid 字面量恰为 'beat' 也不会把其 self 主键误判为子键）。
// 返回纯 self 主键的 sid；非 self 主键（beat 子键等）返回 null。
const selfSidFromKey = (fullKey, prefix) => {
  const rest = fullKey.slice(prefix.length)
  return rest.includes(':') ? null : rest
}

// cont 自有键 schema（经 kvbase，物理隔离于 selfKey）。两族 SCAN 前缀互不包含（self|cont）。
const contKv = createKvBase({
  keyOf: ({ id }) => `${redisPrefix()}session:cont:${id}`,
  scanPrefix: () => `${redisPrefix()}session:cont:`,
})

// beat（写分离）：先 GET self 主记录（KEYS[1]）——**不存在则 no-op**（不凭空造 beat 子键，
// 与原「.self 未播种则早退」语义一致）。存在则：① 把传入 fields（若有）逐字段 patch 进 self 主记录
// （RMW，**安全**——beat_ts 已不在 self 里，碰不到它）；② SET beat 子键（KEYS[2]）＝服务端 TIME（数值）。
// beat_ts 物理隔离在 KEYS[2]，self 的 RMW 与 beat 写入互不串扰。ARGV = [field1, valueJson1, ...]（通常为空）。
const BEAT_LUA = `
local v = redis.call('GET', KEYS[1])
if not v then return 0 end
if #ARGV > 0 then
  local r = cjson.decode(v)
  for i = 1, #ARGV, 2 do
    r[ARGV[i]] = cjson.decode(ARGV[i + 1])
  end
  redis.call('SET', KEYS[1], cjson.encode(r))
end
local t = redis.call('TIME')
redis.call('SET', KEYS[2], t[1] * 1000 + math.floor(t[2] / 1000))
return 1
`

// register（两键原子）：单 EVAL 内 ① 建/覆盖 self 主记录（逐字段 decode，**不含 beat_ts**）+
// ② SET beat 子键＝服务端 TIME。**无「已注册但无 beat」窗口**（根因消除 seed-then-crash 孤儿）。
// ARGV = [field1, valueJson1, ...]。注：fields 恒非空（alias 等）→ cjson.encode 产出 object 非空表。
const REGISTER_LUA = `
local r = {}
for i = 1, #ARGV, 2 do
  r[ARGV[i]] = cjson.decode(ARGV[i + 1])
end
redis.call('SET', KEYS[1], cjson.encode(r))
local t = redis.call('TIME')
redis.call('SET', KEYS[2], t[1] * 1000 + math.floor(t[2] / 1000))
return 1
`

// freshness（读 beat 子键）：GET beat 子键（KEYS[1]）→ 无则 -1；
// 否则 now（服务端 TIME，epoch-ms）- beat_ts，返回 age（ms）。now 与 beat_ts 同为服务端时间 → 单时钟，无偏移。
const FRESHNESS_LUA = `
local b = redis.call('GET', KEYS[1])
if not b then return -1 end
local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
return now - tonumber(b)
`

// setStatus（阶段3：RMW patch self 的 status 字段）：GET self 主记录（KEYS[1]）——**不存在则 no-op**（返回 0；
// status 依附已注册会话，无宿主 self 时不凭空造记录，与原 session:status 依附会话语义对齐、更安全）。
// 存在则把 ARGV[1]→status_text、ARGV[2]→status_ts 逐字段 patch 进 self（RMW，**安全**——beat_ts 已不在 self、
// 物理碰不到；只动这两个 status 字段，绝不误清 alias/ts）。ARGV = [status_text, status_ts]。
const SET_STATUS_LUA = `
local v = redis.call('GET', KEYS[1])
if not v then return 0 end
local r = cjson.decode(v)
r.status_text = ARGV[1]
r.status_ts = ARGV[2]
redis.call('SET', KEYS[1], cjson.encode(r))
return 1
`

// setPrimary（takeover §3.4：status.primary 设主名）：RMW patch self 的 alias + version（self 不存在则 no-op）。
// **关键**：RMW 只改 alias/version，绝不碰 status_text/status_ts（与 SET_STATUS_LUA 对称）——故同会话设主名不抹掉
// 用户状态（writeSelf/register 是整记录 SET、会抹 status，故主名更新走本 RMW 而非 register）。ARGV = [alias, versionJson]。
const SET_PRIMARY_LUA = `
local v = redis.call('GET', KEYS[1])
if not v then return 0 end
local r = cjson.decode(v)
r.alias = ARGV[1]
r.version = cjson.decode(ARGV[2])
redis.call('SET', KEYS[1], cjson.encode(r))
return 1
`

// listFresh：单 Lua 跑遍传入的全部 self 主键（KEYS[1..n]）+ 对应 beat 子键（KEYS[n+1..2n]），
// TIME 只读一次（单服务端时间快照，跨机/跨键单时钟可比），对每个 self 键返回
// {sid, alias, ts, beat_ts, ageMs} 的扁平五元组序列（含 seed ts，供 gc 对无-beat 记录兜底回收）：
//   [sid1, alias1, ts1, beat_ts1, age1, sid2, ...]
// ARGV[i] = sid_i（i ∈ 1..n）。KEYS[i] = self 主键、KEYS[n+i] = 对应 beat 子键。
// 无 alias / 不可 decode 的记录跳过（r.alias ~= nil 纵深防御）；**无 beat 子键的记录仍纳入**
// （beat_ts/age 哨兵 -1→JS 映射 null），使 gc 看得到 seed-then-crash 孤儿、用 ts 兜底回收（②）。
const LIST_FRESH_LUA = `
local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
local n = #ARGV
local out = {}
for i = 1, n do
  local v = redis.call('GET', KEYS[i])
  if v then
    local ok, r = pcall(cjson.decode, v)
    if ok and r.alias ~= nil then
      out[#out + 1] = ARGV[i]
      out[#out + 1] = r.alias
      out[#out + 1] = r.ts or ''
      local b = redis.call('GET', KEYS[n + i])
      if b then
        local beat = tonumber(b)
        out[#out + 1] = beat
        out[#out + 1] = now - beat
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
    // ── self 主记录 session:self:<sid> + beat 子键 session:self:<sid>:beat（写分离、读合并）。──
    // beat（写分离）：self 记录存在才 ① patch fields（若有，RMW 安全）+ ② 写 beat 子键＝服务端 TIME，
    // 否则 no-op。beat_ts 物理隔离在 beat 子键，self 的字段 RMW 碰不到它。
    async beat(sid, fields = {}) {
      const c = await getRedisClient()
      const argv = []
      for (const [f, v] of Object.entries(fields)) {
        argv.push(f, JSON.stringify(v))
      }
      await c.eval(BEAT_LUA, { keys: [selfKey(sid), beatKey(sid)], arguments: argv })
    },
    // register（两键原子）：建/覆盖 self 主记录（不含 beat_ts）+ 即时服务端 TIME 设 beat 子键
    // （无窗口；根因消除孤儿）。会话首登记/resume 刷新。
    async register(sid, fields = {}) {
      const c = await getRedisClient()
      const argv = []
      for (const [f, v] of Object.entries(fields)) {
        argv.push(f, JSON.stringify(v))
      }
      await c.eval(REGISTER_LUA, { keys: [selfKey(sid), beatKey(sid)], arguments: argv })
    },
    // freshness：读 beat 子键，服务端单时钟 age；-1（无 beat 子键）→ null。
    async freshness(sid) {
      const c = await getRedisClient()
      const r = await c.eval(FRESHNESS_LUA, { keys: [beatKey(sid)], arguments: [] })
      const age = Number(r)
      return age < 0 ? null : age
    },
    // readSelf（读合并）：读 self 主记录 + beat 子键，返回 {...self, beat_ts} 合并视图；缺 self → null。
    // 无 beat 子键 → beat_ts 字段缺省（消费者按 null/undefined 处理，与原「记录无 beat_ts」一致）。
    async readSelf(sid) {
      const c = await getRedisClient()
      const s = await c.get(selfKey(sid))
      if (!s) return null
      const obj = JSON.parse(s)
      const b = await c.get(beatKey(sid))
      if (b != null) obj.beat_ts = Number(b)
      return obj
    },
    // listSelf：枚举本 namespace 全部 self 主记录（find-session 的 listSelves 用；原 KVStore.list('self')）。
    // 返回 [{ id: sid, obj: {...self, beat_ts} }]，跳过不可解析记录；结构化剔除 beat 子键（selfSidFromKey）。
    async listSelf() {
      const c = await getRedisClient()
      const prefix = selfScanPrefix()
      const out = []
      for await (const fullKey of c.scanIterator({ MATCH: `${prefix}*`, COUNT: 200 })) {
        const sid = selfSidFromKey(fullKey, prefix) // 排除 beat 子键，只留纯 self 主键
        if (sid === null) continue
        const s = await c.get(fullKey)
        if (!s) continue
        let obj
        try { obj = JSON.parse(s) } catch { continue }
        const b = await c.get(beatKey(sid))
        if (b != null) obj.beat_ts = Number(b)
        out.push({ id: sid, obj })
      }
      return out
    },
    // listFresh：SCAN 收 self 主键（过滤 :beat 子键）→ 派生对应 beat 子键 → 单 Lua 在一个服务端
    // TIME 快照下读两键产出全部记录的 age（跨机单时钟可比，不退化成多次往返墙钟）。
    async listFresh() {
      const c = await getRedisClient()
      const prefix = selfScanPrefix()
      const selfKeys = []
      const sids = []
      for await (const fullKey of c.scanIterator({ MATCH: `${prefix}*`, COUNT: 200 })) {
        const sid = selfSidFromKey(fullKey, prefix) // 排除 beat 子键，只对纯 self 主键计 freshness
        if (sid === null) continue
        selfKeys.push(fullKey)
        sids.push(sid)
      }
      if (selfKeys.length === 0) return []
      // KEYS = [self_1..self_n, beat_1..beat_n]；派生 beat 键与 self 键一一对应（同序），单 TIME 读两键。
      const keys = [...selfKeys, ...sids.map(beatKey)]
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
    // purgeSelf：删 self 主记录 + beat 子键 + names 子键（gcDeadSessions 的清理哨兵——最后删）。幂等。
    async purgeSelf(sid) {
      const c = await getRedisClient()
      await c.del([selfKey(sid), beatKey(sid), namesKey(sid)])
    },

    // ── names 子键 session:self:<sid>:names（takeover 1:N alias 名册，独立 HASH，field=别名 → 元数据）。──
    // setName：原子 HSET 单字段（takeover 可由第三方写 to 的 names，不与 to 的 self 主记录 RMW 抢）。
    // meta = { acquired_ts, source, by, version }。
    async setName(sid, name, meta) {
      const c = await getRedisClient()
      await c.hSet(namesKey(sid), name, JSON.stringify(meta))
    },
    // delName：HDEL 单字段（resume 剔除被夺名 / release 主动送出）。幂等。
    async delName(sid, name) {
      const c = await getRedisClient()
      await c.hDel(namesKey(sid), name)
    },
    // getNames：HGETALL → { 别名: {acquired_ts, source, by, version} }（presence 展示、resume 重申、自见来源）。
    async getNames(sid) {
      const c = await getRedisClient()
      const map = await c.hGetAll(namesKey(sid))
      const out = {}
      for (const [name, s] of Object.entries(map ?? {})) {
        try { out[name] = JSON.parse(s) } catch { continue }
      }
      return out
    },
    // hasName：HEXISTS（send(from=) 校验「该名是否自有」，O(1)）。
    async hasName(sid, name) {
      const c = await getRedisClient()
      const r = await c.hExists(namesKey(sid), name)
      return r === true || r === 1
    },

    // ── status（阶段3：并入 self 主记录的 status_text/status_ts 字段，无独立键）。──
    // setPrimary：RMW 只改 self 的 alias + version（保留 status，见 SET_PRIMARY_LUA）。status.primary 设主名用。
    async setPrimary(sid, alias, version = null) {
      const c = await getRedisClient()
      await c.eval(SET_PRIMARY_LUA, { keys: [selfKey(sid)], arguments: [String(alias), JSON.stringify(version ?? null)] })
    },
    // setStatus：RMW patch self 的 status_text/status_ts（self 不存在则 no-op，见 SET_STATUS_LUA）。
    // 入参 rec = { text, ts }（alias 冗余——self 已有 alias，故不再存）。
    async setStatus(sid, rec) {
      const c = await getRedisClient()
      await c.eval(SET_STATUS_LUA, {
        keys: [selfKey(sid)],
        arguments: [String(rec?.text ?? ''), String(rec?.ts ?? '')],
      })
    },
    // getStatus：读 self 主记录的 status 字段，重建 { text, ts }；self 不存在或从未设过 status → null。
    async getStatus(sid) {
      const c = await getRedisClient()
      const s = await c.get(selfKey(sid))
      if (!s) return null
      let obj
      try { obj = JSON.parse(s) } catch { return null }
      if (obj.status_ts == null) return null // 从未 setStatus（self 存在但无 status 字段）→ null
      return { text: obj.status_text ?? '', ts: obj.status_ts }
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
