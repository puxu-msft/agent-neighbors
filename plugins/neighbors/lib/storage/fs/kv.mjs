// common/lib/storage/fs/kv.mjs
import { readdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { atomicWriteJson, readJson } from '../../store.mjs'
import { selfFile, cursorFile, chanCursorFile, contFile, statusFile, neighborsDir } from '../../paths.mjs'
import { withKeyLock } from '../mutex.mjs'

function fileFor({ ns, id }) {
  switch (ns) {
    case 'self': return selfFile(id)
    case 'cursor': return cursorFile(id)
    case 'chan': return chanCursorFile(id)
    case 'cont': return contFile(id)
    case 'status': return statusFile(id)
    default: throw new Error(`未知 KV namespace：${ns}`)
  }
}
function dirFor(ns) {
  if (ns === 'self') return join(neighborsDir(), '.self')
  if (ns === 'status') return join(neighborsDir(), 'status')
  throw new Error(`namespace 不支持 list：${ns}`)
}
const lockId = (k) => `kv:${k.ns}:${k.id}`

export function createFsKvStore() {
  return {
    async get(key) { return readJson(fileFor(key)) },
    async put(key, obj) { atomicWriteJson(fileFor(key), obj) },
    async delete(key) { try { unlinkSync(fileFor(key)) } catch { /* 不存在忽略 */ } },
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
