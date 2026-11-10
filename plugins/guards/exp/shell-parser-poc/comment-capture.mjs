import { parse } from 'sh-syntax';
function walk(n, out) {
  if (!n || typeof n !== 'object') return out;
  if (Array.isArray(n)) { for (const x of n) walk(x, out); return out; }
  if (n.Hash && typeof n.Text === 'string') out.push({ off: n.Hash.Offset, len: 1 + n.Text.length, text: n.Text });
  for (const k of Object.keys(n)) walk(n[k], out);
  return out;
}
const cases = [
  'ls  # git checkout .',
  '# git stash',
  'git status\n# 别用 git reset --hard\ngit log -1',
  'echo "a # b"',
  'echo a#b',
  'x=$(git rev-parse HEAD) # git reset --hard',
  'echo hi  # git stash',
];
for (const src of cases) {
  const f = await parse(src);
  const cs = walk(f, []);
  console.log(`${JSON.stringify(src).padEnd(48)} -> ${JSON.stringify(cs)}`);
}
