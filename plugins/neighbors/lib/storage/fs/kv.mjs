// common/lib/storage/fs/kv.mjs
import { readdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { atomicWriteJson, readJson, createJsonExclusive } from '../../store.mjs'
import { selfFile, cursorFile, chanCursorFile, contFile, statusFile, aliasClaimFile, aliasClaimDir, neighborsDir } from '../../paths.mjs'
import { withKeyLock } from '../mutex.mjs'

function fileFor({ ns, id }) {
  switch (ns) {
    case 'self': return selfFile(id)
    case 'cursor': return cursorFile(id)
    case 'chan': return chanCursorFile(id)
    case 'cont': return contFile(id)
    case 'status': return statusFile(id)
    case 'alias': return aliasClaimFile(id)
    default: throw new Error(`未知 KV namespace：${ns}`)
  }
}
function dirFor(ns) {
  if (ns === 'self') return join(neighborsDir(), '.self')
  if (ns === 'status') return join(neighborsDir(), 'status')
  if (ns === 'alias') return aliasClaimDir()
  throw new Error(`namespace 不支持 list：${ns}`)
}
const lockId = (k) => `kv:${k.ns}:${k.id}`

export function createFsKvStore() {
  return {
    async get(key) { return readJson(fileFor(key)) },
    async put(key, obj) { atomicWriteJson(fileFor(key), obj) },
    async delete(key) { try { unlinkSync(fileFor(key)) } catch { /* 不存在忽略 */ } },
    // 原子「缺失即建」(O_EXCL)：已存在 → false 不覆盖；新建 → true。跨进程/跨机互斥（内核保证）。
    async createIfAbsent(key, rec) { return createJsonExclusive(fileFor(key), rec) },
    // CAS 删除（lease/字段守卫）：缺失 → false（早退，非 steal 的贯穿语义）；rec[field]≠expect → false 不删；
    // 匹配 → 删返回 true。withKeyLock 进程内串行（比裸 steal 更强）；跨进程仍 advisory（read→unlink 窗口，
    // 与今天 FS LockStore.steal 同级，强原子仅 Redis）。
    async casDelete(key, field, expect) {
      return withKeyLock(lockId(key), () => {
        const cur = readJson(fileFor(key))
        if (!cur) return false
        if ((cur[field] ?? null) !== expect) return false
        try { unlinkSync(fileFor(key)) } catch { /* 已被并发删除：幂等 no-op */ }
        return true
      })
    },
    async patch(key, fields) {
      return withKeyLock(lockId(key), () => {
        const cur = readJson(fileFor(key)) || {}
        atomicWriteJson(fileFor(key), { ...cur, ...fields })
      })
    },
    async casNumber(key, field, expect, next) {
      return withKeyLock(lockId(key), () => {
        const cur = readJson(fileFor(key)) || {}
        if ((cur[field] ?? null) !== expect) return false
        atomicWriteJson(fileFor(key), { ...cur, [field]: next })
        return true
      })
    },
    async incr(key, field) {
      return withKeyLock(lockId(key), () => {
        const cur = readJson(fileFor(key)) || {}
        const n = (Number.isFinite(cur[field]) ? cur[field] : 0) + 1
        atomicWriteJson(fileFor(key), { ...cur, [field]: n })
        return n
      })
    },
    async list(ns) {
      let names
      try { names = readdirSync(dirFor(ns)) } catch { return [] }
      const out = []
      for (const n of names) {
        if (!n.endsWith('.json')) continue
        const obj = readJson(join(dirFor(ns), n))
        if (obj) out.push({ id: n.slice(0, -5), obj })
      }
      return out
    },
  }
}
