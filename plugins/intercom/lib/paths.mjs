import { existsSync, realpathSync } from 'node:fs'
import { join, relative, sep, dirname, posix } from 'node:path'
import { execFileSync } from 'node:child_process'
import { intercomScope } from './config.mjs'

// 零依赖白名单校验（防路径穿越）。paths.mjs 被钩子裸跑加载，故不引 npm 依赖。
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
// 锁资源前缀规范化（单点；acquire/release/overlap/哈希全走它）。白名单 → normalize → normalize 后才验逃逸。
export function canonicalizeResource(raw) {
  if (typeof raw !== 'string') throw new Error('resource 必须是字符串')
  const s0 = raw.trim()
  if (!s0) throw new Error('resource 不能为空')
  if (!/^[A-Za-z0-9._/\\-]+$/.test(s0)) throw new Error(`resource 含非法字符：${raw}`)
  if (s0.replace(/\\/g, '/').startsWith('/')) throw new Error('resource 必须是仓库相对路径（不可绝对）')
  const s = posix.normalize(s0.replace(/\\/g, '/')).replace(/\/+$/, '')
  if (s === '' || s === '.') throw new Error('resource 不能是仓库根')
  if (s === '..' || s.startsWith('../')) throw new Error('resource 不可逃出仓库')
  return s
}

// op 命名空间名校验：扁平标识符，禁 `/`（防与 path 级联语义混）与 `:`（防与 lockId 的 'op:' 前缀撞 → 跨域 id 不重叠）。
const OP_NAME_RE = /^[A-Za-z0-9._-]+$/
export function canonicalizeOp(raw) {
  if (typeof raw !== 'string') throw new Error('op 必须是字符串')
  const s = raw.trim()
  if (!s) throw new Error('op 不能为空')
  if (!OP_NAME_RE.test(s)) throw new Error(`op 含非法字符（仅允许字母数字、点、下划线、连字符；禁 / 与 :）：${raw}`)
  return s
}

// 锁目标规范化：恰填 op/path 之一 → {ns, canonical}。ns ∈ 'op'|'path'，两命名空间独立（跨域永不冲突）。
export function canonicalizeTarget({ op, path } = {}) {
  const hasOp = op != null && op !== '', hasPath = path != null && path !== ''
  if (hasOp === hasPath) throw new Error('锁目标须恰填 op 或 path 之一')
  return hasOp
    ? { ns: 'op', canonical: canonicalizeOp(op) }
    : { ns: 'path', canonical: canonicalizeResource(path) }
}

function envStartDir() {
  return process.env.INTERCOM_PROJECT_DIR || process.env.CLAUDE_PROJECT_DIR || process.cwd()
}
function gitRoot(dir) {
  try {
    return execFileSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null
  } catch { return null }
}
// repo 作用域锚点：git 公共目录（worktree 指向主仓库 .git）的父 = 仓库根，主检出与所有 worktree 一致。
function gitCommonRoot(dir) {
  try {
    const cd = execFileSync('git', ['-C', dir, 'rev-parse', '--path-format=absolute', '--git-common-dir'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    return cd ? realpathSync(dirname(cd)) : null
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
export function intercomDirFor(startDir) {
  if (intercomScope() === 'repo') {
    const root = gitCommonRoot(startDir)
    if (root) return join(root, '.claude', 'intercom') // repo 作用域：仓库公共根，整库共享（不走 firstClaudeAlong）
    // 非 git → 落到默认逻辑
  }
  const root = gitRoot(startDir)
  if (root) return join(firstClaudeAlong(root, startDir) || root, '.claude', 'intercom')
  return join(startDir, '.claude', 'intercom')
}
const _cache = new Map()
export function intercomDir() {
  if (process.env.INTERCOM_DIR) return process.env.INTERCOM_DIR
  const start = envStartDir()
  const key = `${intercomScope()}|${start}`
  if (!_cache.has(key)) _cache.set(key, intercomDirFor(start))
  return _cache.get(key)
}
