// lib/diff.mjs — 两个 split index.json 之间的**结构 diff**，归一 minifier 改名噪音。
//
// 背景：`unbun split` 为一个二进制产出 modules/index.json（{version,helpers,count,modules:[{seq,handle,
// kind,bytes,start,end,file}]}）。跨版本对比时，同一模块的 minified handle 名会变（如 esm 的 205=`b` vs
// 201=`E`）——若只按 handle 判定，会因改名把「其实没变的模块」误报成「全变了」。diff 的核心价值就是
// **归一这种改名噪音**：改名（handle 变、内容同）归 renamed，不算 changed。
//
// 身份/配对策略（两趟，借鉴 git rename detection：先精确路径匹配、再对残余做相似度匹配）：
//   Pass 1 — 按 handle 精确配对（handle 未改名时是稳定身份）：
//     · 两边 handle 同 → 再比 (kind,bytes)：全同 → unchanged；有别 → changed（handle 未变、内容变）。
//   Pass 2 — 对 Pass 1 的残余（只在一边出现的 handle）按内容指纹 (kind,bytes) 配对，捕获改名：
//     · 残余 A 与残余 B 指纹同 → renamed（记 oldHandle→newHandle）；仍无配 → removed / added。
//
// 为何指纹用 (kind,bytes)：diff 只消费 index.json（不含模块源），无法算内容规范化哈希。bytes 精确、
// 跨版本对同一模块大概率稳定，(kind,bytes) 是**近似身份**。局限：① 改名同时又改内容的模块无法同时识别
// 「改名+改动」，会退化成 removed+added（两个信号都变、metadata 不足以关联）；② 极少数不同模块恰好
// (kind,bytes) 撞车会误配为 renamed。真正稳健的身份需 split 输出模块内容哈希 —— 记为 follow-up，
// **本任务不改 split**。handle 在真 bundle 里可重复（多模块同名 `b`），故 Pass 1 用 multiset 桶配对，
// 桶内优先配同 (kind,bytes)（unchanged）再配残余（changed），把误报的 changed 压到最小。
//
// 纯数据、纯函数，不碰二进制、不写盘（写盘在 cli.runDiff）。

// 指纹键：内容近似身份 = (kind, bytes)。
function fp(m) {
  return `${m.kind}:${m.bytes}`
}

// 把模块数组按 key(m) 分桶成 Map<key, Array<mod>>（保序，供 multiset 配对）。
function bucketize(mods, key) {
  const map = new Map()
  for (const m of mods) {
    const k = key(m)
    let arr = map.get(k)
    if (!arr) map.set(k, (arr = []))
    arr.push(m)
  }
  return map
}

// diffModuleSets(indexA, indexB) → { added, removed, changed, renamed, unchanged }
//   added    : 只在 B 的模块对象数组
//   removed  : 只在 A 的模块对象数组
//   changed  : [{ handle, a, b }]（handle 未变，内容特征 kind/bytes 变；a/b 为两版模块对象）
//   renamed  : [{ oldHandle, newHandle, a, b }]（改名归一，内容指纹同、handle 变）
//   unchanged: number（handle+kind+bytes 全同的模块数）
export function diffModuleSets(indexA, indexB) {
  const modsA = indexA?.modules ?? []
  const modsB = indexB?.modules ?? []

  const changed = []
  let unchanged = 0
  const leftoverA = []
  const leftoverB = []

  // ── Pass 1：按 handle 精确配对（multiset 桶）───────────────────────────────────
  const bucketA = bucketize(modsA, (m) => m.handle)
  const bucketB = bucketize(modsB, (m) => m.handle)
  const handles = new Set([...bucketA.keys(), ...bucketB.keys()])
  for (const h of handles) {
    const as = [...(bucketA.get(h) ?? [])]
    const bs = [...(bucketB.get(h) ?? [])]

    // 桶内先配同指纹 (kind,bytes) → unchanged（把误报的 changed 压到最小）。
    const bByFp = bucketize(bs, fp)
    const restA = []
    for (const a of as) {
      const q = bByFp.get(fp(a))
      if (q && q.length) {
        q.shift() // 从 B 桶取走一个同指纹项 → unchanged
        unchanged++
      } else {
        restA.push(a)
      }
    }
    // B 桶里没被 unchanged 取走的残余（仍带 handle h）。
    const restB = []
    for (const arr of bByFp.values()) for (const b of arr) restB.push(b)

    // 桶内 handle 相同、指纹不同的残余 → 逐对 changed（handle 未变、内容变）。
    const paired = Math.min(restA.length, restB.length)
    for (let i = 0; i < paired; i++) {
      changed.push({ handle: h, a: restA[i], b: restB[i] })
    }
    // 桶内多出来的（handle 只够一边）→ 丢进跨 handle 残余池，交 Pass 2 做改名检测。
    for (let i = paired; i < restA.length; i++) leftoverA.push(restA[i])
    for (let i = paired; i < restB.length; i++) leftoverB.push(restB[i])
  }

  // ── Pass 2：对残余按内容指纹 (kind,bytes) 配对 → renamed；仍无配 → removed / added ──────
  const renamed = []
  const removed = []
  const added = []
  const leftBByFp = bucketize(leftoverB, fp)
  for (const a of leftoverA) {
    const q = leftBByFp.get(fp(a))
    if (q && q.length) {
      const b = q.shift()
      renamed.push({ oldHandle: a.handle, newHandle: b.handle, a, b })
    } else {
      removed.push(a)
    }
  }
  // B 残余里没被改名配走的 → added。
  for (const arr of leftBByFp.values()) for (const b of arr) added.push(b)

  return { added, removed, changed, renamed, unchanged }
}
