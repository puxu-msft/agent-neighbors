// common/lib/storage/index.mjs
// 后端工厂：按端口选择（全局默认 redis，可每端口覆盖）。Redis 为默认/主路径（跨机·原生 pub-sub）；
// FS 为二等公民——零依赖单机后端，须显式配置 STORAGE_BACKEND=fs 回退（测试默认也走 fs）。
// redis 适配器静态 import 但零依赖：模块本身不导入 redis 包，其方法内部懒连接（首次运行才 import('redis')）。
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
import { getRedisClient, redisUrl } from './redis/conn.mjs'

// 某端口当前选定的后端（'fs'|'redis'）。导出供需按后端分支的调用方（如 find-session global 路径决定
// self 读取走 FS 目录还是 Redis 跨 namespace 循环）。
export function backendFor(port) {
  const g = (process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND || 'redis').toLowerCase()
  const per = (process.env[`CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND_${port}`] || '').toLowerCase()
  // 单旋钮吃 scheme：'fs' → fs；其余（'redis' / 'redis://…' / 'rediss://…'）一律规范化为 redis。
  return (per || g) === 'fs' ? 'fs' : 'redis'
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

// 启动期后端健康检查：任一端口选 redis 则探测一次连接。配错（redis 不可达）即抛带清晰信息的错误，
// 供 MCP server（connect 前调用 → fail-fast 终止）与 hook 入口（早期调用 → 快速失败退出，不带病、不 hang）使用。
// 仅在被调用时才触发 redis 包加载与连接（getRedisClient 内 await import('redis')），保持模块零依赖契约。
export async function assertBackendReady() {
  const usesRedis = Object.keys(REDIS_MAKERS).some((p) => backendFor(p) === 'redis')
  if (!usesRedis) return
  const url = redisUrl()
  try {
    await getRedisClient()
  } catch (e) {
    throw new Error(`STORAGE_BACKEND=redis 但 Redis 不可达（${url}）：${e?.message || e}。请启动 Redis，或将 STORAGE_BACKEND 设为 fs 回退到本地文件后端。`)
  }
}
