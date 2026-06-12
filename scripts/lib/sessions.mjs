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
export function activeSessions() {
  const dir = join(claudeConfigDir(), 'sessions')
  let names
  try { names = readdirSync(dir) } catch { return [] }
  const out = []
  for (const n of names) {
    if (!n.endsWith('.json')) continue
    let rec
    try { rec = JSON.parse(readFileSync(join(dir, n), 'utf8')) } catch { continue }
    if (!rec || !rec.sessionId || typeof rec.pid !== 'number') continue
    if (!isAlive(rec.pid)) continue
    out.push({ pid: rec.pid, sessionId: rec.sessionId, cwd: rec.cwd })
  }
  return out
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
