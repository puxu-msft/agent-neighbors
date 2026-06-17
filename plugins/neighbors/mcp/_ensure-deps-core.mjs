// 运行时依赖安装核心（C′ 范式命门）—— node: 零依赖，仅引 lib/depskey（亦零第三方）。
//
// 单一真源：把「装依赖进 ${CLAUDE_PLUGIN_DATA}/node_modules + 写哨兵」这套逻辑收成一个可复用函数，
// 由两个消费者共用、防漂移：
//   ① SessionStart 钩子 scripts/ensure-deps.mjs —— 预热（让常态会话秒启）。
//   ② MCP bootstrap mcp/_bootstrap.mjs —— **主动确保者**：缺哨兵时自己装，不被动赌钩子先赢竞态。
//
// 为何主动确保而非被动等待（修复头号竞态硬伤）：CC 与 SessionStart 钩子**并发**启动 MCP server
// （N=13 自然实验实证，Δ 双向跨零），bootstrap 只「轮询哨兵 28s 等不到就 exit(1)」是被动 waiter——
// 钩子没跑到 / 冷装超时 / 多会话抢锁失败时，会话内零前进、死锁到要人手动跑。让需要依赖的进程（持有
// CLAUDE_PLUGIN_DATA、本就会进 DATA 分支的 bootstrap）自己负责生产依赖，竞态就不再是正确性依赖。
//
// 与 lib 解耦：本核心是「让依赖可用」的引导路径，刻意只依赖 node: + depskey，绝不引 lib 域逻辑，
// 避免未来某 lib 文件新增第三方 import 把引导路径拖崩。install-mutex 语义本异于 advisory 资源锁，
// 故锁就地 node: 实现（pid+TTL 自愈，防持锁者崩死锁）。
import {
  existsSync, mkdirSync, readFileSync, writeFileSync, rmSync, copyFileSync, openSync, closeSync, statSync,
} from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { depsKey, sentinelName } from '../lib/depskey.mjs'

// 锁的回收双闸：① `pidAlive(owner)` 是**主闸**——持锁者被 SIGTERM 杀死（含 CC 在 28s 连接预算到点掐断
// 正在 npm ci 的 server，此时同步 execFileSync 被信号直接终结、`rmSync(LOCK)` 来不及跑、锁残留死 pid）后，
// 下一进程凭 `!pidAlive` **立即**接管。这覆盖最常见的「死亡」情形。② TTL 是**副闸**，只兜「持锁者活着但卡死
// （npm 拉包 hang，pidAlive 仍 true）」这一罕见情形。TTL 刻意设大（120s > 任何调用方等锁预算）是**保守取舍**：
// 宁可 wedge 恢复慢，也绝不误抢一个**正在合法慢装**的持锁者——否则两进程同目录并发 `npm ci` 会写坏 node_modules。
// 故别为「让 TTL 在 28s/60s 预算内触发」而调小它：那会把罕见的 wedge 恢复加速，却引入更糟的并发安装损坏风险。
const LOCK_TTL_MS = 120000
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function pidAlive(pid) {
  try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' }
}

// 默认安装器：npm ci 只装 dependencies（+optional），不拖开发期依赖。stdout 丢弃（钩子不应混入非 JSON），
// 错误 → stderr（CC --debug 可见）。可注入替身以便测试不跑真 npm（见 install 选项）。
function defaultNpmInstall(data) {
  execFileSync('npm', ['ci', '--omit=dev', '--no-audit', '--no-fund'], {
    cwd: data, stdio: ['ignore', 'ignore', 'inherit'],
  })
}

// 确保 ${data}/node_modules 装好当前 lockfile 对应依赖并写哨兵。幂等、并发安全（pid+TTL 锁串行化 N 会话）。
// 返回状态字符串（调用方据此映射退出码 / 就绪判定）：
//   'skipped'   无 data（本地 dev）或无 lockfile —— 无需引导，依赖另有来源。
//   'ready'     哨兵已在 —— O(1) no-op，绝不建 node_modules。
//   'installed' 本进程持锁装成功并写哨兵。
//   'waited'    抢锁期间他人装完（见哨兵）—— 已就绪。
//   'timeout'   等锁超时仍无哨兵（他人在装但没在预算内完成）—— 未就绪，下次重试。
//   'failed'    本进程持锁但安装抛错 —— 已清半成品 node_modules、未写哨兵，下次重试。
export async function ensureDepsInstalled({
  pluginRoot,
  data = process.env.CLAUDE_PLUGIN_DATA,
  waitDeadlineMs = 60000,
  install = defaultNpmInstall,
} = {}) {
  if (!data) return 'skipped' // 本地 dev：依赖在仓库 node_modules，无需引导
  const key = depsKey(pluginRoot)
  if (!key) return 'skipped' // 无 lockfile：无从校验，跳过

  const sentinel = join(data, sentinelName(key))
  if (existsSync(sentinel)) return 'ready' // 稳态：已装

  mkdirSync(data, { recursive: true })
  const LOCK = join(data, '.deps.lock')

  const writeLock = () => { const fd = openSync(LOCK, 'wx'); writeFileSync(fd, String(process.pid)); closeSync(fd) }
  const tryLock = () => {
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

  // 抢锁；抢不到则等他人装完（见哨兵即就绪）或超时放弃（不阻死，调用方下次重试）。
  const waitUntil = Date.now() + waitDeadlineMs
  while (!tryLock()) {
    if (existsSync(sentinel)) return 'waited'
    if (Date.now() > waitUntil) return 'timeout'
    await sleep(200)
  }

  // 持锁。装依赖 → 成功写哨兵；失败清半成品。无论成败，退出前删锁。
  let result = 'failed'
  try {
    if (existsSync(sentinel)) {
      result = 'waited' // 抢锁瞬间他人刚装完
    } else {
      copyFileSync(join(pluginRoot, 'package.json'), join(data, 'package.json'))
      copyFileSync(join(pluginRoot, 'package-lock.json'), join(data, 'package-lock.json'))
      install(data)
      writeFileSync(sentinel, new Date().toISOString()) // 仅成功才写哨兵
      result = 'installed'
    }
  } catch (e) {
    process.stderr.write(`[neighbors] ensure-deps 安装失败：${e.message}\n`)
    try { rmSync(join(data, 'node_modules'), { recursive: true, force: true }) } catch { /* noop */ }
    result = 'failed'
  }
  rmSync(LOCK, { force: true })
  return result
}
