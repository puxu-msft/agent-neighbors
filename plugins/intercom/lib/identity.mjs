import { randomInt } from 'node:crypto'
import { getSessionStore } from './storage/index.mjs'
import { ADJECTIVES, ANIMALS } from './aliases.mjs'
import { claimAlias, pickAndClaimAlias, sidForAlias } from './alias-claim.mjs'
import { onlineAliases } from './sessions.mjs'
import { joinProjectRoom } from './room.mjs'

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
async function registerSession(sid) {
  let alias = (await readSelf(sid))?.alias
  let version = null
  // resume：重申自己的别名认领（幂等,claimAlias 对同 sid 返回 ok:true + 现有 version）；
  // 若旧别名已被他人活会话占（极少）→ 置空改挑新名。
  if (alias) {
    const r = await claimAlias(alias, sid)
    if (r.ok) version = r.version
    else alias = null
  }
  // 首登记 OR resume-被占 → 原子认领一个新别名（pickAndClaimAlias 返回 { alias, version }）。
  if (!alias) {
    const picked = await pickAndClaimAlias(generateAlias, (await onlineAliases()).map((o) => o.alias), sid)
    alias = picked.alias
    version = picked.version
  }
  await writeSelf(sid, alias, version) // 原子登记身份(含 version)+ 即时 beat_ts（首登记建/resume 刷新 → 会话即刻可寻址/上线）。
  // Phase 2（takeover）：确保主名进 names HASH（source:system）。1 sid:N alias 下 names HASH 是会话的全量名册;
  // 系统分配的主名以 source:system 入册。**幂等**——已在则不覆盖（保留原 acquired_ts，resume 不漂移)。
  // 注：resume-被占改新名时,旧名残留字段由 Phase 4 的 resume 重申(reaffirm 失败即 HDEL)清,此处不管。
  try {
    const store = getSessionStore()
    if (!(await store.hasName(sid, alias))) {
      await store.setName(sid, alias, { acquired_ts: new Date().toISOString(), source: 'system', by: sid, version })
    }
  } catch { /* names 写失败不阻塞注册（自愈语义；下次 register 补） */ }
  try { await joinProjectRoom({ sid, alias }) } catch {} // 自动加入项目室 __project__（幂等；真新增才发 presence/写基线）。
  return alias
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
