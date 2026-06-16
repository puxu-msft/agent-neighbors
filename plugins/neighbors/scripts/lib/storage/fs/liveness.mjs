// common/lib/storage/fs/liveness.mjs
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { atomicWriteJson, readJson } from '../../store.mjs'
import { selfFile, neighborsDir } from '../../paths.mjs'
import { withKeyLock } from '../mutex.mjs'

export function createFsLivenessStore() {
  return {
    // 单机单时钟：beat_ts 用本机墙钟（FS 永不跨机；Redis 阶段改服务端 TIME）。
    async beat(sid, fields = {}) {
      return withKeyLock(`self:${sid}`, () => {
        const cur = readJson(selfFile(sid))
        if (!cur) return // .self 未播种
        atomicWriteJson(selfFile(sid), { ...cur, ...fields, beat_ts: new Date().toISOString() })
      })
    },
    async freshness(sid) {
      const bt = readJson(selfFile(sid))?.beat_ts
      if (!bt) return null
      const ms = Date.parse(bt)
      return Number.isNaN(ms) ? null : Date.now() - ms
    },
    async listFresh() {
      let names
      try { names = readdirSync(join(neighborsDir(), '.self')) } catch { return [] }
      const now = Date.now()
      const out = []
      for (const n of names) {
        if (!n.endsWith('.json')) continue
        const self = readJson(selfFile(n.slice(0, -5)))
        if (!self?.alias) continue
        const ms = self.beat_ts ? Date.parse(self.beat_ts) : NaN
        out.push({ sid: n.slice(0, -5), alias: self.alias, ts: self.ts ?? null, beat_ts: self.beat_ts ?? null, ageMs: Number.isNaN(ms) ? null : now - ms })
      }
      return out
    },
  }
}
