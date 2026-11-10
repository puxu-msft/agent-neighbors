const t0 = process.hrtime.bigint();
const sh = (await import('mvdan-sh')).default;
const t1 = process.hrtime.bigint();
const parser = sh.syntax.NewParser();
const src = 'git status\n# 别用 git reset --hard\ncat <<EOF\ngit stash\nEOF\necho "a # b" && git log -1';
const f = parser.Parse(src, 'x.sh');
const t2 = process.hrtime.bigint();
console.log(JSON.stringify({ import_ms: Number(t1-t0)/1e6, parse_ms: Number(t2-t1)/1e6, ok: !!f }));
