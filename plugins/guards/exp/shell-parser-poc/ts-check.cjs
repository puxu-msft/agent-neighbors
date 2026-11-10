const Parser = require('tree-sitter');
const Bash = require('tree-sitter-bash');
const p = new Parser();
p.setLanguage(Bash);
const src = 'ls # 中文注释\ncat <<EOF\ngit stash\nEOF';
const tree = p.parse(src);
const found = [];
(function walk(n) {
  if (n.type === 'comment' || n.type === 'heredoc_body') {
    found.push({ type: n.type, startIndex: n.startIndex, endIndex: n.endIndex, text: n.text });
  }
  for (let i = 0; i < n.childCount; i++) walk(n.child(i));
})(tree.rootNode);
console.log('tree-sitter-bash OK');
console.log(JSON.stringify(found, null, 1));
console.log('src JS length =', src.length, ' byte length =', Buffer.byteLength(src, 'utf8'));
