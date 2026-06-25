// 纯函数查询核：定界后的消息数组 → 过滤 + 排序（按 _order）+ 分页（游标 before/after 或 offset）。
// 无 IO：unanswered 所需的「as 已回复集」由调用方（handler）通过 repliedRefs 传入。
// 抽出为纯函数，使排序/分页可用 id≠_order 的合成数组做**独立 oracle** 单测（FS 后端 _order===id 无法区分）。
import { shortRef } from './store.mjs'

const byOrderAsc = (a, b) => (a._order < b._order ? -1 : a._order > b._order ? 1 : 0)

// 返回 { page, footerDir, footerRef } 或 { error: 'not-found'|'ambiguous', ref }。
export function selectMessages(messages, opts = {}) {
  const { sender = null, contains = null, unanswered = false, viewer = null, repliedRefs = null,
    sinceMs = null, untilMs = null, before = null, after = null, offset = 0, limit = 20 } = opts
  const sorted = messages.filter((m) => m && m._order != null).sort(byOrderAsc)

  // 锚点解析：对定界后、过滤前的集合，按 shortRef 定位（解析独立于过滤，改过滤不失效）。
  let anchorOrder = null, dir = null
  if (before || after) {
    const ref = before || after
    const matches = sorted.filter((m) => shortRef(m.id) === ref)
    if (matches.length === 0) return { error: 'not-found', ref }
    if (matches.length > 1) return { error: 'ambiguous', ref }
    anchorOrder = matches[0]._order
    dir = before ? 'before' : 'after'
  }

  // 过滤（sender ∧ contains ∧ since ∧ until ∧ unanswered，AND 叠加）
  let f = sorted
  if (sender) f = f.filter((m) => m.from === sender)
  if (contains) { const n = contains.toLowerCase(); f = f.filter((m) => (m.body || '').toLowerCase().includes(n)) }
  // 时间区间（闭区间，按消息 ts 的 epoch ms）。无/非法 ts 的消息在启用时间过滤时被排除。
  if (sinceMs != null) f = f.filter((m) => { const t = Date.parse(m.ts); return !Number.isNaN(t) && t >= sinceMs })
  if (untilMs != null) f = f.filter((m) => { const t = Date.parse(m.ts); return !Number.isNaN(t) && t <= untilMs })
  if (unanswered) {
    const replied = repliedRefs || new Set()
    f = f.filter((m) => m.expects_reply === true && m.from !== viewer && !replied.has(shortRef(m.id)))
  }

  // 分页
  let page, footerDir = null, footerRef = null
  if (dir === 'before') {
    const older = f.filter((m) => m._order < anchorOrder)
    page = older.slice(-limit)
    if (page.length && older.length > page.length) { footerDir = 'before'; footerRef = shortRef(page[0].id) }
  } else if (dir === 'after') {
    const newer = f.filter((m) => m._order > anchorOrder)
    page = newer.slice(0, limit)
    if (page.length && newer.length > page.length) { footerDir = 'after'; footerRef = shortRef(page[page.length - 1].id) }
  } else {
    const off = Number.isInteger(offset) && offset > 0 ? offset : 0
    const end = f.length - off
    const start = end <= 0 ? 0 : Math.max(0, end - limit)
    page = end <= 0 ? [] : f.slice(start, end)
    if (page.length && start > 0) { footerDir = 'before'; footerRef = shortRef(page[0].id) }
  }
  return { page, footerDir, footerRef }
}
