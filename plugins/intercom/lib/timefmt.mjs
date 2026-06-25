// 纯时间渲染（注入 now，零依赖，可测）。被钩子裸跑与 MCP 共用，故只用 JS 内建。
// 风格：绝对本地时间「YYYY-MM-DD HH:MM:SS」——总是带全年份（不再按月份省略），不用相对（"几分钟前"）。
const pad2 = (n) => String(n).padStart(2, '0')
function fmt(d) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
}
// 绝对本地时钟「YYYY-MM-DD HH:MM:SS」（含全年份）；无/非法 ts → ''。
export function clockOf(tsISO) {
  const t = Date.parse(tsISO ?? '')
  if (Number.isNaN(t)) return ''
  return fmt(new Date(t))
}
// 当前时间锚点「YYYY-MM-DD HH:MM:SS」（本地，fresh，各处取 fresh now 故不陈旧）。
export function nowStamp(nowMs) { return fmt(new Date(nowMs)) }
// 单条目时间标签：绝对全日期（不再相对）；无/非法 ts → ''（调用方不加）。
export function timeLabel(tsISO) { return clockOf(tsISO) }

// 时间区间边界解析（query 的 since/until 用）。零依赖、纯函数、可独立单测。
// 裸日期 YYYY-MM-DD 按**本地**解释：下界取当天 00:00:00.000、上界（end=true）取当天 23:59:59.999；
// 带时间/时区的串按其自身语义（无时区=本地、有 Z/±offset=绝对）。
// 返回：number（epoch ms）/ NaN（非法）/ null（未给：空串或 null/undefined）。
const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/
export function parseTimeBound(str, { end = false } = {}) {
  if (str == null) return null
  const s = String(str).trim()
  if (s === '') return null
  const m = DATE_ONLY.exec(s)
  if (m) {
    const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3])
    const dt = end ? new Date(y, mo - 1, d, 23, 59, 59, 999) : new Date(y, mo - 1, d, 0, 0, 0, 0)
    // 校验无溢出（如 2026-02-31 被 JS 滚动到 3 月、2026-13-45 越界）→ 非法。
    if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) return NaN
    return dt.getTime()
  }
  const t = Date.parse(s)
  return Number.isNaN(t) ? NaN : t
}
