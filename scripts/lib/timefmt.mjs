// 纯时间渲染（注入 now，零依赖，可测）。被钩子裸跑与 MCP 共用，故只用 JS 内建。
const pad2 = (n) => String(n).padStart(2, '0')

// 相对年龄：刚刚 / N 分钟前 / N 小时前 / N 天前。<60s（含未来/时钟偏移）→ 刚刚；无/非法 ts → null。
export function formatAge(tsISO, nowMs) {
  if (!tsISO) return null
  const t = Date.parse(tsISO)
  if (Number.isNaN(t)) return null
  const sec = Math.floor((nowMs - t) / 1000)
  if (sec < 60) return '刚刚'
  const min = Math.floor(sec / 60)
  if (min < 60) return `${min} 分钟前`
  const hr = Math.floor(min / 60)
  if (hr < 24) return `${hr} 小时前`
  return `${Math.floor(hr / 24)} 天前`
}

// 绝对本地时钟 MM-DD HH:MM；无/非法 ts → ''。
export function clockOf(tsISO) {
  const t = Date.parse(tsISO ?? '')
  if (Number.isNaN(t)) return ''
  const d = new Date(t)
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

// 当前时间锚点 YYYY-MM-DD HH:MM（本地）。各处渲染时取 fresh now，故不会陈旧。
export function nowStamp(nowMs) {
  const d = new Date(nowMs)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

// 单条目的「相对·绝对」标签：「5 分钟前·06-15 14:32」；无/非法 ts → ''（调用方不加）。
export function timeLabel(tsISO, nowMs) {
  const abs = clockOf(tsISO)
  if (!abs) return ''
  const rel = formatAge(tsISO, nowMs)
  return rel ? `${rel}·${abs}` : abs
}
