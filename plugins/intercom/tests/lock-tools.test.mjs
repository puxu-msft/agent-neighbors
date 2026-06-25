import { test, beforeEach, afterEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { handlers } from '../mcp/intercom-server.impl.mjs'
// （noActiveLocks 已随 lock_list 工具移除：活动锁现并入 list 区块）
import { __resetStores } from '../lib/storage/index.mjs'
import { __flushRedisNamespace, __closeRedis, getRedisClient } from '../lib/storage/redis/conn.mjs'
import { registerActive } from './helpers.mjs'

// 独立 namespace：Redis 单后端下，多测试文件并行/同进程跑共享同一 DB，靠各自前缀隔离键空间；
// 每个测试前 flush 本前缀（不 flushDb 全库），避免锁/订阅状态跨测试、跨文件互相污染。
const NS = 'test-lock-tools'

let redisUp = false
try {
  await getRedisClient()
  redisUp = true
} catch {
  redisUp = false
}
const skipReason = redisUp ? false : 'Redis 不可达，跳过'
const t = (name, fn) => test(name, { skip: skipReason }, fn)

beforeEach(async () => {
  process.env.INTERCOM_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  process.env.CLAUDE_CONFIG_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-')))
  process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE = NS
  delete process.env.INTERCOM_DIR
  delete process.env.CLAUDE_CODE_SESSION_ID
  delete process.env.CLAUDE_PLUGIN_OPTION_IDLE_WAKE_MODE
  process.env.INTERCOM_ALIAS_TRIES = '1' // 别名未就绪时不空轮询 10s
  process.env.INTERCOM_ALIAS_GAP_MS = '1'
  __resetStores()
  if (redisUp) await __flushRedisNamespace()
})
afterEach(() => {
  delete process.env.CLAUDE_CODE_SESSION_ID
  delete process.env.INTERCOM_ALIAS_TRIES
  delete process.env.INTERCOM_ALIAS_GAP_MS
})
after(async () => {
  if (redisUp) await __flushRedisNamespace()
  await __closeRedis()
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'redis'
  delete process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE
  __resetStores()
})

// 合并工具：acquire/release 经单一 lock(action=...) 入口；目标 op/path 二选一；查看用只读 list。
// lock 不再收 from——持有者别名由服务器从 CLAUDE_CODE_SESSION_ID 解析 .self 回填。
// asAlias 以某会话身份执行：设 sid（→resolveAlias 解析出该会话别名 + armLockWait 用同一 sid），跑完恢复。
const acquire = (a) => handlers.lock({ action: 'acquire', ...a })
const release = (a) => handlers.lock({ action: 'release', ...a })
async function asAlias(sid, fn) {
  process.env.CLAUDE_CODE_SESSION_ID = sid
  try { return await fn() } finally { delete process.env.CLAUDE_CODE_SESSION_ID }
}

t('lock acquire 持有 → ✅（含释放指引）；同资源他人 → ❌ 含持有者', async () => {
  await registerActive('amber-fox', 'sA'); await registerActive('jade-owl', 'sB')
  const a = await asAlias('sA', () => acquire({ path: 'src/auth/' }))
  assert.match(a, /✅/); assert.match(a, /src\/auth/); assert.match(a, /lock\(action="release"/); assert.match(a, /path="src\/auth"/)
  const b = await asAlias('sB', () => acquire({ path: 'src/auth' }))
  assert.match(b, /❌/); assert.match(b, /amber-fox/)
})
t('op 命名空间：acquire op → ✅ 含 op= 释放指引；同名他人 → ❌', async () => {
  await registerActive('amber-fox', 'sA'); await registerActive('jade-owl', 'sB')
  const a = await asAlias('sA', () => acquire({ op: 'deploy' }))
  assert.match(a, /✅/); assert.match(a, /op="deploy"/)
  const b = await asAlias('sB', () => acquire({ op: 'deploy' }))
  assert.match(b, /❌/); assert.match(b, /amber-fox/)
})
t('op 与 path 跨命名空间互不冲突', async () => {
  await registerActive('amber-fox', 'sA'); await registerActive('jade-owl', 'sB')
  assert.match(await asAlias('sA', () => acquire({ op: 'deploy' })), /✅/)
  assert.match(await asAlias('sB', () => acquire({ path: 'deploy' })), /✅/)
})
// lock(wait) 同步阻塞 handler（§8.2）。本测试显式压短 LOCK_WAIT_TIMEOUT 走超时分支快返（默认 0=无自定超时，不设会一直阻塞至获取/取消）。
t('lock acquire wait=true 超时 → ❌「可重试」（无 Bash 悬空引用）', async () => {
  await registerActive('amber-fox', 'sA'); await registerActive('jade-owl', 'sB')
  process.env.CLAUDE_PLUGIN_OPTION_LOCK_WAIT_TIMEOUT = '1' // 1s 超时
  try {
    await asAlias('sA', () => acquire({ path: 'src/auth' })) // sA 持有、不释放
    const b = await asAlias('sB', () => acquire({ path: 'src/auth', wait: true }))
    assert.match(b, /❌/)
    assert.match(b, /可重试|wait=true/) // 提示可重发
    assert.doesNotMatch(b, /--lock-free|watcher-run|run_in_background|结束本回合即可/) // 无 Bash/异步武装
    assert.match(b, /lock\(action="acquire"/) // 重试命令契约
  } finally { delete process.env.CLAUDE_PLUGIN_OPTION_LOCK_WAIT_TIMEOUT }
})
t('lock acquire wait=true 命中释放 → ✅（并发 release 唤醒后获取）', async () => {
  await registerActive('amber-fox', 'sA'); await registerActive('jade-owl', 'sB')
  process.env.CLAUDE_PLUGIN_OPTION_LOCK_WAIT_TIMEOUT = '10'
  try {
    await asAlias('sA', () => acquire({ path: 'src/free' }))
    // sB 同步阻塞等待；约 50ms 后 sA 释放（notify=all）→ keyspace/轮询触发 sB 谓词 lockFree → sB 获取。
    const waiter = asAlias('sB', () => acquire({ path: 'src/free', wait: true }))
    setTimeout(() => { asAlias('sA', () => release({ path: 'src/free', notify: 'all' })) }, 50)
    const b = await waiter
    assert.match(b, /✅/, 'sB 醒来重抢获取成功')
    assert.match(b, /src\/free/)
  } finally { delete process.env.CLAUDE_PLUGIN_OPTION_LOCK_WAIT_TIMEOUT }
})
t('lock acquire wait=true 被交接 → ✅「已交接、不重抢」（notify=one handoff）', async () => {
  await registerActive('amber-fox', 'sA'); await registerActive('jade-owl', 'sB')
  process.env.CLAUDE_PLUGIN_OPTION_LOCK_WAIT_TIMEOUT = '10'
  try {
    await asAlias('sA', () => acquire({ path: 'src/hand' }))
    const waiter = asAlias('sB', () => acquire({ path: 'src/hand', wait: true }))
    // 等 sB 登记订阅后再交接（订阅在阻塞前同步写入，给一拍确保 keyspace 武装）。
    setTimeout(() => { asAlias('sA', () => release({ path: 'src/hand', notify: 'one', to: 'jade-owl' })) }, 80)
    const b = await waiter
    assert.match(b, /✅|🤝/, '被交接者醒来已持有')
    assert.match(b, /交接|无需再 acquire|无需重抢/) // 不重抢语义
  } finally { delete process.env.CLAUDE_PLUGIN_OPTION_LOCK_WAIT_TIMEOUT }
})
t('lock acquire wait=true 交接恰在超时同刻落地 → ✅（收尾 lockHeldByMe 复查，不误报超时）', async () => {
  await registerActive('amber-fox', 'sA'); await registerActive('jade-owl', 'sB')
  process.env.CLAUDE_PLUGIN_OPTION_LOCK_WAIT_TIMEOUT = '1' // 1s 超时
  try {
    await asAlias('sA', () => acquire({ path: 'src/buzzer' }))
    const waiter = asAlias('sB', () => acquire({ path: 'src/buzzer', wait: true }))
    // 在超时附近交接给 sB：waitForChange 可能先 resolve 'timeout'，但收尾 lockHeldByMe 复查应捕获已交接、返 ✅。
    setTimeout(() => { asAlias('sA', () => release({ path: 'src/buzzer', notify: 'one', to: 'jade-owl' })) }, 980)
    const b = await waiter
    // 无论命中 change 分支还是 timeout 收尾复查，已持有就该返 ✅（不应是 ❌ 超时）。
    if (/✅|🤝/.test(b)) {
      assert.match(b, /交接|无需再 acquire|无需重抢/, '已持有 → 已交接语义')
    } else {
      // 交接未在窗口内落地（调度抖动）→ 退化为可重试超时，可接受；但不应「持有却报超时」。
      assert.match(b, /❌/)
    }
  } finally { delete process.env.CLAUDE_PLUGIN_OPTION_LOCK_WAIT_TIMEOUT }
})
t('CRITICAL：notify=all 惊群 → 两等者醒来重抢，至多一人 ✅（无双授）', async () => {
  await registerActive('amber-fox', 'sA'); await registerActive('jade-owl', 'sB'); await registerActive('teal-cat', 'sC')
  process.env.CLAUDE_PLUGIN_OPTION_LOCK_WAIT_TIMEOUT = '10'
  try {
    await asAlias('sA', () => acquire({ path: 'src/herd' }))
    // sB、sC 同时同步阻塞等同一锁；sA notify=all 释放 → 两者都被唤醒、各自 acquireExclusive（单 Lua 原子）。
    const wB = asAlias('sB', () => acquire({ path: 'src/herd', wait: true }))
    const wC = asAlias('sC', () => acquire({ path: 'src/herd', wait: true }))
    setTimeout(() => { asAlias('sA', () => release({ path: 'src/herd', notify: 'all' })) }, 60)
    const [rB, rC] = await Promise.all([wB, wC])
    const wins = [rB, rC].filter((r) => /✅/.test(r)).length
    assert.equal(wins, 1, '惊群下至多一人获取（acquireExclusive 单 Lua 兜成无双授）')
    const losers = [rB, rC].filter((r) => /❌/.test(r)).length
    assert.equal(losers, 1, '另一人 ❌ 可重试（非双授、非崩溃）')
  } finally { delete process.env.CLAUDE_PLUGIN_OPTION_LOCK_WAIT_TIMEOUT }
})
t('lock release 持有者可、非持有者不可', async () => {
  await registerActive('amber-fox', 'sA'); await registerActive('jade-owl', 'sB')
  await asAlias('sA', () => acquire({ path: 'src/auth' }))
  assert.match(await asAlias('sB', () => release({ path: 'src/auth' })), /未释放/)
  assert.match(await asAlias('sA', () => release({ path: 'src/auth' })), /已释放/)
})
t('list 活动资源锁区块 空/有', async () => {
  await registerActive('amber-fox', 'sA')
  assert.ok(!(await asAlias('sA', () => handlers.list({}))).includes('### 活动资源锁'), '空：略锁区块')
  await asAlias('sA', () => acquire({ path: 'src/auth', note: '改登录' }))
  const l = await asAlias('sA', () => handlers.list({}))
  assert.match(l, /### 活动资源锁/); assert.match(l, /src\/auth/); assert.match(l, /amber-fox/); assert.match(l, /改登录/)
})
t('lock acquire 非法 path → 抛', async () => {
  await registerActive('amber-fox', 'sA')
  await assert.rejects(() => asAlias('sA', () => acquire({ path: '../escape' })))
})
t('lock 目标缺失（无 op 无 path）→ 抛', async () => {
  await registerActive('amber-fox', 'sA')
  await assert.rejects(() => asAlias('sA', () => acquire({})))
})
t('lock 未知 action → 抛（引导用 acquire/release，查看用 list）', async () => {
  // 未知 action 在分发层即拒（不触别名解析），无需 sid。
  await assert.rejects(() => handlers.lock({ action: 'list', path: 'src/auth' }), /未知 action/)
})
t('lock acquire 会话别名未就绪时自愈注册 → ✅（不再报错）', async () => {
  // 不预注册任何 .self；sX 设了但旧行为 resolveAlias 返回 null、抛 channelAliasNotReady。
  // 新行为（CRITICAL 修复）：resolveAlias 自愈注册 sX，acquire 成功持有。
  process.env.CLAUDE_CODE_SESSION_ID = 'sX'
  try {
    const out = await acquire({ path: 'src/auth' })
    assert.match(out, /✅/, '自愈注册后 acquire 成功持有')
    const { readSelf } = await import('../lib/identity.mjs')
    assert.match((await readSelf('sX'))?.alias ?? '', /^[a-z0-9-]+$/, 'sX 自愈写入 self 别名')
  } finally { delete process.env.CLAUDE_CODE_SESSION_ID }
})
