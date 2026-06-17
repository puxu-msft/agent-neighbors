import { mkdirSync, existsSync, realpathSync } from 'node:fs'
import { join, relative, sep, dirname, posix } from 'node:path'
import { execFileSync } from 'node:child_process'
import { neighborsScope } from './config.mjs'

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
  return process.env.NEIGHBORS_PROJECT_DIR || process.env.CLAUDE_PROJECT_DIR || process.cwd()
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
export function neighborsDirFor(startDir) {
  if (neighborsScope() === 'repo') {
    const root = gitCommonRoot(startDir)
    if (root) return join(root, '.claude', 'neighbors') // repo 作用域：仓库公共根，整库共享（不走 firstClaudeAlong）
    // 非 git → 落到默认逻辑
  }
  const root = gitRoot(startDir)
  if (root) return join(firstClaudeAlong(root, startDir) || root, '.claude', 'neighbors')
  return join(startDir, '.claude', 'neighbors')
}
const _cache = new Map()
export function neighborsDir() {
  if (process.env.NEIGHBORS_DIR) return process.env.NEIGHBORS_DIR
  const start = envStartDir()
  const key = `${neighborsScope()}|${start}`
  if (!_cache.has(key)) _cache.set(key, neighborsDirFor(start))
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
// channel 推送游标（独立于投递游标 cursorFile）：记录已推入 <channel> 的广播/信箱最大 id，防重推。
export function chanCursorFile(sid) { return join(neighborsDir(), '.cursors', `${assertSid(sid)}.chan.json`) }
export function contFile(sid) { return join(neighborsDir(), '.cursors', `${assertSid(sid)}.cont.json`) }
// channel server 存活标记：operational(已武装监听)时周期刷新；TTL 内视为"channel 在投递"，idle-rewake 据此让位。
export function channelLiveFile(sid) { return join(neighborsDir(), '.channel', `${assertSid(sid)}.live`) }
// idle-watcher 单例 pidfile 与提醒节流打点文件。
export function watchDir() { return join(neighborsDir(), '.watch') }
export function watchPidFile(sid) { return join(watchDir(), `${assertSid(sid)}.pid`) }
export function nudgeFile(sid) { return join(watchDir(), `${assertSid(sid)}.nudge`) }
// 别名原子认领存储（§7a）：.claims/<alias>.json,经 KVStore 的 ns:alias。独立键空间,与资源锁物理隔离
// （不再寄生 locksDir）；createIfAbsent 跨机互斥 + casDelete lease 守卫回收。
export function aliasClaimDir() { return join(neighborsDir(), '.claims') }
export function aliasClaimFile(alias) { return join(aliasClaimDir(), `${assertAlias(alias)}.json`) }
// 资源区段锁存储：locks/<lockId>.json；.cap 子目录存捕获-rename 的中转名（A2 偷锁）。
export function locksDir() { return join(neighborsDir(), 'locks') }
export function lockCapDir() { return join(locksDir(), '.cap') }
// 锁订阅存储：locksub/<lockId>/<sid>.json（每订阅者一文件，含 alias/ts 供 FIFO 与 DEAD 校验）。
export function lockSubRoot() { return join(neighborsDir(), 'locksub') }
export function lockSubDir(id) { return join(lockSubRoot(), assertWaitId(id)) }
export function lockSubFile(id, sid) { return join(lockSubDir(id), `${assertSid(sid)}.json`) }
// transient lock/reply 等待记录：.waits/<sid>/<id>.json；.resolved 子目录存 lock-free 唤醒呈现标记。
// wait id 形如 lock-<16hex> / reply-<ref>，白名单守卫防穿越（同 SID/ALIAS 风格）。
const WAIT_ID_RE = /^[A-Za-z0-9_-]+$/
export function assertWaitId(id) {
  if (typeof id !== 'string' || !WAIT_ID_RE.test(id)) throw new Error(`非法 wait id（仅允许字母数字、连字符与下划线）：${id}`)
  return id
}
export function waitsDir() { return join(neighborsDir(), '.waits') }
export function waitsSessionDir(sid) { return join(waitsDir(), assertSid(sid)) }
export function waitFile(sid, id) { return join(waitsSessionDir(sid), `${assertWaitId(id)}.json`) }
export function waitResolvedDir(sid) { return join(waitsSessionDir(sid), '.resolved') }
export function waitResolvedFile(sid, id) { return join(waitResolvedDir(sid), `${assertWaitId(id)}.json`) }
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
