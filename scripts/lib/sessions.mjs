import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { neighborsDir, neighborsDirFor, selfFile } from './paths.mjs'
import { readJson } from './store.mjs'

export function claudeConfigDir() {
  return process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
}
function isAlive(pid) {
  try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' }
}
// 单次扫描 PID 注册表，同时给出健康度：
// - active：活跃记录（合规 shape + pid 存活）
// - jsonFiles：目录里的 .json 文件总数
// - shaped：解析出期望结构（sessionId + 数字 pid）的记录数（不论存活）
function scanRegistry() {
  const dir = join(claudeConfigDir(), 'sessions')
  let names
  try { names = readdirSync(dir) } catch { return { active: [], jsonFiles: 0, shaped: 0 } }
  const active = []
  let jsonFiles = 0
  let shaped = 0
  for (const n of names) {
    if (!n.endsWith('.json')) continue
    jsonFiles++
    let rec
    try { rec = JSON.parse(readFileSync(join(dir, n), 'utf8')) } catch { continue }
    if (!rec || !rec.sessionId || !Number.isInteger(rec.pid) || rec.pid <= 0) continue
    shaped++
    if (!isAlive(rec.pid)) continue
    active.push({ pid: rec.pid, sessionId: rec.sessionId, cwd: rec.cwd })
  }
  return { active, jsonFiles, shaped }
}
export function activeSessions() {
  return scanRegistry().active
}
// 注册表里有 .json 文件但无一具备期望结构 → 疑似平台升级改了格式（就地变更可测；
// 整目录被移动/改名则不可测，按"无人"处理）。供 list 给出降级提示，收发不受影响。
export function registryLooksStale() {
  const { jsonFiles, shaped } = scanRegistry()
  return jsonFiles > 0 && shaped === 0
}
export function onlineAliases() {
  const ours = neighborsDir()
  const out = []
  for (const s of activeSessions()) {
    if (!s.cwd) continue
    let nd
    try { nd = neighborsDirFor(s.cwd) } catch { continue }
    if (nd !== ours) continue
    const self = readJson(selfFile(s.sessionId))
    if (self?.alias) out.push({ alias: self.alias, sid: s.sessionId, joinedAt: self.ts })
  }
  return out
}
