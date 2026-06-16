// common/lib/storage/index.mjs
// 后端工厂：按端口选择（全局默认 fs，可每端口覆盖）。FS 为默认零依赖路径；
// redis 仅在被选中时加载（其适配器方法内部懒连接，模块本身不导入 redis 包）。
import { createFsKvStore } from './fs/kv.mjs'
import { createFsMessageStore } from './fs/message.mjs'
import { createFsLockStore } from './fs/lock.mjs'
import { createFsLivenessStore } from './fs/liveness.mjs'
import { createFsWatchPort } from './fs/watch.mjs'
// 注意：./redis/kv.mjs 不在顶层 import redis 包（conn.mjs 内 await import('redis')），
// 故静态导入它对 FS 路径仍是零依赖——redis 包只在某方法首次运行时才加载。
import { createRedisKvStore } from './redis/kv.mjs'
import { createRedisMessageStore } from './redis/message.mjs'
import { createRedisLockStore } from './redis/lock.mjs'
import { createRedisLivenessStore } from './redis/liveness.mjs'
import { createRedisWatchPort } from './redis/watch.mjs'

// 某端口当前选定的后端（'fs'|'redis'）。导出供需按后端分支的调用方（如 find-session global 路径决定
// self 读取走 FS 目录还是 Redis 跨 namespace 循环）。
export function backendFor(port) {
  const g = (process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND || 'fs').toLowerCase()
  const per = (process.env[`CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND_${port}`] || '').toLowerCase()
  return per || g
}
// 每端口的 redis 构造器（P5 起 5 端口全实现）。
const REDIS_MAKERS = {
  KV: createRedisKvStore,
  MESSAGES: createRedisMessageStore,
  LOCKS: createRedisLockStore,
  LIVENESS: createRedisLivenessStore,
  WATCH: createRedisWatchPort,
}
function pick(port, fsMake) {
  const b = backendFor(port)
  if (b === 'fs') return fsMake()
  if (b === 'redis') {
    const make = REDIS_MAKERS[port]
    if (!make) throw new Error(`Redis 后端 ${port} 端口 P2+ 未实现`)
    return make()
  }
  throw new Error(`未知存储后端：${port}=${b}`)
}
const singletons = new Map()
function singleton(name, make) { if (!singletons.has(name)) singletons.set(name, make()); return singletons.get(name) }

export function getKvStore() { return singleton('kv', () => pick('KV', createFsKvStore)) }
export function getMessageStore() { return singleton('message', () => pick('MESSAGES', createFsMessageStore)) }
export function getLockStore() { return singleton('lock', () => pick('LOCKS', createFsLockStore)) }
export function getLivenessStore() { return singleton('liveness', () => pick('LIVENESS', createFsLivenessStore)) }
export function getWatchPort() { return singleton('watch', () => pick('WATCH', createFsWatchPort)) }
// 测试用：清单例（切换 env/tmpdir 后调用）。
export function __resetStores() { singletons.clear() }
