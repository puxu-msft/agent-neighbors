import { statusFile } from './paths.mjs'
import { atomicWriteJson, readJson } from './store.mjs'
import { onlineAliases } from './sessions.mjs'

export function setStatus(alias, text) {
  atomicWriteJson(statusFile(alias), { alias, text, ts: new Date().toISOString() })
}
export function getStatus(alias) { return readJson(statusFile(alias)) }

// 纯函数：把状态时间戳渲染成相对新鲜度（注入 now 便于测试）。无/非法 ts → null（调用方不加后缀）。
export function formatAge(tsISO, nowMs) {
  if (!tsISO) return null
  const t = Date.parse(tsISO)
  if (Number.isNaN(t)) return null
  const sec = Math.floor((nowMs - t) / 1000)
  if (sec < 60) return '刚刚' // 含未来/时钟偏移（sec<0）
  const min = Math.floor(sec / 60)
  if (min < 60) return `${min} 分钟前`
  const hr = Math.floor(min / 60)
  if (hr < 24) return `${hr} 小时前`
  return `${Math.floor(hr / 24)} 天前`
}
export function listWithStatus() {
  return onlineAliases().map((o) => {
    const s = getStatus(o.alias)
    return { alias: o.alias, joinedAt: o.joinedAt, text: s?.text ?? null, statusTs: s?.ts ?? null }
  })
}
