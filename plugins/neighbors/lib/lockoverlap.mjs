// 锁资源冲突判定（命名空间感知）。输入 a/b 为 {ns, canonical}。
// - path 命名空间：边界感知分段前缀重叠（src/au 不撞 src/auth；src/auth 与 src/auth/login 冲突）。canonical 须为 canonicalizeResource 输出（无空段/尾斜杠）。
// - op 命名空间：扁平精确名相等。
// - 跨命名空间（nsA!==nsB）永不冲突。
// ns 缺省（undefined）一律视作 'path'：向后兼容升级前无 ns 字段的旧锁/旧 wait（消除迁移期双授）。
function segs(canonical) { return canonical.split('/') }
export function isPrefix(p, q) { return p.length <= q.length && p.every((s, i) => s === q[i]) }
export function conflict(a, b) {
  const nsA = a.ns ?? 'path', nsB = b.ns ?? 'path'
  if (nsA !== nsB) return false
  if (nsA === 'op') return a.canonical === b.canonical
  const pa = segs(a.canonical), pb = segs(b.canonical)
  return isPrefix(pa, pb) || isPrefix(pb, pa)
}
