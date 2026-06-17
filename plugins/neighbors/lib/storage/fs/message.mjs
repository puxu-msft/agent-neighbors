// common/lib/storage/fs/message.mjs
import { join } from 'node:path'
import { unlinkSync, readdirSync, rmSync } from 'node:fs'
import { writeMessage, listMessages, maxId, readJson, createJsonExclusive } from '../../store.mjs'
import { broadcastDir, broadcastTmpDir, inboxNew, inboxCur, inboxTmp, inboxDir, neighborsDir } from '../../paths.mjs'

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
    // 整箱删（gcDeadSessions 回收死会话信箱用）：删该别名 new+cur+tmp 全部。原子-ish（单 rmSync）+ 顺带清空目录。
    // 别名非法 → no-op（inboxDir 内部 assertAlias 抛，吞掉）。幂等：不存在则 no-op。
    async deleteInbox(alias) {
      try { rmSync(inboxDir(alias), { recursive: true, force: true }) } catch { /* 非法别名/ENOENT 忽略 */ }
    },
  }
}
