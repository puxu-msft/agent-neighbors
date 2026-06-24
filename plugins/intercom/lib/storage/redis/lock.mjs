// lib/storage/redis/lock.mjs
// LockStore 的 Redis 适配器（端口原语 + P6 原子 acquireExclusive）。
// 每个锁存为单个 JSON 字符串：${prefix}lock:${id}。
// tryCreate 用 SET NX；remove/steal 的 lease 守卫用单条 Lua EVAL（GET→cjson 比对 lease→DEL）。
// 与 FS LockStore 语义逐条对齐（lock-contract 是仲裁者）。
//
// acquireExclusive（P6 防跨进程双授）：单段原子 Lua 把「重叠扫描 + 偷可回收者 + 残留重叠即中止 + SET NX 建己」
// 一次性提交（Redis 单线程 → 中间无并发 create 交错）。reclaimable 判定在 JS（端口无关、保 per-port 混用），
// 经 steals=[{id,lease}] 传入；Lua 仅在 lease 匹配时偷（ABA 守卫），任何残留重叠（含并发新建、非本次预判可回收者）
// 即中止 → 域层重扫重判。conflict() 在 Lua 内镜像（与 lockoverlap.conflict 同语义，有 parity 测试守漂移）。
//
// 锁记录 holder 二元（阶段5）：holder_sid（身份，相等/重入判定用——根除别名复用导致的锁假活）+
// holder_alias（展示快照，list/报错文案用）。Lua 内一切持有者相等判定按 holder_sid。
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

// handoff：lease 守卫的原子交接。GET→无则 0；lease 不符则 0；否则改 holder_sid（身份）/holder_alias（展示快照）/
// lease/acquired_ts、清 note，SET 回。单段 EVAL 原子（Redis 单线程 → 无 read-then-write 窗口），强原子（FS 仅 advisory TOCTOU）。
const HANDOFF_LUA = `
local v = redis.call('GET', KEYS[1])
if not v then return 0 end
local r = cjson.decode(v)
if r.lease ~= ARGV[1] then return 0 end
r.holder_sid = ARGV[2]
r.holder_alias = ARGV[3]
r.lease = ARGV[4]
r.acquired_ts = ARGV[5]
r.note = nil
redis.call('SET', KEYS[1], cjson.encode(r))
return 1
`

// acquireExclusive：原子提交。ARGV[1]=lock 前缀；[2]=myId；[3]=myRecJSON；[4]=canonical；
// [5]=stealsJSON([{id,lease}])；[6]=myHolderSid（身份，相等/重入判定用）。返回 JSON：
//   {held=true[,reentrant=true]} | {held=false,holder,conflictResource,conflictId[,sameId=true]}
// （展示别名 holder_alias 已在 myRecJSON 内，落盘随 rec 写入、报错时直接读 rec.holder_alias，无需单独 ARGV。）
// 流程（单线程原子）：KEYS 枚举本前缀全部锁键 → 逐键 GET+decode（跳过非锁记录：缺 resource 或 holder_sid
//   字符串字段者，如半写/外部写——此 guard 与 JS isLockRec 严格镜像（纯防御），否则异形记录会被 Lua 当活冲突
//   而 JS 丢弃 → 域层重试至 retry-exhausted，与 FS 分歧。注:别名认领已迁出 lock 键空间(独立 ns:alias),
//   此 guard 不再为别名而设,仅留作健壮性）
//   → conflict(canonical, rec.resource) 命中重叠时：若 id∈steals 且 lease 匹配 → DEL（lease 守卫偷可回收者）；
//   否则即活冲突 → 立即返回 held=false（中止，未建己）。无残留重叠 → SET myKey NX 建己。
// NX 失败＝同 canonical 被并发占：GET 之，holder_sid==我 sid → reentrant；否则报该 holder（展示别名）。
// 持有者相等判定一律按 holder_sid（身份），不再按别名——根除别名复用导致的锁假活/误重入。
// conflict()/isPrefix()/segs() 镜像 lib/lockoverlap.mjs（边界感知分段前缀；parity 测试守漂移）。
const ACQUIRE_LUA = `
local prefix = ARGV[1]
local myId = ARGV[2]
local myKey = prefix .. myId
local canonical = ARGV[4]
local mySid = ARGV[6]
local myNs = (cjson.decode(ARGV[3])).ns or 'path'
local steals = cjson.decode(ARGV[5])
local stealMap = {}
for _, s in ipairs(steals) do stealMap[s.id] = s.lease end

local function segs(s)
  local t = {}
  for part in string.gmatch(s, '[^/]+') do t[#t + 1] = part end
  return t
end
local function isPrefix(p, q)
  if #p > #q then return false end
  for i = 1, #p do if p[i] ~= q[i] then return false end end
  return true
end
-- 命名空间感知冲突（镜像 lib/lockoverlap.conflict；ns 缺省视作 'path' 兼容旧锁；parity 测试守漂移）。
local function conflict(nsA, a, nsB, b)
  if (nsA or 'path') ~= (nsB or 'path') then return false end
  if (nsA or 'path') == 'op' then return a == b end
  local pa, pb = segs(a), segs(b)
  return isPrefix(pa, pb) or isPrefix(pb, pa)
end

local keys = redis.call('KEYS', prefix .. '*')
for _, k in ipairs(keys) do
  local id = string.sub(k, #prefix + 1)
  local v = redis.call('GET', k)
  if v then
    local ok, rec = pcall(cjson.decode, v)
    if ok and type(rec) == 'table' and type(rec.resource) == 'string' and type(rec.holder_sid) == 'string' and conflict(rec.ns, rec.resource, myNs, canonical) then
      local lease = stealMap[id]
      if lease ~= nil and rec.lease == lease then
        redis.call('DEL', k)  -- 偷可回收者（含我自己同 canonical 的 DEAD 旧锁——故不跳过 myId）
      elseif id == myId and rec.holder_sid == mySid then
        return cjson.encode({ held = true, reentrant = true })
      else
        return cjson.encode({ held = false, holder = rec.holder_alias, conflictResource = rec.resource, conflictId = id, sameId = (id == myId) or nil })
      end
    end
  end
end
local created = redis.call('SET', myKey, ARGV[3], 'NX')
if created then return cjson.encode({ held = true }) end
-- 防御：原子内上方 loop 已处理 myKey（偷/reentrant/冲突），此处理论不可达。
local mine = redis.call('GET', myKey)
local mrec = cjson.decode(mine)
if mrec.holder_sid == mySid then return cjson.encode({ held = true, reentrant = true }) end
return cjson.encode({ held = false, holder = mrec.holder_alias, conflictResource = mrec.resource, conflictId = myId, sameId = true })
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
    // 原子交接（强原子，单段 Lua）：lease 守卫 → 改 holder_sid（身份）/holder_alias（展示）/lease/acquired_ts + 清 note。返回 {handed}。
    async handoff(id, lease, newHolderSid, newHolderAlias, newLease, newTs) {
      const c = await getRedisClient()
      const r = await c.eval(HANDOFF_LUA, {
        keys: [keyOf(id)],
        arguments: [String(lease), String(newHolderSid), String(newHolderAlias), String(newLease), String(newTs)],
      })
      return { handed: r === 1 }
    },
    // P6 原子获取：域层先在 JS 算出重叠中的可回收者（端口无关 reclaimable，保 per-port 混用），
    // 经 steals=[{id,lease}] 传入；本 Lua 原子完成「偷可回收 + 残留重叠即中止 + SET NX 建己」。
    // 存在即说明该后端支持原子提交 → 域层 lockAcquire 走此路（绕开 in-process mutex/verify-min）。
    // holderSid 作身份（相等/重入判定）；展示别名 holder_alias 已在 rec 内，无需单传。
    async acquireExclusive({ id, rec, canonical, holderSid, steals = [] }) {
      keyOf(id) // 校验 id 形态（与其它原语一致，非法即抛）
      const c = await getRedisClient()
      const out = await c.eval(ACQUIRE_LUA, {
        keys: [],
        arguments: [
          scanPrefix(), id, JSON.stringify(rec), canonical,
          JSON.stringify(steals.map((s) => ({ id: s.id, lease: String(s.lease) }))),
          String(holderSid),
        ],
      })
      return JSON.parse(out)
    },
    // ── 锁订阅（HASH ${prefix}locksub:${id}，field=sid → JSON{alias,sid,ts}）──
    async subscribe(id, rec) {
      keyOf(id)
      const c = await getRedisClient()
      await c.hSet(`${redisPrefix()}locksub:${id}`, rec.sid, JSON.stringify(rec))
    },
    async unsubscribe(id, sid) {
      keyOf(id)
      const c = await getRedisClient()
      await c.hDel(`${redisPrefix()}locksub:${id}`, sid) // hash 空时键自动消失
    },
    async listSubscribers(id) {
      keyOf(id)
      const c = await getRedisClient()
      const h = await c.hGetAll(`${redisPrefix()}locksub:${id}`)
      const out = []
      for (const v of Object.values(h)) { try { const r = JSON.parse(v); if (r && typeof r.alias === 'string') out.push(r) } catch { /* 跳过畸形 */ } }
      return out.sort((a, b) => (a.ts || 0) - (b.ts || 0)) // FIFO
    },
    async listSubLockIds() {
      const c = await getRedisClient()
      const prefix = `${redisPrefix()}locksub:`
      const out = []
      for await (const k of c.scanIterator({ MATCH: `${prefix}*`, COUNT: 200 })) out.push(k.slice(prefix.length))
      return out
    },
  }
}
