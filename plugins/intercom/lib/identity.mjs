import { randomInt } from 'node:crypto'
import { getSessionStore, getAliasStore, getMessageStore } from './storage/index.mjs'
import { ADJECTIVES, ANIMALS } from './aliases.mjs'
import { pickAndClaimAlias, sidForAlias } from './alias-claim.mjs'
import { onlineAliases } from './sessions.mjs'
import { joinProjectRoom } from './room.mjs'
import { ulid } from './ulid.mjs'
import { getRedisClient, redisPrefix } from './storage/redis/conn.mjs'

// resume 对账「被夺名」通知文案：**就地内联**（不 import messages.mjs，保钩子裸层精简——identity.mjs 是钩子层
// 可达 on-session-start→ensureSessionRegistered）。注：钩子裸层 import 扫描用朴素正则，凡 hook 可达文件的文本
// （含注释/字符串）出现「from 紧跟引号」式串都会被误判为裸包 import，故此处及 messages 相关文案均避开该写法。
function takeoverLostNoticeText(taken) {
  const list = taken.map((x) => `"${x.name}"（现由 ${x.byAlias} 持有）`).join('、')
  return `⚠️ 你的别名已被接管：${list}。今后发往这些名的消息将路由到新持有者；你仍以现有别名在线（被夺主名则已自动换名）。如需讨回可直接联系对方，或用 query 查易手历史。`
}

export function generateAlias(existing) {
  const used = new Set(existing)
  for (let i = 0; i < 64; i++) {
    const base = `${ADJECTIVES[randomInt(ADJECTIVES.length)]}-${ANIMALS[randomInt(ANIMALS.length)]}`
    if (!used.has(base)) return base
    for (let n = 2; n < 100; n++) { const c = `${base}-${n}`; if (!used.has(c)) return c }
  }
  return `${ADJECTIVES[0]}-${ANIMALS[randomInt(ANIMALS.length)]}-${randomInt(100000)}`
}

// 写本会话身份记录并即时建立存活，经 SessionStore.register（**单次原子操作:建记录 + 设后端正确 beat_ts**）。
// 关键(C-1 根因修复):identity 播种与 liveness 建立合一原子化——记录从不存在「有 alias 无 beat_ts」的中间态，
// 故 seed-then-crash 孤儿无从产生（旧版 writeSelf 不设 beat_ts、由随后单独 beat 建，两步之间崩溃留孤儿且永不回收）。
// register 写后端正确格式的 beat_ts（Redis=服务端数值），解决了「writeSelf 后端无关、无从知道格式」的初衷。
// 覆盖语义:resume 再调即刷新 beat_ts 为此刻（会话此刻活着，比保留旧 beat 更正确）。
// self+liveness 合一记录 session:self:<sid> 由 SessionStore 单端口拥有（§2.6）。
// 阶段4：self 记录加 version 字段（别名注册表的代次快照，供 reader 知代次，为后续锁消歧铺垫）。
export async function writeSelf(sid, alias, version = null) {
  const now = new Date().toISOString()
  await getSessionStore().register(sid, { alias, version, session_id: sid, ts: now })
}
export async function readSelf(sid) { return getSessionStore().readSelf(sid) }
export async function aliasForSession(sid) { return (await readSelf(sid))?.alias ?? null }

// 身份解析（§2.1 寻址）：把一个「身份输入」——同伴别名 **或** 会话 sid，可选 `@` 前缀（"@这是同伴" 标记，
// 类比 `#房间`，剥除后无语义差）——解析成 { sid, alias }。供所有收别名的输入位统一接受 sid（as/sender/to/成员…）。
// 解析顺序（别名优先，与 query 的 as= 留空=自己同轴）：
//   ① 是活别名（sidForAlias 命中）→ { alias: x, sid: 持有者 sid }；
//   ② 是已知会话 sid（aliasForSession 有 self 记录）→ { sid: x, alias: 展示名 }；
//   ③ 都不是 → null（调用方按各自语境报错：send→targetOffline / 成员→roomMemberOffline / as,sender→unknownIdentity）。
// charset 纵深：剥 @ 后须匹配身份字符集（别名 ⊂ sid 字符集 [A-Za-z0-9_-]）；非法 → null（不拿去当 redis key，zod 已先拦）。
const IDENTITY_TOKEN_RE = /^[A-Za-z0-9_-]+$/
export async function resolveIdentity(input) {
  if (typeof input !== 'string' || !input) return null
  const x = input[0] === '@' ? input.slice(1) : input
  if (!IDENTITY_TOKEN_RE.test(x)) return null
  const sid = await sidForAlias(x)
  if (sid) return { alias: x, sid } // x 是活别名
  const alias = await aliasForSession(x)
  if (alias) return { sid: x, alias } // x 是已知会话 sid
  return null // 既非活别名也非已知 sid
}

// ───────────────────────────────────────────────────────────────────────────
// 别名注册的「主动确保者」（§6/§9，与 deps bootstrap 自愈同模式）。
// 背景(CRITICAL 真机 bug):别名注册原本只在 SessionStart 钩子单发一次;冷启竞态那一发若没打中
// （assertBackendOrExit 在 redis/deps 未就绪那刻优雅退出、不注册），会话此后永久「别名未就绪」、整插件看似全坏、
// 无恢复路径。修法是让 MCP server 成为别名注册的主动确保者:任何工具 handler 解析别名找不到记录时,自己跑一遍
// 注册序列把记录补上(自愈),而非抛终态错误。
//
// 本函数把 on-session-start.mjs 的注册序列原样搬入、保持行为:
//   ① readSelf 取现有 alias;resume 重申认领(claimAlias 对同 sid 幂等返回 true)→ 复用;旧别名被他人活会话占 → 置空改挑;
//   ② 别名空或被占 → pickAndClaimAlias 原子认领新别名；
//   ③ writeSelf(register)写身份 + 即时 beat_ts(首登记建/resume 刷新)；
//   ④ joinProjectRoom 自动加入项目室(幂等,失败吞掉不阻塞)。
// 幂等：已注册(readSelf 有有效记录且 claim 仍属本 sid)→ 复用现别名,不重认领(只刷 beat_ts,与原 SessionStart 行为一致)。
// redis 真不可达 → 内部 store 操作抛 → 让它抛(真失败被工具调用如实报),不吞成静默。
// 注册序列本体（内部；外层 `registerSession` 哨兵 wrapper 才导出、供跨进程双认领测试直调，绕过
// ensureSessionRegistered 的同进程 single-flight 模拟两进程并发）。对已有 self 幂等（readSelf→reaffirm 复用、不挑新名）。
async function registerSessionImpl(sid) {
  const store = getSessionStore()
  const aliasStore = getAliasStore()
  const claimed_ts = new Date().toISOString()
  const oldPrimary = (await readSelf(sid))?.alias

  // 防脑裂（审查 Finding 1，spec §5 核心）：**对账前先 beat 把本会话标 ONLINE**——任何并发 takeover 见
  // aliveStateBySid(self)===ONLINE 即被 holderTakeable 拒（holder_active），故整个对账窗口内本会话的名不可被夺，
  // 杜绝「reaffirm 成功后名又被 preempt」的 stale-survivor（否则 A 会留着一个 aliases 已判给别人的名、可拿它冒充
  // from、主名指向非自有名）。self 未播种的首登记会话 beat no-op，但其 names 为空、无对账、无此竞态。
  // 残余：恰在本 beat 之前已通过谓词的 in-flight takeover 仍可能落定（§3.1 同类 TOCTOU，容忍——下次 resume 的
  // reaffirm 因 version 失配自愈：A 的 names 快照 version 旧、aliases 已被 bump，reaffirm 必失败 → HDEL）。
  await getSessionStore().beat(sid)

  // Phase 4（1:N resume 对账）：逐名 version-CAS「重申不涨版」(reaffirm)——仍属自己且 version 未变则保留；
  // 否则（被接管/version 变）从自己 names HASH HDEL，记入「被夺」。**绝不用 claimAlias 同-sid 读路径**
  // （那是「读」非 CAS，与并发 takeover 交错会脑裂）；expected 取自己 names 快照的 version（防 TOCTOU 偷回，spec §5）。
  const survivors = [] // [{ name, version }]
  const taken = []     // [name]
  for (const [name, meta] of Object.entries(await store.getNames(sid))) {
    const v = await aliasStore.reaffirm(name, meta.version, { sid, claimed_ts })
    if (v != null) survivors.push({ name, version: v })
    else { await store.delName(sid, name); taken.push(name) }
  }

  // 选主名：旧主名幸存→留；否则有其它幸存名→择一转正（确定性 localeCompare）；全无幸存→(重)认领一个主名。
  let primary = null, version = null
  const keptOld = oldPrimary && survivors.find((s) => s.name === oldPrimary)
  if (keptOld) { primary = keptOld.name; version = keptOld.version }
  else if (survivors.length) { const s = survivors.slice().sort((a, b) => a.name.localeCompare(b.name))[0]; primary = s.name; version = s.version }
  else {
    // 无幸存名：旧会话迁移（self.alias 在但 names 空、旧主名**仍属己**）→ 保留；否则（首登记/全被夺/主名已 release）→ 挑新名。
    // 审查 NOTE 修复：只在 oldPrimary 仍由本 sid 持有时保留——release 掉自己最后一个名后 oldPrimary 已释放，绝不
    // 用 claimAlias 把它重新 grab 回来（否则 release 唯一名变 no-op、还误报「现可被他人认领」）；改读当前归属判定。
    if (oldPrimary) {
      const cur = await aliasStore.read(oldPrimary)
      if (cur && cur.sid === sid) { primary = oldPrimary; version = cur.version }
    }
    if (!primary) { const picked = await pickAndClaimAlias(generateAlias, (await onlineAliases()).map((o) => o.alias), sid); primary = picked.alias; version = picked.version }
    if (!(await store.hasName(sid, primary))) {
      await store.setName(sid, primary, { acquired_ts: claimed_ts, source: 'system', by: sid, version })
    }
  }
  await writeSelf(sid, primary, version) // 原子登记身份(含 version)+ 即时 beat_ts（首登记建/resume 刷新 → 会话即刻可寻址/上线）。

  // 通知本会话哪些名被夺、现由谁持有（spec §5/§7：只通知 A 本人、不广播）。直接写 A 自己信箱（系统消息，from_sid=__system__
  // 不等于本 sid 故 self-skip 不跳过；非 sendMessage 故不触自发自收门）。best-effort，不阻塞注册。
  if (taken.length) {
    try {
      const detail = await Promise.all(taken.map(async (name) => {
        const holderSid = (await aliasStore.read(name))?.sid
        return { name, byAlias: (holderSid && await aliasForSession(holderSid)) || holderSid || '（未知）' }
      }))
      const row = { id: ulid(), ts: new Date().toISOString(), from: 'intercom', from_sid: '__system__', to: primary, body: takeoverLostNoticeText(detail) }
      await getMessageStore().post({ kind: 'inbox', sid, box: 'new' }, row)
    } catch { /* 通知 best-effort，不阻塞注册 */ }
  }

  try { await joinProjectRoom({ sid, alias: primary }) } catch {} // 自动加入项目室 __project__（幂等；真新增才发 presence/写基线）。
  return primary
}

// 跨进程注册哨兵（deferred-backlog #1 根治）：registerSession 可能被多进程并发跑同一 sid——MCP server 自注册
// （ensureRegisteredAndProbe）与 SessionStart 钩子。同进程并发已由下方 inflightRegister single-flight 去重,但**跨进程**
// 无共享 Map → 两进程各走 else 分支 `pickAndClaimAlias` 一个**不同**随机名 → 会话留 2 个合法次名（reaffirm 不清、
// 永久占别名池 + 双 presence join）。用 redis per-sid 哨兵串行化:`SET register:<sid> NX EX` 抢到者才挑名注册;没抢到者
// 短轮询等 winner 的 `writeSelf` 落地、readSelf 复用其别名（不再自己挑名）。哨兵 EX 兜底——持有者崩溃则自过期、无死锁。
// 与同进程 single-flight 正交叠加:single-flight 挡同进程、哨兵挡跨进程。best-effort:redis set/del 抛（≈断连）
// 由 finally/上层如实传播（del 失败有 EX 兜底）。
const REGISTER_SENTINEL_TTL_S = 10 // 够一次注册完成、又能从持有者崩溃自恢复（远大于 loser 等待预算）
const REGISTER_WAIT_TRIES = 20, REGISTER_WAIT_GAP_MS = 100 // loser 等 winner writeSelf 落地的预算（~2s）
// 释放哨兵用 compare-and-delete（fencing token，B-1）：只删「值等于自己 token」的键——防慢 winner（impl 超 TTL、
// 哨兵 EX 过期后被下一代 winner 重抢）的 finally 误删下一代的哨兵、重开双认领（经典 Redlock 无-token 洞）。
const SENTINEL_CAD_LUA = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end"
export async function registerSession(sid) {
  const c = await getRedisClient()
  const sentinelKey = `${redisPrefix()}register:${sid}`
  const pre = (await readSelf(sid))?.alias ?? null // 快照（I-1）:loser 只接受 ≠pre 的 self（确证是 winner 新写,不返陈旧/被夺名）
  const tok = ulid()
  const won = (await c.set(sentinelKey, tok, { NX: true, EX: REGISTER_SENTINEL_TTL_S })) != null
  if (!won) {
    // 另一进程正注册本 sid:短等其 writeSelf 落地、复用其**新**别名（≠pre 才确证是 winner 写的、非陈旧预存）。
    for (let i = 0; i < REGISTER_WAIT_TRIES; i++) {
      const a = await aliasForSession(sid)
      if (a && a !== pre) return a
      await new Promise((r) => setTimeout(r, REGISTER_WAIT_GAP_MS))
    }
    // 预算内没等到 winner 新写（winner 崩溃/超慢,或 resume 中 winner 保留同名）→ 落到自己注册:
    // registerSessionImpl 对已有 self 幂等（readSelf→reaffirm 复用、不挑新名），故 resume-loser 落此也不双认领;
    // 仅「首注册 winner 在 writeSelf 前崩溃」的窄窗口有残余并发（见 deferred-backlog #1 残余）。
  }
  try {
    return await registerSessionImpl(sid)
  } finally {
    if (won) { try { await c.eval(SENTINEL_CAD_LUA, { keys: [sentinelKey], arguments: [tok] }) } catch { /* EX 兜底,忽略 */ } }
  }
}

// 进程内 single-flight：同一 MCP server 进程（stdio per-session、一进程一 sid）多个工具 handler 可能并发触发
// resolveAlias→自愈;若各自独立跑注册,会各认领一个别名(→孤儿)。用 module 级 Map<sid,Promise<alias>> 去重在途自愈,
// 并发调用 await 同一个 promise。完成(成功或失败)后清缓存,下次需要时重新发起。
const inflightRegister = new Map()
export function ensureSessionRegistered(sid) {
  if (!sid) return Promise.resolve(null)
  const pending = inflightRegister.get(sid)
  if (pending) return pending
  const p = registerSession(sid).finally(() => { inflightRegister.delete(sid) })
  inflightRegister.set(sid, p)
  return p
}

// 别名启动竞态 + 自愈：.self 记录由 SessionStart 钩子写,MCP server 启动时可能尚未就绪(或冷启竞态那一发没打中)。
// 先短轮询现有记录(给在途 SessionStart 一点时间,默认 tries=8 gapMs=250≈2s)；仍无 → 调 ensureSessionRegistered
// 自己注册并返回 alias(自愈)。终态绝不返回 null（除非 sid 缺失或 redis 真不可达时 ensureSessionRegistered 抛）——
// 「别名尚未就绪」失败模式自此消失。合并 server 的 send/status/query/lock 共用做懒解析：都不信任模型给的 from,
// 而是从注入的 sid 解析后注入。
export async function resolveAlias(sid, { tries = 8, gapMs = 250 } = {}) {
  if (!sid) return null
  for (let i = 0; i < tries; i++) {
    const a = await aliasForSession(sid)
    if (a) return a
    await new Promise((r) => setTimeout(r, gapMs))
  }
  // 短轮询未等到 SessionStart 在途记录 → 自己注册（single-flight 去重并发自愈）。
  return ensureSessionRegistered(sid)
}
// 懒解析预算：默认短轮询 8×250ms≈2s(等 SessionStart 在途)后自愈;可经 env 覆盖（主要供测试）。
// 双读向后兼容：通用名 INTERCOM_ALIAS_* 优先，旧 channel 专用名 INTERCOM_CHAN_ALIAS_* 兜底
//（老用户若已设 CHAN_ 名不破）。空串经 Number('')=0 落回默认数值检查，安全。
export function aliasResolveBudget() {
  const tries = Number(process.env.INTERCOM_ALIAS_TRIES ?? process.env.INTERCOM_CHAN_ALIAS_TRIES)
  const gapMs = Number(process.env.INTERCOM_ALIAS_GAP_MS ?? process.env.INTERCOM_CHAN_ALIAS_GAP_MS)
  return {
    tries: Number.isInteger(tries) && tries > 0 ? tries : 8,
    gapMs: Number.isInteger(gapMs) && gapMs >= 0 ? gapMs : 250,
  }
}
