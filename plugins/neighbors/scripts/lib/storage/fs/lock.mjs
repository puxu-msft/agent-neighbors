// common/lib/storage/fs/lock.mjs
import { readdirSync, unlinkSync, renameSync, mkdirSync, rmdirSync } from 'node:fs'
import { join } from 'node:path'
import { createJsonExclusive, readJson, atomicWriteJson } from '../../store.mjs'
import { locksDir, lockCapDir, lockSubDir, lockSubFile, lockSubRoot } from '../../paths.mjs'
import { withKeyLock } from '../mutex.mjs'

const ID_RE = /^[A-Za-z0-9_-]+$/
function lockPath(id) { if (!ID_RE.test(id)) throw new Error(`非法 lockId：${id}`); return join(locksDir(), `${id}.json`) }
let capSeq = 0
// 捕获-rename 删：把 lockPath 原子搬到 stealer 唯一名再删；并发偷者只有一个 rename 成功，余者 ENOENT。
function captureUnlink(id) {
  const cap = join(lockCapDir(), `${id}.${process.pid}.${Date.now()}.${capSeq++}`)
  try { mkdirSync(lockCapDir(), { recursive: true }); renameSync(lockPath(id), cap) }
  catch (e) { if (e.code === 'ENOENT') return; throw e }
  try { unlinkSync(cap) } catch { /* noop */ }
}

export function createFsLockStore() {
  return {
    async tryCreate(id, rec) { return createJsonExclusive(lockPath(id), rec) },
    async read(id) { return readJson(lockPath(id)) },
    async list() {
      let names
      try { names = readdirSync(locksDir()) } catch { return [] }
      const out = []
      for (const n of names) {
        if (!n.endsWith('.json')) continue
        const rec = readJson(join(locksDir(), n))
        if (rec) out.push({ id: n.slice(0, -5), ...rec })
      }
      return out
    },
    async remove(id, lease) {
      const rec = readJson(lockPath(id))
      if (!rec) return
      if (lease != null && rec.lease !== lease) return // 非持有者不可释放
      captureUnlink(id)
    },
    async steal(id, lease) {
      const rec = readJson(lockPath(id))
      if (rec && lease != null && rec.lease !== lease) return // 仅删观测到的那一代（防 ABA）
      captureUnlink(id)
    },
    // 原子交接：把锁 holder 改成 newHolder（换 lease + 重置 acquired_ts + 清 note）。
    // **不删-再建**（会丢锁/双授）：read 验 lease（null-safe，已被偷→{handed:false} 不复活幽灵锁）→ atomicWriteJson
    // 原子替换（tmp+rename，锁文件全程存在 → 并发 acquirer O_EXCL 恒 EEXIST，无空窗）。
    // 在 acquire:<id> 同键互斥内串行（与 acquireViaScan 共享 mutex 单例），消除 read-then-rename 与并发 scan 的交错。
    async handoff(id, lease, newHolder, newLease, newTs) {
      return withKeyLock(`acquire:${id}`, async () => {
        const rec = readJson(lockPath(id))
        if (!rec || (lease != null && rec.lease !== lease)) return { handed: false }
        const next = { ...rec, holder_alias: newHolder, lease: newLease, acquired_ts: newTs }
        delete next.note // 新持有者认领，清原持有者 note
        atomicWriteJson(lockPath(id), next)
        return { handed: true }
      })
    },
    // ── 锁订阅（locksub/<id>/<sid>.json，每订阅者一文件）──
    async subscribe(id, rec) { atomicWriteJson(lockSubFile(id, rec.sid), rec) },
    async unsubscribe(id, sid) {
      try { unlinkSync(lockSubFile(id, sid)) } catch { /* 不存在忽略 */ }
      try { rmdirSync(lockSubDir(id)) } catch { /* 非空/不存在忽略 */ } // 空目录顺带清
    },
    async listSubscribers(id) {
      let names
      try { names = readdirSync(lockSubDir(id)) } catch { return [] }
      const out = []
      for (const n of names) {
        if (!n.endsWith('.json')) continue
        const r = readJson(join(lockSubDir(id), n))
        if (r && typeof r.alias === 'string') out.push(r)
      }
      return out.sort((a, b) => (a.ts || 0) - (b.ts || 0)) // FIFO：早订阅优先
    },
    async listSubLockIds() {
      try { return readdirSync(lockSubRoot()) } catch { return [] }
    },
  }
}
