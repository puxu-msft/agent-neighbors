// common/lib/storage/mutex.mjs
// 每 key 的进程内异步互斥：把同一 key 的回调按到达序串行（消除 §5.1 异步让步点引入的交错）。
// 不同 key 互不阻塞。回调抛错只影响该次调用，不卡死后续。
const tails = new Map()

export async function withKeyLock(key, fn) {
  const prev = tails.get(key) ?? Promise.resolve()
  let release
  const mine = new Promise((res) => { release = res })
  tails.set(key, mine)
  try { await prev } catch { /* 前序错误不阻断排队 */ }
  try {
    return await fn()
  } finally {
    release()
    if (tails.get(key) === mine) tails.delete(key)
  }
}
