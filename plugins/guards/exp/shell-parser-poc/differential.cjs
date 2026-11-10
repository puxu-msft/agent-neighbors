#!/usr/bin/env node
// differential.cjs — 双 oracle 差分：sh-syntax（mvdan/sh，WASM）对 tree-sitter-bash。
//
// 为什么要两个：护栏要靠解析器判定「这段文本是注释/heredoc 正文，不是代码」。这个判定
// 一旦错，护栏要么瞎掉（把代码当注释剥掉），要么继续误报。单一解析器无法自证，而
// Python shlex 已实测与 bash 不一致（`echo a#b`、`echo ${#x}`），不能当 oracle。
// 这两个是完全独立的实现血统（Go 手写递归下降 对 tree-sitter 生成的 GLR 语法），
// 它们一致时结论可信，不一致时就是需要人看的发现。
//
// 关键：两者的偏移单位不同，必须先归一，否则差分自己会报出一堆假分歧。
//   sh-syntax        → 字节偏移（Go 语义）
//   tree-sitter-bash → JS/UTF-16 下标（node binding 收 JS 字符串时转换过）
// 本文件统一折算到**字节**，因为最终要在 Buffer 上做剥离。
//
// 运行：先按 README 装好依赖，然后 `node differential.cjs`。

const Parser = require('tree-sitter');
const Bash = require('tree-sitter-bash');

// JS/UTF-16 下标 → 字节偏移。
const toByte = (src, jsIndex) => Buffer.byteLength(src.slice(0, jsIndex), 'utf8');

// ── oracle A：sh-syntax ──────────────────────────────────────────────────────
// 返回 {spans, error}。error 非空表示解析失败——那是 fail-closed 信号，不是「没有注释」。
async function viaShSyntax(src) {
  const { parse } = await import('sh-syntax');
  let file;
  try {
    file = await parse(src);
  } catch (e) {
    return { spans: null, error: String(e.message ?? e) };
  }
  const spans = [];
  (function walk(n) {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) return void n.forEach(walk);
    // 注释：用 Pos/End 而不是 `1 + Text.length`——Text 是 JS 字符串，其 .length 是
    // UTF-16 单位，而 Offset 是字节，混用会在任何非 ASCII 注释上算错跨度。
    if (n.Hash && typeof n.Text === 'string' && n.Pos && n.End) {
      spans.push({ kind: 'comment', start: n.Pos.Offset, end: n.End.Offset });
    }
    if (n.Hdoc && n.Hdoc.Pos && n.Hdoc.End) {
      spans.push({ kind: 'heredoc', start: n.Hdoc.Pos.Offset, end: n.Hdoc.End.Offset });
    }
    Object.keys(n).forEach((k) => walk(n[k]));
  })(file);
  return { spans: dedupe(spans), error: null };
}

// ── oracle B：tree-sitter-bash ───────────────────────────────────────────────
// tree-sitter 从不抛错，它把无法解析的部分标成 ERROR 节点。所以「解析失败」在这一侧
// 表现为树里存在 ERROR/MISSING，必须显式检出，否则未闭合引号会被当成解析成功。
function viaTreeSitter(src) {
  const p = new Parser();
  p.setLanguage(Bash);
  const tree = p.parse(src);
  const spans = [];
  let bad = false;
  (function walk(n) {
    if (n.type === 'ERROR' || n.isMissing) bad = true;
    if (n.type === 'comment') spans.push({ kind: 'comment', start: toByte(src, n.startIndex), end: toByte(src, n.endIndex) });
    if (n.type === 'heredoc_body') spans.push({ kind: 'heredoc', start: toByte(src, n.startIndex), end: toByte(src, n.endIndex) });
    for (let i = 0; i < n.childCount; i++) walk(n.child(i));
  })(tree.rootNode);
  return { spans: dedupe(spans), error: bad ? 'ERROR/MISSING node in tree' : null };
}

const dedupe = (spans) => {
  const seen = new Set();
  return spans
    .filter((s) => {
      const k = `${s.kind}:${s.start}:${s.end}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .sort((a, b) => a.start - b.start || a.end - b.end);
};

const fmt = (r) => (r.error ? `<失败: ${r.error.slice(0, 40)}>` : r.spans.map((s) => `${s.kind}[${s.start},${s.end})`).join(' ') || '(无)');

// 把 spans 覆盖的字节抹成空格，得到「护栏还会看到的代码」。
// **这才是决策相关的投影**：待断言的是「危险文本不再被当作代码」，不是「两个解析器的偏移
// 逐字节相同」。两者的跨度约定本就不同（sh-syntax 的 Hdoc 含结束界定符、tree-sitter 的
// heredoc_body 不含；缩进 heredoc 一个含前导 tab 一个不含），拿原始偏移做判据会把
// 纯粹的约定差异报成分歧，而真正该抓的语义分歧反而淹没在噪声里。
function mask(src, spans) {
  const buf = Buffer.from(src, 'utf8');
  for (const s of spans) buf.fill(0x20, s.start, Math.min(s.end, buf.length));
  return buf.toString('utf8');
}

// 语料：全部来自对现行护栏的实测形态，见 ../../docs/2026-08-11-shell-parser-poc.md。
//
// 每条带显式期望，而不是「两个解析器输出相同」。原因：两者的跨度约定本就不同
// （sh-syntax 的 Hdoc 含结束界定符、tree-sitter 的 heredoc_body 不含；缩进 heredoc
// 一个含前导 tab 一个不含），拿输出全等做判据会把纯约定差异报成分歧。待断言的命题是
// **「危险文本不再被当作代码，合法代码仍然可见」**，判据就必须直接问这句话。
//
//   mustMask — 掩码后**不得**残留（否则护栏还会误报，或更糟：把它当命令）
//   mustKeep — 掩码后**必须**仍在（否则护栏瞎掉，真命令被当注释吃掉）
const CORPUS = [
  ['行尾注释', 'ls  # git checkout .', ['git checkout .'], ['ls']],
  ['纯注释', '# git stash', ['git stash'], []],
  ['多行脚本中的告诫注释', 'git status\n# 别用 git reset --hard\ngit log -1', ['git reset --hard'], ['git status', 'git log -1']],
  ['命令替换后的注释', 'x=$(git rev-parse HEAD) # git reset --hard', ['git reset --hard'], ['git rev-parse HEAD']],
  ['非 ASCII 前缀 + 注释', 'echo 中文 # git stash', ['git stash'], ['echo 中文']],
  ['emoji 前缀 + 注释', 'echo 🚀 # git stash', ['git stash'], ['echo 🚀']],
  ['非 ASCII 注释正文', 'ls # 中文注释', ['中文注释'], ['ls']],
  ['词内 # 不是注释', 'echo a#b', [], ['echo a#b']],
  ['${#x} 不是注释', 'echo ${#x}', [], ['${#x}']],
  ['双引号内 # 不是注释', 'echo "a # b"', [], ['a # b']],
  ['单引号内 # 不是注释', "echo 'a # b'", [], ['a # b']],
  // 转义 # 后 `git stash` 是 echo 的参数，仍然是代码——护栏照拦。那属于「命令位判定」
  // 那一期要解决的问题（P3），不是注释剥离的职责，这里把边界固定下来。
  ['转义 # 不是注释', 'echo \\# git stash', [], ['git stash']],
  ['heredoc 正文', 'cat > n.md <<EOF\ngit stash\nEOF', ['git stash'], ['cat > n.md']],
  ['heredoc 引号界定符', "cat > n.md <<'EOF'\ngit reset --hard\nEOF", ['git reset --hard'], ['cat > n.md']],
  ['heredoc 缩进形态', 'cat <<-EOF\n\tgit stash\n\tEOF', ['git stash'], ['cat']],
  ['heredoc 正文里的 #', 'cat <<EOF\n# git stash\nEOF', ['git stash'], ['cat']],
  ['未闭合双引号（应 fail-closed）', 'echo "unterminated # git stash', null, null],
  ['未闭合单引号（应 fail-closed）', "echo 'unterminated # git stash", null, null],
  ['逃生舱前缀', 'GIT_DISCIPLINE_OK=1 git add -A  # 有意为之', ['有意为之'], ['GIT_DISCIPLINE_OK=1 git add -A']],
  ['管道与注释', 'git log --oneline | head -5  # git reset --hard', ['git reset --hard'], ['git log --oneline']],
];

// 对单个 oracle 判定期望是否满足。mustMask 为 null 表示「本例期望解析失败」。
function judge(src, res, mustMask, mustKeep) {
  if (mustMask === null) return { ok: !!res.error, why: res.error ? '按期望失败' : '期望解析失败，却解析成功' };
  if (res.error) return { ok: false, why: `意外解析失败: ${res.error.slice(0, 40)}` };
  const masked = mask(src, res.spans);
  const leaked = mustMask.filter((t) => masked.includes(t));
  const lost = mustKeep.filter((t) => !masked.includes(t));
  if (leaked.length) return { ok: false, why: `应遮未遮: ${JSON.stringify(leaked)}` };
  if (lost.length) return { ok: false, why: `应留被遮: ${JSON.stringify(lost)}` };
  return { ok: true, why: '' };
}

(async () => {
  let pass = 0;
  const failures = [];
  for (const [name, src, mustMask, mustKeep] of CORPUS) {
    const a = await viaShSyntax(src);
    const b = viaTreeSitter(src);
    const ja = judge(src, a, mustMask, mustKeep);
    const jb = judge(src, b, mustMask, mustKeep);
    const ok = ja.ok && jb.ok;
    if (ok) pass++;
    else failures.push({ name, src, ja, jb });
    const spansDiffer = !a.error && !b.error && JSON.stringify(a.spans) !== JSON.stringify(b.spans);
    console.log(`${ok ? (spansDiffer ? '≈' : '✔') : '✘'} ${name}`);
    if (!ok || process.env.VERBOSE) {
      console.log(`    src        ${JSON.stringify(src)}`);
      console.log(`    sh-syntax  ${fmt(a)}${ja.ok ? '' : '  ← ' + ja.why}`);
      console.log(`    tree-sitter${fmt(b)}${jb.ok ? '' : '  ← ' + jb.why}`);
    }
  }
  console.log(`\n两个 oracle 均满足期望：${pass}/${CORPUS.length}`);
  console.log('（≈ 表示两者跨度约定不同但都满足期望——这是已知且无害的差异，不是分歧）');
  if (failures.length) {
    console.log('\n未满足期望：');
    for (const f of failures) {
      console.log(`  - ${f.name}: ${JSON.stringify(f.src)}`);
      if (!f.ja.ok) console.log(`      sh-syntax  ${f.ja.why}`);
      if (!f.jb.ok) console.log(`      tree-sitter ${f.jb.why}`);
    }
  }
  process.exitCode = failures.length ? 1 : 0;
})();
