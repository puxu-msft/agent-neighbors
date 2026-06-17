// common/lib/storage/redis/conn.mjs
// 懒加载单例 node-redis v4 客户端 + 键前缀。仅在选择 redis 后端时被加载/连接。
import { execFileSync } from 'node:child_process'
let _client = null
let _connecting = null

// 从 STORAGE_BACKEND 解析 redis 连接 url：值为 url 形式（含 '://'，如 redis://host:port、rediss://…）直接用；
// 否则（'redis'/'fs'/空 等非 url 值）回落默认本地地址。合并后 redis 地址内联进 STORAGE_BACKEND 的 scheme，无独立 REDIS_URL。
export function redisUrl() {
  const raw = process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND || ''
  return raw.includes('://') ? raw : 'redis://127.0.0.1:6379'
}

// 懒连接单例：首次调用建连，后续复用。并发首调共享同一个连接 promise，避免重复 connect。
export async function getRedisClient() {
  if (_client) return _client
  if (_connecting) return _connecting
  _connecting = (async () => {
    const { createClient } = await import('redis')
    const url = redisUrl()
    const c = createClient({
      url,
      socket: {
        // 单次连接尝试上限，避免不可达时长时间挂起。
        connectTimeout: 2000,
        // 有界重连：超过阈值返回 Error，让 connect() 快速失败（而非默认无限重试）。
        // 这样 Redis 不可达时上层可立即降级/跳过，不会卡住 npm test。
        reconnectStrategy: (retries) => (retries >= 2 ? new Error('Redis 不可达') : 100),
      },
    })
    c.on('error', () => {}) // 避免未捕获 error 事件导致进程崩溃
    await c.connect()
    _client = c
    _connecting = null
    return c
  })()
  try {
    return await _connecting
  } catch (e) {
    _connecting = null
    throw e
  }
}

// 键前缀的 namespace = 跨机稳定的 repoKey（§7 跨机）：
//  1) 显式 CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE（部署级覆盖；不缓存，使测试可逐文件切换）；
//  2) 否则派生 git 根提交哈希（同一仓库的所有克隆/机器一致——本地路径不行：各机路径不同会各自成一命名空间）；
//  3) 再否则 'local' 兜底（非 git / git 不可用）。按 cwd 缓存（git 子进程开销）。
// per-cwd 缓存:find-session global 模式跨多个项目 cwd 派生 namespace 时,避免每条注册表 cwd 都 fork 一次 git。
const _repoKeyCache = new Map()
// 给定 cwd 派生跨机稳定 repoKey（导出供跨 namespace 调用方,如 find-session global 按各会话 cwd 定位其 namespace）。
export function repoKeyFor(cwd) {
  const explicit = (process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE || '').trim()
  if (explicit) return explicit // 部署级覆盖:所有 cwd 归一到此 namespace（不缓存、现读）
  const dir = cwd || process.env.NEIGHBORS_PROJECT_DIR || process.cwd()
  if (_repoKeyCache.has(dir)) return _repoKeyCache.get(dir)
  let key = 'local'
  try {
    const out = execFileSync('git', ['-C', dir, 'rev-list', '--max-parents=0', 'HEAD'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000,
    }).trim().split('\n').filter(Boolean).pop() // 多根仓库取最后一个 → 确定性
    if (out && /^[0-9a-f]{7,40}$/.test(out)) key = out.slice(0, 16)
  } catch { /* 非 git / git 不可用 → local 兜底 */ }
  _repoKeyCache.set(dir, key)
  return key
}
// 当前进程的 namespace = repoKeyFor(本进程 cwd)。
function repoKey() {
  return repoKeyFor(process.env.NEIGHBORS_PROJECT_DIR || process.cwd())
}
// 测试用：清缓存的 git 派生 repoKey（切换 NEIGHBORS_PROJECT_DIR / 验证派生分支时）。
export function __resetRepoKey() { _repoKeyCache.clear() }

// 键前缀。{ns} 哈希标签使同一 namespace 的键落在同一 cluster slot（便于未来 Lua 多键原子操作）。
export function redisPrefix() {
  return `neighbors:{${repoKey()}}:`
}

// 测试/关闭用：断开并清空单例。
export async function __closeRedis() {
  if (_client) {
    try { await _client.quit() } catch { /* 忽略关闭错误 */ }
    _client = null
  }
  _connecting = null
}

// 测试用：清空当前 DB（隔离每个测试）。
export async function __flushRedis() {
  const c = await getRedisClient()
  await c.flushDb()
}

// 测试用：仅删当前 namespace 前缀下的键（不动整库）。
// 多个 Redis 契约测试文件并行跑、共享同一 DB 时，用各自独立 namespace + 本函数做隔离清理，
// 避免 flushDb 跨文件互相清空（node:test 各文件独立进程并行执行）。
export async function __flushRedisNamespace() {
  const c = await getRedisClient()
  const prefix = redisPrefix()
  const keys = []
  for await (const k of c.scanIterator({ MATCH: `${prefix}*`, COUNT: 500 })) keys.push(k)
  if (keys.length) await c.del(keys)
}
