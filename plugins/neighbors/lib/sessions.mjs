import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { getLivenessStore } from './storage/index.mjs'
import { heartbeatTtl, sessionDeadTtl } from './config.mjs'

export function claudeConfigDir() {
  return process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
}
function isAlive(pid) {
  try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' }
}
// 单次扫描 PID 注册表，同时给出健康度：
// - active：活跃记录（合规 shape + pid 存活）
// - aliveSids：活跃记录的 sessionId 集（本机存活进程，§6.0 快路径“可寻址/ENGAGED”输入）
// - deadLocalSids：合规 shape 但 pid 已死的 sessionId 集（本机崩溃进程，§6.0 快路径“瞬时 DEAD”输入）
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
// 三态存活（§6.0/§6c）：由 listFresh 记录 + 本机 PID 快路径推导。可寻址 ⟺ != DEAD（§6c：可寻址 ≠ ENGAGED）。
// 本机崩溃 PID → 瞬时 DEAD（保旧 FS 行为）；本机存活 PID → 可寻址（beat 新鲜=ENGAGED，否则=AMBIGUOUS:空闲/卡死）；
// 无本机 PID（跨机/注册表已清）→ 纯按 beat 新鲜度：新鲜=ENGAGED，宽窗内=AMBIGUOUS，超宽窗=DEAD。
export function aliveStateFromRec(rec, aliveSids, deadLocalSids) {
  if (deadLocalSids.has(rec.sid)) return 'DEAD'
  const fresh = rec.ageMs !== null && rec.ageMs < heartbeatTtl() * 1000
  if (aliveSids.has(rec.sid)) return fresh ? 'ENGAGED' : 'AMBIGUOUS'
  if (rec.ageMs === null) return 'DEAD'
  if (fresh) return 'ENGAGED'
  if (rec.ageMs < sessionDeadTtl() * 1000) return 'AMBIGUOUS'
  return 'DEAD'
}
// §6.0 枚举倒置：真值源 = LivenessStore.listFresh()（扫作用域内 .self），PID 注册表退为本机 DEAD 快路径。
// 破除 lastBeatMs→onlineAliases→aliveState→lastBeatMs 循环：本函数只依赖 listFresh + 同步 PID 扫描，不回调 heartbeat。
// 返回 != DEAD 的可寻址会话（§6c）。joinedAt 取记录 ts（listFresh 可能不带 → null）。
export async function onlineAliases() {
  const fresh = await getLivenessStore().listFresh()
  const { aliveSids, deadLocalSids } = localPidLiveness()
  return fresh
    .filter((rec) => aliveStateFromRec(rec, aliveSids, deadLocalSids) !== 'DEAD')
    .map((rec) => ({ alias: rec.alias, sid: rec.sid, joinedAt: rec.ts ?? rec.joinedAt ?? null }))
}
