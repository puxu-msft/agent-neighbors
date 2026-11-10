import { parse } from 'sh-syntax';
const cases = [
  ['注释', 'ls  # git checkout .'],
  ['词内#非注释', 'echo a#b'],
  ['${#x}非注释', 'echo ${#x}'],
  ['双引号内#', 'echo "a # b"'],
  ['heredoc正文', 'cat > n.md <<EOF\ngit stash\nEOF'],
  ['heredoc引号界定', "cat > n.md <<'EOF'\ngit reset --hard\nEOF"],
  ['未闭合引号', 'echo "unterminated # git stash'],
  ['命令替换', 'echo $(git stash)'],
  ['赋值前缀', 'GIT_DISCIPLINE_OK=1 git add -A'],
];
for (const [name, src] of cases) {
  try {
    const f = await parse(src);
    const stmts = f.Stmts ?? [];
    const cmds = stmts.map(s => {
      const c = s.Cmd;
      const words = (c?.Args ?? []).map(a => (a.Parts ?? []).map(p => p.Value ?? `<${p.Type ?? '?'}>`).join(''));
      const assigns = (c?.Assigns ?? []).map(a => a.Name?.Value + '=' + ((a.Value?.Parts ?? []).map(p => p.Value ?? '').join('')));
      return { assigns, words };
    });
    console.log(`✔ ${name.padEnd(14)} stmts=${stmts.length} ${JSON.stringify(cmds)}`);
  } catch (e) {
    console.log(`✘ ${name.padEnd(14)} ERROR: ${String(e).slice(0, 90)}`);
  }
}
