// common/lib/storage/fs/message.mjs
import { join } from 'node:path'
import { unlinkSync, readdirSync } from 'node:fs'
import { writeMessage, listMessages, maxId, readJson, createJsonExclusive } from '../../store.mjs'
import { broadcastDir, broadcastTmpDir, inboxNew, inboxCur, inboxTmp, neighborsDir } from '../../paths.mjs'

const ID_RE = /^[A-Za-z0-9_-]+$/ // 防 id 含路径穿越字符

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
    // 单一胜出：用 O_EXCL 抢建 cur/<id>（Win32 rename 非可靠单胜出，createJsonExclusive 在 Win32+POSIX 皆原子独占）。
    // 胜出者把 {...msg, claimed_ts} 原子写入 cur（无 claimed_ts 缺失窗口）；无论胜负都幂等清掉 new/<id>。
    async claim(alias, id) {
      if (!ID_RE.test(id)) return false
      const src = join(inboxNew(alias), `${id}.json`)
      const dst = join(inboxCur(alias), `${id}.json`)
      const msg = readJson(src)
      if (!msg) return false // 已被认领 / 不存在
      const won = createJsonExclusive(dst, { ...msg, claimed_ts: new Date().toISOString() })
      try { unlinkSync(src) } catch { /* 已移走/ENOENT 忽略 */ }
      return won
    },
    // 删除单条消息（gc 用）。幂等：不存在则 no-op。id 非法 → no-op（防穿越）。
    async delete(channel, id) {
      if (!ID_RE.test(id)) return
      try { unlinkSync(join(loc(channel).dir, `${id}.json`)) } catch { /* ENOENT 忽略 */ }
    },
    // 枚举所有有信箱的别名（gcInboxCur 用）。FS：读 inbox/ 下的子目录名；不存在 → []。
    async listInboxAliases() {
      try { return readdirSync(join(neighborsDir(), 'inbox'), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name) }
      catch { return [] }
    },
  }
}
