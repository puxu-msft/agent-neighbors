// 运行时依赖安装核心（C′ 范式命门）—— node: 零依赖，仅引 lib/depskey（亦零第三方）。
//
// 单一真源：把「装依赖进 ${CLAUDE_PLUGIN_DATA}/node_modules + 写哨兵」这套逻辑收成一个可复用函数，
// 由两个消费者共用、防漂移：
//   ① SessionStart 钩子 scripts/ensure-deps.mjs —— 预热（让常态会话秒启）。
//   ② MCP bootstrap mcp/_bootstrap.mjs —— **主动确保者**：缺哨兵时自己装，不被动赌钩子先赢竞态。
//
// 为何主动确保而非被动等待：CC 与 SessionStart 钩子**并发**启动 MCP server，bootstrap 只轮询哨兵
// 会死锁到要人手动跑。让需要依赖的进程（持有 CLAUDE_PLUGIN_DATA）自己负责生产依赖，竞态就不再是正确性依赖。
//
// install-mutex 语义本异于 advisory 资源锁，故锁就地 node: 实现（pid+TTL 自愈，防持锁者崩死锁）。
import {
  existsSync, mkdirSync, readFileSync, writeFileSync, rmSync, copyFileSync, openSync, closeSync, statSync,
} from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { depsKey, sentinelName } from '../lib/depskey.mjs'

// 锁的回收双闸：① pidAlive(owner) 主闸（持锁者被杀 → 下一进程立即接管）；② TTL 副闸（持锁者活着但卡死）。
// TTL 刻意设大（120s > 任何调用方等锁预算）：宁可 wedge 恢复慢，也绝不误抢一个正在合法慢装的持锁者
//（否则两进程同目录并发 npm ci 会写坏 node_modules）。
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
//   'skipped' 无 data（本地 dev）或无 lockfile；'ready' 哨兵已在；'installed' 本进程装成功；
//   'waited' 抢锁期间他人装完；'timeout' 等锁超时仍无哨兵；'failed' 本进程持锁但安装抛错。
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
    process.stderr.write(`[codex-subagent] ensure-deps 安装失败：${e.message}\n`)
    try { rmSync(join(data, 'node_modules'), { recursive: true, force: true }) } catch { /* noop */ }
    result = 'failed'
  }
  rmSync(LOCK, { force: true })
  return result
}
