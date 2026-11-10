const Parser = require('tree-sitter');
const Bash = require('tree-sitter-bash');
const p = new Parser(); p.setLanguage(Bash);
for (const src of ['echo ascii # x', 'echo 中文 # x', 'echo 🚀 # x']) {
  const t = p.parse(src);
  let c = null;
  (function w(n){ if(n.type==='comment') c=n; for(let i=0;i<n.childCount;i++) w(n.child(i)); })(t.rootNode);
  const js = src.indexOf('#'), by = Buffer.byteLength(src.slice(0, js), 'utf8');
  const unit = c.startIndex === js ? 'JS(UTF-16)下标' : c.startIndex === by ? '字节偏移' : `两者都不是(${c.startIndex})`;
  console.log(`${JSON.stringify(src).padEnd(22)} ts.startIndex=${String(c.startIndex).padEnd(3)} JS=${String(js).padEnd(3)} byte=${String(by).padEnd(3)} -> ${unit}`);
}
