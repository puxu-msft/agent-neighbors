import { mkdirSync, existsSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { execFileSync } from 'node:child_process'

const ALIAS_RE = /^[a-z0-9-]+$/
const SID_RE = /^[A-Za-z0-9_-]+$/
export function assertAlias(alias) {
  if (typeof alias !== 'string' || !ALIAS_RE.test(alias)) throw new Error(`非法别名（仅允许小写字母数字与连字符）：${alias}`)
  return alias
}
export function assertSid(sid) {
  if (typeof sid !== 'string' || !SID_RE.test(sid)) throw new Error(`非法 session_id：${sid}`)
  return sid
}

function envStartDir() {
  return process.env.NEIGHBORS_PROJECT_DIR || process.env.CLAUDE_PROJECT_DIR || process.cwd()
}
function gitRoot(dir) {
  try {
    return execFileSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null
  } catch { return null }
}
function firstClaudeAlong(root, end) {
  const rel = relative(root, end)
  if (rel.startsWith('..')) return null
  let dir = root
  const chain = [root]
  if (rel) for (const p of rel.split(sep)) { dir = join(dir, p); chain.push(dir) }
  for (const d of chain) if (existsSync(join(d, '.claude'))) return d
  return null
}
export function neighborsDirFor(startDir) {
  const root = gitRoot(startDir)
  if (root) return join(firstClaudeAlong(root, startDir) || root, '.claude', 'neighbors')
  return join(startDir, '.claude', 'neighbors')
}
const _cache = new Map()
export function neighborsDir() {
  if (process.env.NEIGHBORS_DIR) return process.env.NEIGHBORS_DIR
  const key = envStartDir()
  if (!_cache.has(key)) _cache.set(key, neighborsDirFor(key))
  return _cache.get(key)
}
export function broadcastDir() { return join(neighborsDir(), 'broadcast') }
export function broadcastTmpDir() { return join(broadcastDir(), '.tmp') }
export function inboxDir(alias) { return join(neighborsDir(), 'inbox', assertAlias(alias)) }
export function inboxNew(alias) { return join(inboxDir(alias), 'new') }
export function inboxCur(alias) { return join(inboxDir(alias), 'cur') }
export function inboxTmp(alias) { return join(inboxDir(alias), 'tmp') }
export function statusFile(alias) { return join(neighborsDir(), 'status', `${assertAlias(alias)}.json`) }
export function selfFile(sid) { return join(neighborsDir(), '.self', `${assertSid(sid)}.json`) }
export function cursorFile(sid) { return join(neighborsDir(), '.cursors', `${assertSid(sid)}.json`) }
export function contFile(sid) { return join(neighborsDir(), '.cursors', `${assertSid(sid)}.cont.json`) }
// 仅供测试/显式初始化；运行时由写原语自建目录，不在热路径调用。
export function ensureDirs() {
  for (const p of [broadcastTmpDir(), join(neighborsDir(), 'status'),
    join(neighborsDir(), '.self'), join(neighborsDir(), '.cursors')]) {
    mkdirSync(p, { recursive: true })
  }
}
// 仅供测试/显式初始化；运行时由写原语自建目录，不在热路径调用。
export function ensureInbox(alias) {
  for (const p of [inboxTmp(alias), inboxNew(alias), inboxCur(alias)]) mkdirSync(p, { recursive: true })
}
