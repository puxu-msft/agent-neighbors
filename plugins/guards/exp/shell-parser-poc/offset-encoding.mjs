import { parse } from 'sh-syntax';
function walk(n, out) {
  if (!n || typeof n !== 'object') return out;
  if (Array.isArray(n)) { for (const x of n) walk(x, out); return out; }
  if (n.Hash && typeof n.Text === 'string') out.push({ off: n.Hash.Offset, text: n.Text });
  for (const k of Object.keys(n)) walk(n[k], out);
  return out;
}
for (const src of ['echo 中文 # git stash', 'echo 🚀 # git stash', 'echo ascii # git stash']) {
  const f = await parse(src);
  const c = walk(f, [])[0];
  const jsIdx = src.indexOf('#');
  const byteIdx = Buffer.byteLength(src.slice(0, jsIdx), 'utf8');
  console.log(`${JSON.stringify(src)}\n   Offset=${c.off}  JS下标=${jsIdx}  字节下标=${byteIdx}  -> ${c.off === jsIdx ? 'JS 下标' : c.off === byteIdx ? '字节下标' : '两者都不是!'}`);
  console.log(`   按 Offset 切出: ${JSON.stringify(src.slice(c.off))}`);
}
