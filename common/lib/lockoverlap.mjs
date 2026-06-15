// 锁资源前缀重叠（边界感知，分段比较）：src/au 不撞 src/auth；src/auth 与 src/auth/login 冲突。
// 输入须为 canonicalizeResource 的输出（无空段/尾斜杠）。
function segs(canonical) { return canonical.split('/') }
export function isPrefix(p, q) { return p.length <= q.length && p.every((s, i) => s === q[i]) }
// a、b 冲突 ⟺ 一个是另一个的（含相等）路径前缀。
export function conflict(a, b) {
  const pa = segs(a), pb = segs(b)
  return isPrefix(pa, pb) || isPrefix(pb, pa)
}
