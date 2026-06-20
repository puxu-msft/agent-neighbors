import { test, beforeEach, afterEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { handlers } from '../mcp/neighbors-server.impl.mjs'
import { noActiveLocks } from '../lib/messages.mjs'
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
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  process.env.CLAUDE_CONFIG_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-')))
  process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE = NS
  delete process.env.NEIGHBORS_DIR
  delete process.env.CLAUDE_CODE_SESSION_ID
  delete process.env.CLAUDE_PLUGIN_OPTION_IDLE_WAKE_MODE
  process.env.NEIGHBORS_ALIAS_TRIES = '1' // 别名未就绪时不空轮询 10s
  process.env.NEIGHBORS_ALIAS_GAP_MS = '1'
  __resetStores()
  if (redisUp) await __flushRedisNamespace()
})
afterEach(() => {
  delete process.env.CLAUDE_CODE_SESSION_ID
  delete process.env.NEIGHBORS_ALIAS_TRIES
  delete process.env.NEIGHBORS_ALIAS_GAP_MS
})
after(async () => {
  if (redisUp) await __flushRedisNamespace()
  await __closeRedis()
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'redis'
  delete process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE
  __resetStores()
})

// 合并工具：acquire/release 经单一 lock(action=...) 入口；目标 op/path 二选一；查看用只读 lock_list。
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
t('lock acquire wait=true（hook 默认 + sid）→ 写 .waits 自动唤醒文案（无 Bash）+ 强约定仍未持有', async () => {
  await registerActive('amber-fox', 'sA'); await registerActive('jade-owl', 'sB')
  await asAlias('sA', () => acquire({ path: 'src/auth' }))
  const b = await asAlias('sB', () => acquire({ path: 'src/auth', wait: true }))
  assert.match(b, /结束本回合即可/)
  assert.doesNotMatch(b, /--lock-free|watcher-run|run_in_background/) // 无 Bash 悬空引用
  assert.match(b, /仍未持有/)
  assert.match(b, /lock\(action="acquire"/)
})
t('lock acquire wait=true（agent 模式）→ watcher-run --lock-free 武装指令', async () => {
  await registerActive('amber-fox', 'sA'); await registerActive('jade-owl', 'sB')
  process.env.CLAUDE_PLUGIN_OPTION_IDLE_WAKE_MODE = 'agent'
  await asAlias('sA', () => acquire({ path: 'src/auth' }))
  const b = await asAlias('sB', () => acquire({ path: 'src/auth', wait: true }))
  assert.match(b, /--lock-free "src\/auth"/)
  assert.match(b, /--lock-ns path/) // ns 随武装命令透传
  assert.match(b, /仍未持有/)
  assert.match(b, /lock\(action="acquire"/)
})
t('lock release 持有者可、非持有者不可', async () => {
  await registerActive('amber-fox', 'sA'); await registerActive('jade-owl', 'sB')
  await asAlias('sA', () => acquire({ path: 'src/auth' }))
  assert.match(await asAlias('sB', () => release({ path: 'src/auth' })), /未释放/)
  assert.match(await asAlias('sA', () => release({ path: 'src/auth' })), /已释放/)
})
t('lock_list 空/有', async () => {
  await registerActive('amber-fox', 'sA')
  assert.equal(await handlers.lock_list(), noActiveLocks())
  await asAlias('sA', () => acquire({ path: 'src/auth', note: '改登录' }))
  const l = await handlers.lock_list()
  assert.match(l, /src\/auth/); assert.match(l, /amber-fox/); assert.match(l, /改登录/)
})
t('lock acquire 非法 path → 抛', async () => {
  await registerActive('amber-fox', 'sA')
  await assert.rejects(() => asAlias('sA', () => acquire({ path: '../escape' })))
})
t('lock 目标缺失（无 op 无 path）→ 抛', async () => {
  await registerActive('amber-fox', 'sA')
  await assert.rejects(() => asAlias('sA', () => acquire({})))
})
t('lock 未知 action → 抛（引导用 acquire/release，查看用 lock_list）', async () => {
  // 未知 action 在分发层即拒（不触别名解析），无需 sid。
  await assert.rejects(() => handlers.lock({ action: 'list', path: 'src/auth' }), /未知 action/)
})
t('lock acquire 会话别名未就绪 → 报错', async () => {
  // 不注册任何 .self；sid 设了但 resolveAlias 即返回 null。
  process.env.CLAUDE_CODE_SESSION_ID = 'sX'
  try {
    await assert.rejects(() => acquire({ path: 'src/auth' }), /尚未就绪|稍后重试/)
  } finally { delete process.env.CLAUDE_CODE_SESSION_ID }
})
