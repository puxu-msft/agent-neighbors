// lib/storage/index.mjs
// 存储工厂：Redis 单后端（阶段1 收口后 FS 后端与后端选择层已删除）。
// 每个端口直接返回对应 Redis 适配器（经 singleton 缓存）。Redis 是唯一路径：
// 跨机正确性（_order=seq、liveness=服务端时钟、namespace=repoKey）是默认且唯一语义。
// redis 适配器静态 import 但零依赖：模块本身不导入 redis 包，其方法内部懒连接（首次运行才 import('@redis/client')）。
// STORAGE_BACKEND 仍作「redis 地址内联旋钮」(conn.mjs redisUrl 解析其 scheme)，但不再是后端选择开关。
import { createRedisMessageStore } from './redis/message.mjs'
import { createRedisRoomStore } from './redis/room.mjs'
import { createRedisLockStore } from './redis/lock.mjs'
import { createRedisSessionStore } from './redis/session.mjs'
import { createRedisAliasStore } from './redis/alias.mjs'
import { createRedisWatchPort } from './redis/watch.mjs'
import { getRedisClient, redisUrl } from './redis/conn.mjs'

// 后端恒为 redis。保留导出供仍调用的代码路径（如 find-session），其分支恒走 redis 单路径。
export function backendFor() {
  return 'redis'
}

const singletons = new Map()
function singleton(name, make) { if (!singletons.has(name)) singletons.set(name, make()); return singletons.get(name) }

// 公开端口工厂（R3 后）：6 端口 —— Message/Room/Session/Alias/Lock/Watch。
// **KvStore/LivenessStore 已退出公开工厂**：KvStore 降为内部基座 kvbase（只被 session/alias/room 适配器内部 import）；
// LivenessStore 并入 SessionStore（self+liveness 合一记录 session:self:<sid> 由单端口拥有）。
export function getMessageStore() { return singleton('message', createRedisMessageStore) }
export function getRoomStore() { return singleton('room', createRedisRoomStore) }
export function getLockStore() { return singleton('lock', createRedisLockStore) }
export function getSessionStore() { return singleton('session', createRedisSessionStore) }
export function getAliasStore() { return singleton('alias', createRedisAliasStore) }
export function getWatchPort() { return singleton('watch', createRedisWatchPort) }
// 测试用：清单例（切换 env/tmpdir 后调用）。
export function __resetStores() { singletons.clear() }

// 启动期后端健康检查：总是探测一次 Redis 连接。配错（redis 不可达）即抛带清晰信息的错误，
// 供 MCP server（connect 前调用 → fail-fast 终止）与 hook 入口（早期调用 → 快速失败退出，不带病、不 hang）使用。
// 仅在被调用时才触发 redis 包加载与连接（getRedisClient 内 await import('@redis/client')），保持模块零依赖契约。
export async function assertBackendReady() {
  const url = redisUrl()
  try {
    await getRedisClient()
  } catch (e) {
    throw new Error(`Redis 不可达（${url}）：${e?.message || e}。请启动 Redis（intercom 为 Redis 单后端，无 FS 回退）。`)
  }
}
