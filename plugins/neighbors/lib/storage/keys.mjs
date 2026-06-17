// common/lib/storage/keys.mjs
// 逻辑键词汇：阶段 1 锁定 namespace 与 Redis 键编码（FS 适配器按 ns 映射到既有路径）。
export const NS = Object.freeze({ self: 'self', cursor: 'cursor', chan: 'chan', cont: 'cont', status: 'status', alias: 'alias' })

export function kvKey(ns, id) {
  if (!Object.values(NS).includes(ns)) throw new Error(`未知 KV namespace：${ns}`)
  if (typeof id !== 'string' || !id) throw new Error('KV id 必须是非空字符串')
  return { ns, id }
}
// Redis 键编码（供阶段 2；阶段 1 仅锁定词汇与格式，不被 FS 适配器使用）。
export function redisKey(prefix, ns, id) { return `${prefix}:kv:${ns}:${id}` }
