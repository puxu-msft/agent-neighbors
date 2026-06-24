// lib/storage/redis/conn.mjs
// 懒加载单例 node-redis v4 客户端 + 键前缀。仅在选择 redis 后端时被加载/连接。
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { intercomScope } from '../../config.mjs'
let _client = null
let _connecting = null

// 从 STORAGE_BACKEND 解析 redis 连接 url：值为 url 形式（含 '://'，如 redis://host:port、rediss://…）直接用；
// 否则（'redis'/空 等非 url 值）回落默认本地地址。合并后 redis 地址内联进 STORAGE_BACKEND 的 scheme，无独立 REDIS_URL。
export function redisUrl() {
  const raw = process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND || ''
  return raw.includes('://') ? raw : 'redis://127.0.0.1:6379'
}

// 从 redisUrl() 的 path 段解析 db index（如 redis://host:6379/3 → db 3；无 path → db 0）。
// **与 node-redis 的 createClient({url}) 同源**:node-redis 用 `Number(pathname.substring(1))` 取 db、
// 经 redis SELECT 落整数(浮点向下取整),NaN 则它自己 throw('Invalid pathname')、连接根本起不来。
// 本函数照搬该语义(整 pathname 去首斜杠 → Number → 向下取整 → 非负),使 keyspace 通道 db 号恒等于
// node-redis 实际 SELECT 的 db——否则非整数 path(如 redis://h/3.0,node-redis→db 3)会被严格 /\d+/ 误判成 0,
// 致 publish 在 db3 / 订阅 __keyspace@0__ → 静默漏通知、退化纯轮询。NaN 兜底 0(此时连接已失败,无 live 错配)。
export function keyspaceDb() {
  let pathname = ''
  try { pathname = new URL(redisUrl()).pathname } catch { return 0 }
  if (pathname.length <= 1) return 0 // 无 path 段(node-redis 此时 database 不设 → 默认 db 0)
  const n = Number(pathname.slice(1)) // 整 pathname 去首斜杠,同 node-redis
  if (!Number.isFinite(n)) return 0 // node-redis 会 throw、连接失败 → 无 live 错配,兜底 0
  return Math.max(0, Math.floor(n)) // redis SELECT 对浮点向下取整;负数不合法 → 0
}

// keyspace 事件通知通道前缀的单一真源：`__keyspace@<db>__:`，db 由 keyspaceDb() 从 URL 解析。
// watch.mjs 与 channel-server.impl.mjs 的 keyspace 订阅一律消费本函数，杜绝硬编码 db0。
export function keyspaceChannelPrefix() {
  return `__keyspace@${keyspaceDb()}__:`
}

// runtime 选择:bun → 内置 Bun.RedisClient(经 bun-redis-compat shim,加载 0ms);node → @redis/client。
// 命令路径全经 getRedisClient → 钩子(纯命令、零 pub/sub)在 bun 上不加载任何 redis npm 包,每进程省 ~96ms。
const IS_BUN = typeof Bun !== 'undefined'
async function loadCommandCreateClient() {
  if (IS_BUN) return (await import('../../bun-redis-compat/index.mjs')).createClient
  // node 兜底:@redis/client(node-redis 核心子包,不经 umbrella;见下方 Phase 1 注记)。
  return (await import('@redis/client')).createClient
}

// 懒连接单例：首次调用建连，后续复用。并发首调共享同一个连接 promise，避免重复 connect。
export async function getRedisClient() {
  if (_client) return _client
  if (_connecting) return _connecting
  _connecting = (async () => {
    const createClient = await loadCommandCreateClient()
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

// keyspace pub/sub 专用连接(供 pump/watch)。**始终用 @redis/client**(node-redis):Bun 原生 pub/sub
// 只支持 exact subscribe、不支持模式订阅(pSubscribe),而 pump 需 room:*:z 模式订阅。仅服务器侧 pump/watch
// 调用 → @redis/client 一次性加载(长寿命进程可忽略);钩子永不订阅 keyspace → 不加载、保持纯 Bun-native。
// 返回**未连接**的 node-redis 客户端(同 duplicate() 语义):调用方自行 .on('error') + .connect() + subscribe/pSubscribe。
export async function getKeyspaceSubscriber() {
  const { createClient } = await import('@redis/client')
  return createClient({
    url: redisUrl(),
    socket: { connectTimeout: 2000, reconnectStrategy: (retries) => (retries >= 2 ? new Error('Redis 不可达') : 100) },
  })
}

// 键前缀的 namespace = 作用域感知（scope 阶段）。优先级:
//  1) 显式 CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE（部署级覆盖,verbatim 作整 namespace;不缓存,测试可逐文件切换）;
//  2) repo 作用域（默认）→ 根提交哈希(同仓库所有克隆/worktree/机器一致——跨机协作主路径);
//  3) worktree 作用域(opt-in)→ 根提交哈希 + 顶层路径判别子(同 repo 不同 worktree 隔离;路径机器相关→worktree 作用域本地);
//  4) 非 git → 'local' 兜底。按 cwd 缓存（git 子进程开销）。
const _repoKeyCache = new Map()
const _wtDiscCache = new Map()
function explicitNs() { return (process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE || '').trim() }
// 根提交哈希(无 explicit;repo 级跨机稳定身份)。
function rootCommitKey(cwd) {
  const dir = cwd || process.env.INTERCOM_PROJECT_DIR || process.cwd()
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
// worktree 判别子 = 顶层路径哈希(机器相关;worktree 作用域本地隔离用)。
function worktreeDisc(cwd) {
  const dir = cwd || process.env.INTERCOM_PROJECT_DIR || process.cwd()
  if (_wtDiscCache.has(dir)) return _wtDiscCache.get(dir)
  let top = dir
  try {
    top = execFileSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000,
    }).trim() || dir
  } catch { /* 非 git → 用 cwd 路径 */ }
  const d = createHash('sha256').update(top).digest('hex').slice(0, 12)
  _wtDiscCache.set(dir, d)
  return d
}
// repo 级身份(explicit||根提交);导出供跨 namespace 调用方(find-session global 按各会话 cwd 定位 repo)。
export function repoKeyFor(cwd) {
  return explicitNs() || rootCommitKey(cwd)
}
// 作用域感知 namespace（= 键前缀的 ns）。
export function namespaceKeyFor(cwd) {
  const ex = explicitNs()
  if (ex) return ex
  const repo = rootCommitKey(cwd)
  return intercomScope() === 'repo' ? repo : `${repo}.${worktreeDisc(cwd)}`
}
// 测试用：清缓存的 git 派生 key（切换 INTERCOM_PROJECT_DIR / SCOPE / 验证派生分支时）。
export function __resetRepoKey() { _repoKeyCache.clear(); _wtDiscCache.clear() }

// 键前缀。整个 namespaceKey 进 {} 哈希标签 → 同 namespace 键落同 cluster slot（多键 Lua 原子）;
// 不同 worktree namespace → 不同 slot（无跨 namespace 原子需求）。
export function redisPrefix() {
  return `intercom:{${namespaceKeyFor(process.env.INTERCOM_PROJECT_DIR || process.cwd())}}:`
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
