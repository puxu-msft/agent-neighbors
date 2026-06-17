// SessionStart 首位钩子：确保运行时依赖装进 ${CLAUDE_PLUGIN_DATA}/node_modules（C′ 范式）。
//
// node: 零依赖（依赖尚未装，绝不能 import 第三方；lib/depskey 亦零第三方）。哨兵 = sha256(package-lock).slice16；
// 哨兵在 = O(1) no-op。缺 → pid+TTL 自愈锁串行化 N 并发会话，持锁者把 package*.json 拷进 PLUGIN_DATA 跑
// `npm ci --omit=dev` → 仅成功才写哨兵；失败清半成品 node_modules + 不写哨兵 + 非零退出（下会话重试）。
//
// 自包含安装锁（不复用 lib/locks.mjs）：ensure-deps 是「让依赖可用」的命门引导路径，若因某 lib 文件将来
// 新增第三方 import 而连模块加载都失败，则整插件死。故锁就地 node: 实现，与 lib 解耦；且 install-mutex
// 语义本就异于 neighbors 的 advisory 资源锁。
import {
  existsSync, mkdirSync, readFileSync, writeFileSync, rmSync, copyFileSync, openSync, closeSync, statSync,
} from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { depsKey, sentinelName } from '../lib/depskey.mjs'

const HERE = dirname(fileURLToPath(import.meta.url)) // .../plugins/neighbors/scripts
const PLUGIN_ROOT = dirname(HERE) // .../plugins/neighbors
const DATA = process.env.CLAUDE_PLUGIN_DATA

// 无 CLAUDE_PLUGIN_DATA = 本地 dev（依赖在仓库 node_modules，无需引导）→ 直接退出。
if (!DATA) process.exit(0)

const key = depsKey(PLUGIN_ROOT)
if (!key) process.exit(0) // 无 lockfile：无从校验，跳过

const sentinel = join(DATA, sentinelName(key))
if (existsSync(sentinel)) process.exit(0) // 稳态：已装，O(1) no-op

mkdirSync(DATA, { recursive: true })

const LOCK = join(DATA, '.deps.lock')
const LOCK_TTL_MS = 120000
const WAIT_DEADLINE_MS = 60000

function pidAlive(pid) {
  try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' }
}
function sleep(ms) {
  // node: 无依赖阻塞 sleep（钩子是独立短命进程，阻塞无碍）。
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}
function writeLock() { const fd = openSync(LOCK, 'wx'); writeFileSync(fd, String(process.pid)); closeSync(fd) }
function tryLock() {
  try { writeLock(); return true } catch (e) {
    if (e.code !== 'EEXIST') throw e
    // 锁在：持锁者死或 TTL 过期 → 接管（删旧锁重抢一次；竞争失败则下轮重试）。
    try {
      const owner = Number(readFileSync(LOCK, 'utf8').trim())
      const stale = !pidAlive(owner) || (Date.now() - statSync(LOCK).mtimeMs > LOCK_TTL_MS)
      if (stale) { rmSync(LOCK, { force: true }); writeLock(); return true }
    } catch { /* 竞争中被他人接管/删除 */ }
    return false
  }
}

// 抢锁；抢不到则等他人装完（见哨兵即退）或超时放弃（不阻死会话，下次重试）。
const waitUntil = Date.now() + WAIT_DEADLINE_MS
while (!tryLock()) {
  if (existsSync(sentinel)) process.exit(0)
  if (Date.now() > waitUntil) {
    process.stderr.write('[neighbors] ensure-deps 等锁超时；本会话不装（下次重试）。\n')
    process.exit(0)
  }
  sleep(200)
}

// 持锁。装依赖 → 成功写哨兵；失败清半成品。无论成败，退出前删锁。
let ok = false
try {
  if (existsSync(sentinel)) {
    ok = true // 抢锁瞬间他人刚装完
  } else {
    copyFileSync(join(PLUGIN_ROOT, 'package.json'), join(DATA, 'package.json'))
    copyFileSync(join(PLUGIN_ROOT, 'package-lock.json'), join(DATA, 'package-lock.json'))
    // --omit=dev：只装 dependencies（+optionalDependencies），不拖 esbuild/test 等开发期依赖。
    // npm 输出 → ignore（SessionStart 钩子 stdout 不应混入非 JSON）；错误 → stderr（CC --debug 可见）。
    execFileSync('npm', ['ci', '--omit=dev', '--no-audit', '--no-fund'], { cwd: DATA, stdio: ['ignore', 'ignore', 'inherit'] })
    writeFileSync(sentinel, new Date().toISOString()) // 仅成功才写哨兵
    ok = true
  }
} catch (e) {
  process.stderr.write(`[neighbors] ensure-deps 安装失败：${e.message}\n`)
  try { rmSync(join(DATA, 'node_modules'), { recursive: true, force: true }) } catch { /* noop */ }
}
rmSync(LOCK, { force: true })
process.exit(ok ? 0 : 1)
