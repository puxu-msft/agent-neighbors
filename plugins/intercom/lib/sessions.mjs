import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { getSessionStore } from './storage/index.mjs'
import { livenessTtl } from './config.mjs'

export function claudeConfigDir() {
  return process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
}
function isAlive(pid) {
  try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' }
}
// 单次扫描 PID 注册表，同时给出健康度：
// - active：活跃记录（合规 shape + pid 存活）
// - aliveSids：活跃记录的 sessionId 集（本机存活进程）。注：二态存活下不再参与存活判定（活 PID 不救活陈旧 beat），
//   仅 active 列表/find-session registry 富化间接用；保留产出以兼容现有消费者。
// - deadLocalSids：合规 shape 但 pid 已死的 sessionId 集（本机崩溃进程，§6.0 快路径“即时 DEAD”输入）
// - jsonFiles：目录里的 .json 文件总数
// - shaped：解析出期望结构（sessionId + 数字 pid）的记录数（不论存活）
function scanRegistry() {
  const dir = join(claudeConfigDir(), 'sessions')
  let names
  try { names = readdirSync(dir) } catch { return { active: [], aliveSids: new Set(), deadLocalSids: new Set(), jsonFiles: 0, shaped: 0 } }
  const active = []
  const aliveSids = new Set()
  const deadLocalSids = new Set()
  let jsonFiles = 0
  let shaped = 0
  for (const n of names) {
    if (!n.endsWith('.json')) continue
    jsonFiles++
    let rec
    try { rec = JSON.parse(readFileSync(join(dir, n), 'utf8')) } catch { continue }
    if (!rec || !rec.sessionId || !Number.isInteger(rec.pid) || rec.pid <= 0) continue
    shaped++
    if (!isAlive(rec.pid)) { deadLocalSids.add(rec.sessionId); continue }
    aliveSids.add(rec.sessionId)
    active.push({ pid: rec.pid, sessionId: rec.sessionId, cwd: rec.cwd })
  }
  return { active, aliveSids, deadLocalSids, jsonFiles, shaped }
}
export function activeSessions() {
  return scanRegistry().active
}
// 本机 PID 快路径（§6.0）：单次注册表扫描给出本机存活/崩溃会话集，供存活态判定再叠加 beat 新鲜度。
// 注意：不按 cwd/作用域过滤——作用域已由枚举根（listFresh 扫 .self 目录）负责，此处只贡献 sid→pid 存活事实。
export function localPidLiveness() {
  const { aliveSids, deadLocalSids } = scanRegistry()
  return { aliveSids, deadLocalSids }
}
// 注册表里有 .json 文件但无一具备期望结构 → 疑似平台升级改了格式（就地变更可测；
// 整目录被移动/改名则不可测，按"无人"处理）。供 list 给出降级提示，收发不受影响。
export function registryLooksStale() {
  const { jsonFiles, shaped } = scanRegistry()
  return jsonFiles > 0 && shaped === 0
}
// 二态存活（§6.0）：由 listFresh 记录 + 本机 PID 快路径推导。在线 ⟺ 'ENGAGED'，离线 ⟺ 'DEAD'。
//  · 本机崩溃 PID（deadLocalSids）→ 即时 DEAD（保旧 FS 行为，用户明确保留）。
//  · 否则纯按 beat 新鲜度（单一 livenessTtl 窗口）：新鲜 = ENGAGED，否则 = DEAD。
// 删 AMBIGUOUS 中间态与 aliveSids 救活路径：合并 server 每 15s 必 beat（含推送泵），
// beat 陈旧 ⟺ server 死，「本机活 PID + 陈旧 beat」不再保守视活——server 死就是离线（核心语义反转）。
// 注：在线 token 暂用 'ENGAGED'（兼容 find-session 三态展示表）；阶段6 随展示重构改名 'ONLINE'。
// 第三参 aliveSids 已退役（存活逻辑不读），保留入参以兼容现有调用点（find-session/heartbeat）。
export function aliveStateFromRec(rec, _aliveSids, deadLocalSids) {
  if (deadLocalSids.has(rec.sid)) return 'DEAD'
  const fresh = rec.ageMs !== null && rec.ageMs < livenessTtl() * 1000
  return fresh ? 'ENGAGED' : 'DEAD'
}
// §6.0 枚举倒置：真值源 = SessionStore.listFresh()（扫作用域内 self 记录），PID 注册表退为本机 DEAD 快路径。
// 破除 lastBeatMs→onlineAliases→aliveState→lastBeatMs 循环：本函数只依赖 listFresh + 同步 PID 扫描，不回调 heartbeat。
// 返回在线（!= DEAD ≡ ENGAGED）会话。joinedAt 取记录 ts（listFresh 可能不带 → null）。
export async function onlineAliases() {
  const fresh = await getSessionStore().listFresh()
  const { aliveSids, deadLocalSids } = localPidLiveness()
  return fresh
    .filter((rec) => aliveStateFromRec(rec, aliveSids, deadLocalSids) !== 'DEAD')
    .map((rec) => ({ alias: rec.alias, sid: rec.sid, joinedAt: rec.ts ?? rec.joinedAt ?? null }))
}
