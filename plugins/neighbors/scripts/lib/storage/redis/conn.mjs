// common/lib/storage/redis/conn.mjs
// 懒加载单例 node-redis v4 客户端 + 键前缀。仅在选择 redis 后端时被加载/连接。
let _client = null
let _connecting = null

// 懒连接单例：首次调用建连，后续复用。并发首调共享同一个连接 promise，避免重复 connect。
export async function getRedisClient() {
  if (_client) return _client
  if (_connecting) return _connecting
  _connecting = (async () => {
    const { createClient } = await import('redis')
    const url = process.env.CLAUDE_PLUGIN_OPTION_REDIS_URL || 'redis://127.0.0.1:6379'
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

// 键前缀（P1：namespace 由 env 或默认；P6 改 cross-machine repoKey）。
// {ns} 哈希标签使同一 namespace 的键落在同一 cluster slot（便于未来 Lua 多键原子操作）。
export function redisPrefix() {
  const ns = (process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE || 'local').trim() || 'local'
  return `neighbors:{${ns}}:`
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
