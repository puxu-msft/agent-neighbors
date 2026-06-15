// 纯时间渲染（注入 now，零依赖，可测）。被钩子裸跑与 MCP 共用，故只用 JS 内建。
// 风格：精简绝对本地时间「[YYYY-]MM-DD HH:MM:SS」——不用相对（"几分钟前"）；仅当 now 处于
// 1 月或 12 月（跨年边界易混）才带年份，其余月份省略年份。
const pad2 = (n) => String(n).padStart(2, '0')
const yearNeeded = (nowMs) => { const m = new Date(nowMs).getMonth(); return m === 0 || m === 11 }
function fmt(d, nowMs) {
  const yr = yearNeeded(nowMs) ? `${d.getFullYear()}-` : ''
  return `${yr}${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
}
// 绝对本地时钟「[YYYY-]MM-DD HH:MM:SS」；无/非法 ts → ''。年份依 now 决定（仅跨年边界月带）。
export function clockOf(tsISO, nowMs = Date.now()) {
  const t = Date.parse(tsISO ?? '')
  if (Number.isNaN(t)) return ''
  return fmt(new Date(t), nowMs)
}
// 当前时间锚点「[YYYY-]MM-DD HH:MM:SS」（本地，fresh，各处取 fresh now 故不陈旧）。
export function nowStamp(nowMs) { return fmt(new Date(nowMs), nowMs) }
// 单条目时间标签：精简绝对（不再相对）；无/非法 ts → ''（调用方不加）。
export function timeLabel(tsISO, nowMs) { return clockOf(tsISO, nowMs) }
