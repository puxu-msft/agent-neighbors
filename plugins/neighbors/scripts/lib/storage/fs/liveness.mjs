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
    // 原子登记会话：单次 atomicWriteJson 建/覆盖 .self 记录 + 即时设 beat_ts —— **无「有记录但无 beat_ts」窗口**
    // （根因消除 seed-then-crash 孤儿）。与 beat 区别：beat 缺记录则 no-op（只刷新已存在者，且 merge 既有字段）；
    // register 总建（含初始 beat），用于会话首登记 / resume 刷新。覆盖语义：resume 时 beat_ts 刷为此刻
    // （会话此刻活着，比保留旧 beat 更正确）。⚠️ register 是**盲覆盖**（非 merge）：当前安全（self 记录只有
    // alias/session_id/ts/state/beat_ts，state/ts 非 load-bearing）；但若将来 beat 或他处给 .self 加了需跨 resume
    // 存活的字段，register 的全覆盖会静默丢之 —— 届时改 register 为 read-merge（单写者 per-sid，仍原子）。
    async register(sid, fields = {}) {
      return withKeyLock(`self:${sid}`, () => {
        atomicWriteJson(selfFile(sid), { ...fields, beat_ts: new Date().toISOString() })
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
