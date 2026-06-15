// common/lib/storage/fs/message.mjs
import { join } from 'node:path'
import { writeMessage, listMessages, moveMessage, maxId, readJson, atomicWriteJson } from '../../store.mjs'
import { broadcastDir, broadcastTmpDir, inboxNew, inboxCur, inboxTmp } from '../../paths.mjs'

function loc(channel) {
  if (channel.kind === 'broadcast') return { dir: broadcastDir(), tmp: broadcastTmpDir() }
  if (channel.kind === 'inbox') {
    const box = channel.box || 'new'
    return { dir: box === 'cur' ? inboxCur(channel.alias) : inboxNew(channel.alias), tmp: inboxTmp(channel.alias) }
  }
  throw new Error(`未知 channel：${JSON.stringify(channel)}`)
}

export function createFsMessageStore() {
  return {
    // FS 排序令牌 = msg.id（单机单时钟）。返回 order 以统一契约（Redis 阶段返回 seq）。
    async publish(channel, msg) { const { dir, tmp } = loc(channel); writeMessage(dir, tmp, msg); return { order: msg.id } },
    async list(channel) { const { dir } = loc(channel); return listMessages(dir).map((m) => ({ ...m, _order: m.id })) },
    async maxId(channel) { const { dir } = loc(channel); return maxId(dir) },
    async claim(alias, id) {
      const ok = moveMessage(inboxNew(alias), inboxCur(alias), id) // 原子 rename：单一胜出者
      if (!ok) return false
      try { // 胜出者补盖 claimed_ts（缺失时）
        const p = join(inboxCur(alias), `${id}.json`)
        const m = readJson(p)
        if (m && !m.claimed_ts) atomicWriteJson(p, { ...m, claimed_ts: new Date().toISOString() })
      } catch { /* best-effort；GC 迁移期对缺失 claimed_ts 回退 mtime */ }
      return true
    },
  }
}
