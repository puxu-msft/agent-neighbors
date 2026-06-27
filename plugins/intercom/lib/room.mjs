// lib/room.mjs —— 房间模型领域层（B1，§5/§6/§7）。
// 命名聊天室：建房 / 改 description / closed 关闭 / 成员增删 / presence 背景消息 / join 不回放基线。
// 全 keyed by sid（成员集 of sid、反向房间集 of rid）；rid=房间名（不可变唯一 id，§2.1）。
// R2 后房间状态全归 RoomStore（room 流/注册/meta/成员/单游标单端口拥有）；域层经 getRoomStore() 调用。
// 仅依赖 common/lib（node:-only + 本目录模块），install-by-copy 安全。
import { getRoomStore } from './storage/index.mjs'
import { ulid } from './ulid.mjs'
import { onlineAliases } from './sessions.mjs'
import { roomNameTaken, roomJoinedPresence, roomLeftPresence, projectRoomDescription, projectRoomJoinedPresence, projectRoomNotCloseable, roomNeedsDescription } from './messages.mjs'

// 项目室保留 rid（B2，§2.1/§5）：广播=「全员自动加入的项目室」。`to="broadcast"`=`#__project__` 别名。
export const PROJECT_RID = '__project__'

// rid 校验（寻址/工具边界）：与别名同形 /^[a-z0-9][a-z0-9_-]*$/，外加保留 __project__。
const RID_RE = /^[a-z0-9][a-z0-9_-]*$/
export function assertRid(rid) {
  if (rid === PROJECT_RID) return rid
  if (typeof rid !== 'string' || !RID_RE.test(rid)) throw new Error(`非法房间名（仅允许小写字母数字、下划线、连字符，须字母数字起始）：${rid}`)
  return rid
}
export function isValidRid(rid) {
  try { assertRid(rid); return true } catch { return false }
}

// 建房 / 更新信息（§5）。rid 不存在 → 创建并把创建者自动加入；已存在 → 改 description / 置 closed。
// closed:true=关闭（仅禁新 send，历史保留，§5/§11）；closed:false=重开。返回 {created, rid}。
// 项目室守卫（B2，§5/§95）：__project__ 不可置 closed（项目室不可关闭）——closed:true 抛错。
export async function manageRoom({ rid, description, closed, creatorSid }) {
  assertRid(rid)
  if (isProjectRoom(rid) && closed === true) throw new Error(projectRoomNotCloseable())
  const rs = getRoomStore()
  // 建房须带描述（① + 堵 typo footgun）：房间不存在（将新建）且无非空 description → 抛。
  // TOCTOU 良性:exists→register 间被他人抢建(必带描述)则我落更新分支;我若是真建者则上面已因无描述抛、绝不会无描述建房。
  const hasDescription = description !== undefined && description !== null && String(description).trim() !== ''
  if (!hasDescription && !(await rs.exists(rid))) throw new Error(roomNeedsDescription(rid))
  // 建房竞态（M1）：用 register 的原子 SADD-returns-1 作「我是真建者」判据——并发两个 manage_room
  // 只有一个得 true（做 meta 初始化 + 由 handler 发 join presence），另一个落到更新分支（不重发 presence、不 clobber 元）。
  const isNew = await rs.register(rid)
  if (isNew) {
    await rs.metaSet(rid, {
      description: description ?? '',
      created_ts: new Date().toISOString(),
      creator_sid: creatorSid ?? '',
      closed: '0',
    })
    // 创建者自动加入由调用方（manage_room handler）显式 addMember 完成（带 presence + whoAlias）——
    // 此处不 add，避免双 add 致 handler 的 presence 被「已是成员」吞掉。
    return { created: true, rid }
  }
  // 已存在（或并发竞态败者）：按需改 description / closed（房间名=rid 不可变，无改名）。
  const fields = {}
  if (description !== undefined && description !== null) fields.description = description
  if (closed !== undefined && closed !== null) fields.closed = closed ? '1' : '0'
  if (Object.keys(fields).length) await rs.metaSet(rid, fields)
  return { created: false, rid }
}

// 房间是否 closed（关闭）——send 到 closed 房间拒发（§5）。不存在 → false（由调用方另判存在性）。
export async function isRoomClosed(rid) {
  const m = await getRoomStore().meta(assertRid(rid))
  return !!(m && m.closed === '1')
}

// 加入成员（§5）。真新增（之前不在内）→ 单 Lua 原子建 join 基线 + 标记可见（addMemberWithBaseline）+ 可选发 presence（wake:false 背景）。
// presence 的 from = 操作者展示名（fromAlias，由调用方 sid 解析）；body 中的 X = 被加入成员展示名（whoAlias）。
// joinedBody（可选）：覆盖 presence 正文（项目室用「X 加入项目室」专属文案，§B2）；缺省=「X 加入房间」。
// fromSid（H2，§17）：presence 的发送者 sid（self-skip 稳定身份），须与 fromAlias 配对=**操作者** sid。
//   缺省=sid（自加入：操作者==被加入成员，如创建者/SessionStart auto-join）；invite（操作者≠被加入者）须显式传操作者 sid。
// 返回 true=真新增。
// 命门（C1 防 join 回放，§2.7 升格为原子性质）：addMemberWithBaseline 单 Lua 内**先写 join 基线、再标记房间对本会话可见
// （反向 room:member:<sid> SADD）**——pump/钩子只在反向集含该 rid 时才扫它，基线先落盘保证「pump 看见房间时基线必非 null」，
// 绝不回放 SADD→基线窗口的全史。原域层「先 setJoinBaseline 再 makeMemberRoomVisible」两步纪律由此降格为单 Lua 内顺序。
export async function addMember({ rid, sid, presence = false, fromAlias = null, fromSid = null, whoAlias = null, joinedBody = null }) {
  assertRid(rid)
  const { added } = await getRoomStore().addMemberWithBaseline(rid, sid) // 单 Lua：基线（房间当前 max，空房=0）先于反向 SADD
  if (added) {
    if (presence && fromAlias) await publishPresence(rid, fromAlias, fromSid ?? sid, joinedBody || roomJoinedPresence(whoAlias || fromAlias))
  }
  return added
}

// 移除成员（§5）。真移除（之前在内）→ 删本会话该房间单游标键（防 L1 孤儿泄漏：移出后 gcDeadSessions
// 经 memberRooms 已扫不到该房间）+ 可选发 presence「X 退出房间」（wake:false）。返回 true=真移除。
// from = 操作者展示名；body 中的 X = 被移除成员展示名（whoAlias）。
// fromSid（H2，§17）：presence 发送者 sid=**操作者** sid（缺省=sid：自离开；kick 须显式传操作者 sid）。
export async function removeMember({ rid, sid, presence = false, fromAlias = null, fromSid = null, whoAlias = null }) {
  assertRid(rid)
  const rs = getRoomStore()
  const removed = await rs.removeMember(rid, sid)
  if (removed) {
    await rs.deleteWatermark(sid, rid) // 删单游标（再 join 会重建基线；不删则成孤儿键，§L1）
    if (presence && fromAlias) await publishPresence(rid, fromAlias, fromSid ?? sid, roomLeftPresence(whoAlias || fromAlias))
  }
  return removed
}

// 发一条 wake:false 背景室消息（presence/系统事件）到房间流。from=操作者展示名、from_sid=操作者 sid。
// H2（§17）：presence 也携带 from_sid——self-skip 后操作者自己不会被自己的 join/leave presence 唤醒/投递
// （本就期望），且别名回收复用后跳过判定按 sid 稳定身份，不误伤旧同名别名的 presence。
async function publishPresence(rid, fromAlias, fromSid, body) {
  const row = { id: ulid(), ts: new Date().toISOString(), from: fromAlias, to: `#${rid}`, body }
  if (fromSid) row.from_sid = fromSid
  // wake 省略 = wake:false（背景，不惊群）——成员活动时由钩子投递。
  await getRoomStore().post(rid, row)
}

// 重名建房守卫文案（manage_room 用，幂等语义：重名=操作已存在房间）。导出供调用方按需。
export { roomNameTaken }

// 项目室自动加入（B2，§5/§9）：SessionStart 调用。把本会话 sid auto-join 进 __project__——
//   ① 幂等确保 __project__ 已注册（固定描述「项目级，全员自动加入」）；
//   ② addMember(presence:true)——**仅当真新增**（之前不在内）才写 join 基线（不回放，沿用 B1 C1：基线先落盘再标可见）
//      + 发 wake:false「X 加入项目室」presence（每会话一次：resume 时已是成员→不重发）。
// presence 的 from/who = 本会话别名（自己加入自己；self-filter 使自己不收自己的 join，同命名室创建者）。
export async function joinProjectRoom({ sid, alias }) {
  const rs = getRoomStore()
  // 幂等注册项目室（SADD-returns-1 仅首个真建者）+ 确保 meta 描述就位（每次 SessionStart 幂等覆盖固定描述）。
  await rs.register(PROJECT_RID)
  await rs.metaSet(PROJECT_RID, { description: projectRoomDescription(), closed: '0' })
  // 真新增才发 presence（每会话一次）；presence 正文用项目室专属文案。
  return addMember({ rid: PROJECT_RID, sid, presence: !!alias, fromAlias: alias, whoAlias: alias, joinedBody: projectRoomJoinedPresence(alias) })
}

// 是否项目室（manage_room closed 守卫用：项目室不可关闭，§5/§95）。
export function isProjectRoom(rid) { return rid === PROJECT_RID }

// ── 在线态共享原语（send 回执 + list/list_rooms 计数同口径单一来源）──
// 当前在线会话 sid 集（一次 listFresh，避免 per-成员 N+1）。
export async function onlineSidSet() { return new Set((await onlineAliases()).map((o) => o.sid)) }
// 房间在线/总成员计数。onlineSids 可预算共享（list_rooms 多房一次 listFresh）；缺省自取。
// 在线判定与 list 同口径（onlineAliases）。按 members 事实计数，不保证含发送者（发未加入的房间/auto-join 未落地时）。
export async function roomPresence(rid, onlineSids = null) {
  const sids = await getRoomStore().members(rid)
  const set = onlineSids ?? await onlineSidSet()
  return { online: sids.filter((s) => set.has(s)).length, count: sids.length }
}
