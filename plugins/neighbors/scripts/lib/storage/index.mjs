// common/lib/storage/index.mjs
// 后端工厂：按端口选择（全局默认 fs，可每端口覆盖）。阶段 1 仅 fs；redis 在阶段 2。
import { createFsKvStore } from './fs/kv.mjs'
import { createFsMessageStore } from './fs/message.mjs'
import { createFsLockStore } from './fs/lock.mjs'
import { createFsLivenessStore } from './fs/liveness.mjs'
import { createFsWatchPort } from './fs/watch.mjs'

function backendFor(port) {
  const g = (process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND || 'fs').toLowerCase()
  const per = (process.env[`CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND_${port}`] || '').toLowerCase()
  return per || g
}
function pick(port, fsMake) {
  const b = backendFor(port)
  if (b !== 'fs') throw new Error(`阶段 1 仅支持 fs 后端（${port}=${b}）；Redis 在阶段 2`)
  return fsMake()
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
