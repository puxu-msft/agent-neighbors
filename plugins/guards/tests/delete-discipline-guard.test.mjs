#!/usr/bin/env node

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

const testDirectory = dirname(fileURLToPath(import.meta.url));
const script = join(testDirectory, '..', 'scripts', 'delete-discipline-guard.mjs');

// 拦截样本一律用仓外的非临时路径。`/tmp` 及系统临时目录属于放行面（见 H 组），拿它当拦截样本会让整组用例空跑。
const VICTIM = '/srv/build-output';

// 不传 cwd 的用例会让护栏退回 `process.cwd()`。从 `/tmp` 下任一目录跑测试时，`./cache` 这类相对目标就落进了放行面，`command rm -r ./cache` 之类的拦截样例会无端转绿——判定依赖运行环境而不是被测逻辑。给一个默认值把这个变量钉住。
const DEFAULT_CWD = '/home/xp';

function run(command, extra = {}) {
  const { env: envOverrides, ...payloadFields } = extra;
  const payload = JSON.stringify({ cwd: DEFAULT_CWD, ...payloadFields, tool_input: { command } });
  const result = spawnSync('node', [script], {
    input: payload,
    encoding: 'utf8',
    timeout: 10000,
    env: envOverrides ? { ...process.env, ...envOverrides } : process.env,
  });
  if (result.error) throw result.error;
  return { code: result.status, stderr: result.stderr || '' };
}

function assertBlocked(command, extra) {
  const result = run(command, extra);
  assert.equal(result.code, 2, `expected BLOCK for: ${command}`);
  assert.match(result.stderr, /删除操作护栏/);
  assert.match(result.stderr, /保全清单/);
}

function assertAllowed(command, extra) {
  const result = run(command, extra);
  assert.equal(result.code, 0, `expected ALLOW for: ${command}\n${result.stderr}`);
  assert.equal(result.stderr, '');
}

let manifestSeq = 0;
function manifestFile(body) {
  const root = mkdtempSync(join(tmpdir(), 'delete-guard-case-'));
  const path = join(root, `manifest-${(manifestSeq += 1)}.json`);
  writeFileSync(path, JSON.stringify(body));
  return path;
}

const REASON = 'verified_disposable_build_output';
const escape = (manifest, reason = REASON) =>
  `DELETE_DISCIPLINE_OK=1 DELETE_DISCIPLINE_MANIFEST=${manifest} DELETE_DISCIPLINE_REASON=${reason}`;

test('blocks recursive and forceful rm operations', () => {
  assertBlocked(`rm -rf ${VICTIM}`);
  assertBlocked(`rm -fr ${VICTIM}`);
  assertBlocked(`rm --recursive ${VICTIM}`);
  assertBlocked('command rm -r ./cache');
  assertBlocked('/usr/bin/rm -Rf ./cache');
});

test('blocks bulk deletion pipelines and find-delete', () => {
  assertBlocked('find ./cache -type f -delete');
  assertBlocked('fd -0 "*.tmp" . | xargs -0 rm -f');
  assertBlocked('printf "%s\\0" a b | xargs -0 rm');
});

test('blocks inline recursive deletion APIs', () => {
  assertBlocked("python3 -c 'import shutil; shutil.rmtree(\"/tmp/cache\")'");
  assertBlocked("python3 - <<'PY'\nfrom pathlib import Path\nimport shutil\nshutil.rmtree(Path('/tmp/cache'))\nPY");
  assertBlocked("node -e 'require(\"fs\").rmSync(\"/tmp/cache\", {recursive:true, force:true})'");
  assertBlocked("bun -e 'await Bun.file(\"x\"); await fs.promises.rm(\"/tmp/cache\", { recursive: true })'");
});

test('inspects literal Python and JavaScript script files before execution', () => {
  const root = mkdtempSync(join(tmpdir(), 'delete-guard-'));
  const py = join(root, 'cleanup.py');
  const js = join(root, 'cleanup.mjs');
  writeFileSync(py, 'import shutil\nshutil.rmtree("/srv/cache")\n');
  writeFileSync(js, 'import { rmSync } from "node:fs"; rmSync("/srv/cache", { recursive: true });\n');

  assertBlocked(`python3 ${py}`);
  assertBlocked(`node ${js}`);
});

test('allows precise single-file deletion and previews', () => {
  assertAllowed('rm -- /srv/known-file.txt');
  assertAllowed("printf '%s\\n' 'shutil.rmtree(\"/srv/cache\")'");
  assertAllowed("echo 'rm -rf /srv/cache'");
  assertAllowed('unlink /srv/known-file.txt');
  assertAllowed("python3 -c 'from pathlib import Path; Path(\"/srv/file\").unlink()'");
  assertAllowed('find /srv/cache -type f -print');
  assertAllowed('git clean -n');
});

test('requires escape hatch, manifest, and reason together', () => {
  const manifest = manifestFile({
    schema_version: 1,
    targets: [VICTIM],
    preserved: [`${VICTIM}/report.json`],
  });

  const base = `rm -rf ${VICTIM}`;
  assertBlocked(`DELETE_DISCIPLINE_OK=1 ${base}`);
  assertBlocked(`DELETE_DISCIPLINE_MANIFEST=${manifest} ${base}`);
  assertBlocked(`DELETE_DISCIPLINE_OK=1 DELETE_DISCIPLINE_MANIFEST=${manifest} ${base}`);
  assertAllowed(`${escape(manifest)} ${base}`);
});

test('rejects malformed or mismatched escape manifests', () => {
  const root = mkdtempSync(join(tmpdir(), 'delete-guard-invalid-'));
  const malformed = join(root, 'malformed.json');
  writeFileSync(malformed, '{}');
  const mismatch = manifestFile({ schema_version: 1, targets: ['/srv/other'], preserved: ['/srv/keep'] });

  assertBlocked(`${escape(malformed)} /usr/bin/rm -rf ${VICTIM}`);
  assertBlocked(`${escape(mismatch)} /usr/bin/rm -rf ${VICTIM}`);
});

test('allows missing, malformed, and unrelated payloads', () => {
  assertAllowed('printf ready');
  const malformed = spawnSync('node', [script], { input: '{', encoding: 'utf8' });
  assert.equal(malformed.status, 0);
});

// ---------------------------------------------------------------------------
// 以下用例来自 2026-08-11 对护栏本身的探针实测，每一条都对应一个当时放行的缺陷。
// 每组都配正控（同一形态改成合规写法必须放行），确保断言不是「一律拦截」的空跑。
// ---------------------------------------------------------------------------

test('A: wildcard manifest targets are no longer a skeleton key', () => {
  const wildcard = manifestFile({ schema_version: 1, targets: ['*'], preserved: ['/srv/keep'] });
  const explicit = manifestFile({ schema_version: 1, targets: [VICTIM], preserved: ['/srv/keep'] });

  assertBlocked(`${escape(wildcard)} rm -rf ${VICTIM}`);
  assertBlocked(`${escape(wildcard)} rm -rf /etc/somewhere-else`);
  assertAllowed(`${escape(explicit)} rm -rf ${VICTIM}`);
});

test('B: the escape hatch does not carry across shell boundaries', () => {
  const manifest = manifestFile({ schema_version: 1, targets: [VICTIM], preserved: ['/srv/keep'] });

  assertBlocked(`${escape(manifest)} true; rm -rf ${VICTIM}`);
  assertBlocked(`${escape(manifest)} echo hi && rm -rf ${VICTIM}`);
  assertBlocked(`${escape(manifest)} rm -rf ${VICTIM} && rm -rf /etc/other`);
  assertAllowed(`${escape(manifest)} rm -rf ${VICTIM}`);
});

test('C: targets are compared as resolved paths, and manifests must be absolute', () => {
  const relative = manifestFile({ schema_version: 1, targets: ['build'], preserved: ['/srv/keep'] });
  const absolute = manifestFile({ schema_version: 1, targets: ['/srv/build'], preserved: ['/srv/keep'] });

  assertBlocked(`${escape(relative)} rm -rf build`, { cwd: '/srv' });
  assertBlocked(`${escape(absolute)} rm -rf build`, { cwd: '/etc' });
  assertAllowed(`${escape(absolute)} rm -rf build`, { cwd: '/srv' });
});

test('C: trailing slashes and dot segments normalize instead of missing the manifest', () => {
  const manifest = manifestFile({ schema_version: 1, targets: [VICTIM], preserved: ['/srv/keep'] });

  assertAllowed(`${escape(manifest)} rm -rf ${VICTIM}/`);
  assertAllowed(`${escape(manifest)} rm -rf /srv/./build-output`);
});

test('C: unresolvable targets need an explicit unenumerated opt-in', () => {
  const literal = manifestFile({ schema_version: 1, targets: ['$T'], preserved: ['/srv/keep'] });
  const opted = manifestFile({
    schema_version: 1,
    targets: ['$T'],
    preserved: ['/srv/keep'],
    allow_unenumerated_targets: true,
  });

  assertBlocked(`${escape(literal)} rm -rf $T`);
  assertAllowed(`${escape(opted)} rm -rf $T`);
});

test('A: unenumerable hazard kinds need the same explicit opt-in', () => {
  const enumerated = manifestFile({ schema_version: 1, targets: ['/srv/cache'], preserved: ['/srv/keep'] });
  const opted = manifestFile({
    schema_version: 1,
    targets: ['/srv/cache'],
    preserved: ['/srv/keep'],
    allow_unenumerated_targets: true,
  });

  // 管道上游决定删什么，静态不可知。赋值写在管道之后才作用于 xargs，这是唯一正确的授权写法。
  assertBlocked(`fd -0 . | ${escape(enumerated)} xargs -0 rm -rf`);
  assertAllowed(`fd -0 . | ${escape(opted)} xargs -0 rm -rf`);
  // find 的路径操作数含通配，同样无法枚举。
  assertBlocked(`${escape(enumerated)} find /srv/*/cache -delete`);
  assertAllowed(`${escape(opted)} find /srv/*/cache -delete`);
});

test('D: reasons may be prose or non-ASCII, but must carry substance', () => {
  const manifest = manifestFile({ schema_version: 1, targets: [VICTIM], preserved: ['/srv/keep'] });
  const base = `rm -rf ${VICTIM}`;

  assertAllowed(`${escape(manifest, '"clean up stale build artifacts"')} ${base}`);
  assertAllowed(`${escape(manifest, '"清理已核验的构建残留"')} ${base}`);
  assertBlocked(`${escape(manifest, 'abcde')} ${base}`);
  assertBlocked(`${escape(manifest, '"     "')} ${base}`);
});

test('E: quoted assignment values are unquoted like a shell would', () => {
  const manifest = manifestFile({ schema_version: 1, targets: [VICTIM], preserved: ['/srv/keep'] });
  const base = `rm -rf ${VICTIM}`;

  assertAllowed(`DELETE_DISCIPLINE_OK="1" DELETE_DISCIPLINE_MANIFEST="${manifest}" DELETE_DISCIPLINE_REASON="${REASON}" ${base}`);
  assertAllowed(`DELETE_DISCIPLINE_OK='1' DELETE_DISCIPLINE_MANIFEST='${manifest}' DELETE_DISCIPLINE_REASON='${REASON}' ${base}`);
});

test('G: an empty preserved list must be an explicit claim, not an omission', () => {
  const silent = manifestFile({ schema_version: 1, targets: [VICTIM], preserved: [] });
  const claimed = manifestFile({
    schema_version: 1,
    targets: [VICTIM],
    preserved: [],
    nothing_to_preserve: true,
  });
  const filled = manifestFile({ schema_version: 1, targets: [VICTIM], preserved: ['/srv/keep'] });
  const base = `rm -rf ${VICTIM}`;

  assertBlocked(`${escape(silent)} ${base}`);
  assertAllowed(`${escape(claimed)} ${base}`);
  assertAllowed(`${escape(filled)} ${base}`);
});

test('F: the block message names which precondition failed', () => {
  const manifest = manifestFile({ schema_version: 1, targets: [VICTIM], preserved: ['/srv/keep'] });
  const wildcard = manifestFile({ schema_version: 1, targets: ['*'], preserved: ['/srv/keep'] });
  const base = `rm -rf ${VICTIM}`;

  assert.match(run(`export DELETE_DISCIPLINE_OK=1; ${base}`).stderr, /同一条简单命令/);
  assert.match(run(`${escape(manifest, 'abcde')} ${base}`).stderr, /DELETE_DISCIPLINE_REASON/);
  assert.match(run(`${escape(wildcard)} ${base}`).stderr, /绝对路径/);
  assert.match(run(`${escape('/tmp/definitely-absent-manifest.json')} ${base}`).stderr, /读不到|解析/);
  // 正控：新增诊断没有把基础指引挤掉
  assert.match(run(base).stderr, /保全清单/);
});

// ---------------------------------------------------------------------------
// H 组：临时目录直接放行。删除面本身就是易失的，纪律成本高于它保护的东西。
// ---------------------------------------------------------------------------

test('H: deletions strictly inside temp roots are allowed without the escape hatch', () => {
  assertAllowed('rm -rf /tmp/some-scratch-dir');
  assertAllowed('rm -rf /tmp/claude-1000/-home-xp--claude/b28b0f62-0188-43ed-a830-382d82d67810');
  assertAllowed(`rm -rf ${join(tmpdir(), 'scratch')}`);
  assertAllowed('rm -rf /var/tmp/scratch');
  assertAllowed('rm -rf /tmp/a /tmp/b /tmp/c');
  assertAllowed('find /tmp/cache -type f -delete');
});

test('H: the temp allowance stops exactly at the boundary', () => {
  assertBlocked('rm -rf /tmp');
  assertBlocked('rm -rf /tmp/');
  assertBlocked('rm -rf /var/tmp');
  assertBlocked('rm -rf /tmp/../etc');
  assertBlocked('rm -rf /tmpfoo/bar');
  assertBlocked(`rm -rf /tmp/ok ${VICTIM}`);
  assertBlocked('rm -rf /tmp/*');
  assertBlocked('rm -rf $TMPDIR/scratch');
  assertBlocked('find /srv/cache -type f -delete');
});

test('H: a symlink out of temp does not inherit the temp allowance', () => {
  const root = mkdtempSync(join(tmpdir(), 'delete-guard-symlink-'));
  const outside = mkdtempSync(join(tmpdir(), 'delete-guard-outside-'));
  // 用一个真实存在的仓外目录作为链接目标，模拟 /tmp/link -> ~/.claude 这种形态
  const link = join(root, 'escape');
  symlinkSync('/home', link);
  mkdirSync(join(outside, 'nested'), { recursive: true });

  assertAllowed(`rm -rf ${link}`); // 删链接本身仍在临时目录内
  assertBlocked(`rm -rf ${link}/xp`); // 穿过链接就落到临时目录之外
});

// ---------------------------------------------------------------------------
// I 组：heredoc 正文是数据不是命令。提交信息、文档、脚本内容里提到删除命令的字样曾被当成真的删除拦下——按文本形态而非语义判定。
// ---------------------------------------------------------------------------

test('I: a heredoc body fed to a non-shell command is data, not a command', () => {
  assertAllowed(`git commit -F - <<'MSG'\nfix: 说明里提到 rm -rf ${VICTIM} 只是引用\n\n正文第二段同样含 rm -rf /etc/whatever。\nMSG`);
  assertAllowed(`cat > /srv/note.md <<'EOF'\n危险写法示例：rm -rf ${VICTIM}\nEOF`);
  assertAllowed(`python3 - <<'PY'\nprint("rm -rf ${VICTIM}")\nPY`);
});

test('I: a heredoc body fed to a shell is still code', () => {
  assertBlocked(`bash <<'EOF'\nrm -rf ${VICTIM}\nEOF`);
  assertBlocked(`sh <<'EOF'\nrm -rf ${VICTIM}\nEOF`);
  // 正控：解释型删除仍然被原始命令扫描抓到，heredoc 剥离没有把它一起放掉
  assertBlocked("python3 - <<'PY'\nimport shutil\nshutil.rmtree('/srv/cache')\nPY");
});

test('I: the command line itself is still scanned around a heredoc', () => {
  assertBlocked(`rm -rf ${VICTIM} <<'EOF'\nirrelevant\nEOF`);
  assertBlocked(`cat <<'EOF' > /srv/note.md\nirrelevant\nEOF\nrm -rf ${VICTIM}`);
});

// ---------------------------------------------------------------------------
// J 组：放行根由环境变量决定，不是常量。Claude Code 注入 CLAUDE_CODE_TMPDIR 决定子进程 stdout/stderr 的落点；os.tmpdir() 读 TMPDIR。两者都可能被指到值钱的地方——`~/.claude/jobs/<id>/tmp` 就是一个「名字叫 tmp、内容是快照与备份」的真实目录。
// ---------------------------------------------------------------------------

const HERMETIC_HOME = '/home/guard-test-user';

test('J: CLAUDE_CODE_TMPDIR extends the allowance when it sits outside home', () => {
  const env = { HOME: HERMETIC_HOME, CLAUDE_CODE_TMPDIR: '/srv/claude-spool' };

  // 正控：不设该变量时，同一路径不在放行面内
  assertBlocked('rm -rf /srv/claude-spool/session-1', { env: { HOME: HERMETIC_HOME } });
  assertAllowed('rm -rf /srv/claude-spool/session-1', { env });
  // 边界与 /tmp 一致：根目录自身仍拦
  assertBlocked('rm -rf /srv/claude-spool', { env });
});

test('J: a temp root inside the home directory is not honoured', () => {
  const jobTmp = `${HERMETIC_HOME}/.claude/jobs/abc123/tmp`;

  // CLAUDE_CODE_TMPDIR 指进家目录
  assertBlocked(`rm -rf ${jobTmp}/scratch`, { env: { HOME: HERMETIC_HOME, CLAUDE_CODE_TMPDIR: jobTmp } });
  // TMPDIR 指进家目录（os.tmpdir() 的来源）
  assertBlocked(`rm -rf ${jobTmp}/scratch`, { env: { HOME: HERMETIC_HOME, TMPDIR: jobTmp } });
  // 家目录自身
  assertBlocked(`rm -rf ${HERMETIC_HOME}/anything`, { env: { HOME: HERMETIC_HOME, CLAUDE_CODE_TMPDIR: HERMETIC_HOME } });
  // 正控：同一组环境下，/tmp 仍然放行——被拒的是「落在家目录内」这一条，不是环境变量整体失效
  assertAllowed('rm -rf /tmp/scratch', { env: { HOME: HERMETIC_HOME, CLAUDE_CODE_TMPDIR: jobTmp } });
});

test('J: junk values in the env do not disturb the built-in roots', () => {
  for (const value of ['', 'relative/path', '$UNEXPANDED/x']) {
    assertAllowed('rm -rf /tmp/scratch', { env: { HOME: HERMETIC_HOME, CLAUDE_CODE_TMPDIR: value } });
    assertBlocked(`rm -rf ${VICTIM}`, { env: { HOME: HERMETIC_HOME, CLAUDE_CODE_TMPDIR: value } });
  }
});

// ---------------------------------------------------------------------------
// K–S 组（2026-08-31）与 T–AB 组（同日第二轮，来自两份独立评审的实测发现）：解析分辨率与反馈可判定性。
//
// 这一组每条都是**成对**的：一个放行样例，加一个与它只差一个字的拦截样例。放行样例单独存在时查不出「放宽过头」——只有当它旁边那条几乎一样的命令仍然被拦，才说明放行是精确的。
// 语料背景：4412 个转录里 98 次真实拦截，其中多数目标写的是临时面上的路径。
//
// **成对还不够。** 评审用受控变异证明：`K: 变量必须位于路径开头` 这条用例，把它标题所指的那段保护整个删掉，全套仍然全绿——因为它喂的是 literal 种变量，而那段保护只在 temp 种变量上执行。所以新增用例要问的是「把这段代码弄坏，它会不会红」，不只是「这条命令判得对不对」。
// ---------------------------------------------------------------------------

const SESSION_CWD = '/home/xp';

test('K: 同一条命令里用字面量赋的变量参与解析', () => {
  // 值是字面临时路径 → 与直接写路径同判
  assertAllowed('W=/tmp/scratch-k; rm -rf "$W"', { cwd: SESSION_CWD });
  assertAllowed('export W=/tmp/scratch-k\nrm -rf "$W"', { cwd: SESSION_CWD });
  // 只差一个字：值指向仓外真实路径 → 仍然拦
  assertBlocked(`W=${VICTIM}; rm -rf "$W"`, { cwd: SESSION_CWD });
  // 值来自命令外部，解析不出 → 仍然拦（K 的安全前提：只认本命令内的字面量赋值）
  assertBlocked('rm -rf "$W"', { cwd: SESSION_CWD });
  // 重新赋值按顺序生效，旧值不会盖住新值
  assertBlocked(`W=/tmp/ok; W=${VICTIM}; rm -rf "$W"`, { cwd: SESSION_CWD });
});

test('V: 前缀赋值不参与它自己那条命令的参数展开', () => {
  // bash 的求值顺序：`W=/decoy rm -rf "$W"` 里的 `$W` 用的是**赋值前**的值，前缀只进入 rm 的环境。
  // 实测：`W=/real; f(){ printf '<%s>' "$@"; }; W=/decoy f "$W"` 打印 `</real>`。
  // 所以前缀形式解析不出目标，必须拦——此前它被当成「值已生效」而放行。
  assertBlocked('W=/tmp/scratch-k rm -rf $W', { cwd: SESSION_CWD });
  // 只差一个分号：分号之后前缀赋值才真正生效，这时才可解析
  assertAllowed('W=/tmp/scratch-k; rm -rf $W', { cwd: SESSION_CWD });
});

test('K/Y: temp 种变量必须位于路径开头，且其后不得带 `..`', () => {
  // 这条用例针对的是 expandToken 里的 tempAtStart 与 escaping-suffix 两段保护。
  // 必须用 `$(mktemp -d)`（temp 种）才能执行到它们——喂字面量变量会走另一条分支，把保护删掉也不会红。
  assertBlocked('W=$(mktemp -d); rm -rf "/srv/$W"', { cwd: SESSION_CWD });
  assertBlocked(`W=$(mktemp -d); rm -rf "$W/../..${VICTIM}"`, { cwd: SESSION_CWD });
  // 成对：变量在开头且后缀不含 `..` 时放行
  assertAllowed('W=$(mktemp -d); rm -rf "$W"', { cwd: SESSION_CWD });
  assertAllowed('W=$(mktemp -d); rm -rf "$W/sub/deeper"', { cwd: SESSION_CWD });
});

test('L: $(mktemp -d) 的结果按模板父目录判定', () => {
  assertAllowed('W=$(mktemp -d); rm -rf "$W"', { cwd: SESSION_CWD });
  assertAllowed('W=$(mktemp -d /tmp/probe-XXXXXX); rm -rf "$W"', { cwd: SESSION_CWD });
  assertAllowed('W=$(mktemp -d -p /tmp probe-XXXXXX); rm -rf "$W/sub"', { cwd: SESSION_CWD });
  // 只差模板所在目录：指向仓外 → 仍然拦，放行面判据一条未放宽
  assertBlocked(`W=$(mktemp -d ${VICTIM}/probe-XXXXXX); rm -rf "$W"`, { cwd: SESSION_CWD });
  // 别的命令替换不认
  assertBlocked('W=$(cat /tmp/where.txt); rm -rf "$W"', { cwd: SESSION_CWD });
});

test('X: mktemp 的落点按 GNU 的实际契约算，不是一律 TMPDIR', () => {
  // 模板不含 `/` 且没有 -t/--tmpdir 时，GNU mktemp 在**当前目录**创建。
  // 实测：`cd /home/xp/.claude && mktemp -u -d probe-XXXXXX` 输出 `probe-pkgPU6`，不是 /tmp/probe-…
  assertBlocked('W=$(mktemp -d probe-XXXXXX); rm -rf "$W"', { cwd: SESSION_CWD });
  // 只差一个 `-p /tmp`：这时才真的落在 /tmp
  assertAllowed('W=$(mktemp -d -p /tmp probe-XXXXXX); rm -rf "$W"', { cwd: SESSION_CWD });
  // `-pDIR` 紧邻写法要认（实测 `mktemp -u -d -p/srv x-XXXX` → `/srv/x-…`）
  assertBlocked('W=$(mktemp -d -p/srv probe-XXXXXX); rm -rf "$W"', { cwd: SESSION_CWD });
  assertAllowed('W=$(mktemp -d -p/tmp probe-XXXXXX); rm -rf "$W"', { cwd: SESSION_CWD });
  // 替换体内的 TMPDIR= 前缀赋值要认
  assertBlocked('W=$(TMPDIR=/srv mktemp -d); rm -rf "$W"', { cwd: SESSION_CWD });
  // 多个模板：真实 mktemp 报错退出，推断不出目标，不做判断
  assertBlocked('W=$(mktemp -d /tmp/a-XXXX /srv/b-XXXX); rm -rf "$W"', { cwd: SESSION_CWD });
});

test('M/W: cd 只在能证明它会成功时才采纳', () => {
  assertAllowed('cd /tmp && rm -rf scratch-m', { cwd: SESSION_CWD });
  // 只差 cd 的目标：不存在的目录不被采纳，退回会话 cwd 后按原判拦下（fail-closed）
  assertBlocked('cd /tmp/definitely-absent-dir-xyz && rm -rf scratch-m', { cwd: SESSION_CWD });
  // cd 到仓内目录不会把删除带进放行面
  assertBlocked('cd /home && rm -rf xp', { cwd: SESSION_CWD });
  // 「目录存在」只是必要条件：参数过多时 bash 报 `cd: too many arguments` 并留在原地
  assertBlocked('cd /tmp /var/tmp; rm -rf scratch-m', { cwd: SESSION_CWD });
  // 只差一个操作数：单个操作数时才采纳
  assertAllowed('cd /tmp; rm -rf scratch-m', { cwd: SESSION_CWD });
  // 目标是变量时解析不出，不采纳
  assertBlocked('cd "$SOMEWHERE" && rm -rf scratch-m', { cwd: SESSION_CWD });
});

test('U: 副作用只沿 shell 语义允许的边界传播', () => {
  // `&` 与 `|` 右侧是子进程，父 shell 的 cwd 与变量都不受影响。实测：`cd /home/xp; cd /tmp & wait; pwd` 仍输出 /home/xp。
  assertBlocked('cd /tmp & rm -rf scratch-u', { cwd: SESSION_CWD });
  assertBlocked('W=/tmp/ok | rm -rf "$W"', { cwd: SESSION_CWD });
  // `&&` 右侧未必执行：`false && W=…` 之后的赋值从未生效
  assertBlocked(`W=${VICTIM}; false && W=/tmp/ok; rm -rf "$W"`, { cwd: SESSION_CWD });
  // 但 `&&` 链本身是可证的：能走到 rm，就说明前面的 cd 跑过了
  assertAllowed('echo ready && cd /tmp && rm -rf scratch-u', { cwd: SESSION_CWD });
  // 换行与分号是无条件顺序执行，照常传播
  assertAllowed('cd /tmp\nMARK=1\nrm -rf scratch-u', { cwd: SESSION_CWD });
});

test('U: 会改写变量的 builtin 让模型里的旧值作废', () => {
  assertBlocked('W=/tmp/ok; read -r W < /etc/hostname; rm -rf "$W"', { cwd: SESSION_CWD });
  assertBlocked('W=/tmp/ok; eval "W=/srv/x"; rm -rf "$W"', { cwd: SESSION_CWD });
  assertBlocked('W=/tmp/ok; unset W; rm -rf "$W"', { cwd: SESSION_CWD });
  // 只差一条无关命令：不改写变量的命令不影响
  assertAllowed('W=/tmp/ok; echo hello; rm -rf "$W"', { cwd: SESSION_CWD });
});

test('N/Z: git rm --cached 只动索引；但 `git` 要在可执行位，`--cached` 要在终止符之前', () => {
  assertAllowed('git rm -r --cached docs/tmp', { cwd: SESSION_CWD });
  assertAllowed('git -C /home/xp rm -r --cached -- docs/tmp', { cwd: SESSION_CWD });
  assertAllowed('git ls-files -z docs/tmp | xargs -0 git rm --cached --quiet --', { cwd: SESSION_CWD });
  // 只差 --cached：不带它的 git rm 确实删磁盘
  assertBlocked('git rm -r docs/tmp', { cwd: SESSION_CWD });
  assertBlocked('git ls-files -z docs/tmp | xargs -0 git rm --quiet --', { cwd: SESSION_CWD });
  // 普通 rm 不因为命令里出现 --cached 字样就放行
  assertBlocked(`rm -rf ${VICTIM} --cached`, { cwd: SESSION_CWD });
  // Z：`--` 之后的 `--cached` 是路径名，不是选项
  assertBlocked('git rm -rf -- --cached', { cwd: SESSION_CWD });
  // Z：`git` 必须是命令，不能只是「rm 前面出现过这个词」。
  // 下面这条要能分辨：`--cached` 出现在终止符之前，一旦把 `git` 判据放宽成「前面出现过」，整条命令就会被当成纯索引操作而放行——而真正执行的是普通 rm。
  assertBlocked('find git -maxdepth 0 -exec rm -rf --cached /srv/victim {} +', { cwd: SESSION_CWD });
  assertBlocked(`find git -maxdepth 0 -exec rm -rf -- ${VICTIM} --cached {} +`, { cwd: SESSION_CWD });
  // 判据是 token 而非子串——这两条正是「改成字符串包含」后会漏放的形态
  assertBlocked('git rm -r /srv/cached-artifacts', { cwd: SESSION_CWD });
  assertBlocked(`git rm -r --cached=no ${VICTIM}`, { cwd: SESSION_CWD });
});

test('Z: 选项终止符之后的 token 一律是删除目标', () => {
  // 此前 `--peer-work` 被当成长选项跳过，targets 只剩临时路径，整条命令被放行
  assertBlocked('rm -rf /tmp/scratch-z -- --peer-work', { cwd: SESSION_CWD });
  // 只差一个 `./`：同一个目标写成显然的路径形态，两版都拦
  assertBlocked('rm -rf /tmp/scratch-z -- ./--peer-work', { cwd: SESSION_CWD });
  // 成对：终止符之后只有临时面目标时仍然放行
  assertAllowed('rm -rf -- /tmp/scratch-z /tmp/scratch-z2', { cwd: SESSION_CWD });
});

test('O/Y: glob 按父目录判定，父目录不得是放行根本身，通配之后不得再穿路径', () => {
  assertAllowed('rm -rf /tmp/scratch-o/*', { cwd: SESSION_CWD });
  assertAllowed('rm -f /tmp/scratch-o/*.jsonl', { cwd: SESSION_CWD });
  // 只差一层：父目录正是放行根，等价于清空整个临时根，会扫掉别的会话的暂存
  assertBlocked('rm -rf /tmp/*', { cwd: SESSION_CWD });
  // 父目录在仓内
  assertBlocked(`rm -rf ${VICTIM}/*`, { cwd: SESSION_CWD });
  // 父目录本身也含通配，解析不出
  assertBlocked('rm -rf /srv/*/build/*', { cwd: SESSION_CWD });
  // Y：通配之后还有路径分量——匹配到的可能是指向别处的符号链接
  assertBlocked('rm -rf /tmp/scratch-o/*/victim', { cwd: SESSION_CWD });
  assertBlocked('rm -rf /tmp/scratch-o/*/../../srv/victim', { cwd: SESSION_CWD });
});

test('AA: 引号内提到删除命令不是执行删除', () => {
  // 这条是评审者自己被拦住才发现的：命令里没有任何删除，却被当成 find -delete / xargs rm
  assertAllowed("echo 'ls | xargs rm -rf'", { cwd: SESSION_CWD });
  assertAllowed('echo "find /srv/x -delete "', { cwd: SESSION_CWD });
  assertAllowed(`printf '%s' 'find ${VICTIM} -name "*.log" -delete'`, { cwd: SESSION_CWD });
  // 只差引号：真的执行时照常拦
  assertBlocked('ls | xargs rm -rf', { cwd: SESSION_CWD });
  assertBlocked('find /srv/x -delete', { cwd: SESSION_CWD });
});

test('T: 反斜杠续行是「删掉这两个字符」，不是断词', () => {
  // 断词会把 `-rf` 切成 `-` 与 `rf`，护栏就看不到递归标志了。实测：`f(){ printf '<%s>' "$@"; }; f -\<换行>rf /x` 收到的第一个参数是 `-rf`。
  assertBlocked(`rm -\\\nrf ${VICTIM}`, { cwd: SESSION_CWD });
  assertBlocked(`rm -r\\\nf ${VICTIM}`, { cwd: SESSION_CWD });
  // R 原本要修的形态仍然修好：`&&` 已经断段，续行删掉后该段第一个 token 就是 rm
  assertBlocked(`echo start && \\\nrm -rf ${VICTIM}`, { cwd: SESSION_CWD });
  // README 文档化的多行三件套写法，因为逃生门真的生效而通过
  const manifest = manifestFile({ schema_version: 1, targets: [VICTIM], preserved: ['/srv/report.json'] });
  assertAllowed(
    `DELETE_DISCIPLINE_OK=1 \\\nDELETE_DISCIPLINE_MANIFEST=${manifest} \\\nDELETE_DISCIPLINE_REASON=${REASON} \\\nrm -rf ${VICTIM}`,
    { cwd: SESSION_CWD },
  );
  // 正控：清单换成覆盖不到目标的 → 必须拦，证明上面那条不是靠隐形通过的
  const wrong = manifestFile({ schema_version: 1, targets: ['/srv/other'], preserved: [], nothing_to_preserve: true });
  assertBlocked(
    `DELETE_DISCIPLINE_OK=1 \\\nDELETE_DISCIPLINE_MANIFEST=${wrong} \\\nDELETE_DISCIPLINE_REASON=${REASON} \\\nrm -rf ${VICTIM}`,
    { cwd: SESSION_CWD },
  );
  // 单引号内的续行是字面数据，不是命令
  assertAllowed(`echo 'a \\\nrm -rf ${VICTIM}'`, { cwd: SESSION_CWD });
});

test('Q: 长选项不再被当成删除目标', () => {
  // 幽灵目标 `<cwd>/--quiet` 曾让保全清单永远覆盖不到，纪律走全套仍被拦
  const manifest = manifestFile({ schema_version: 1, targets: [VICTIM], preserved: [], nothing_to_preserve: true });
  assertAllowed(`${escape(manifest)} git rm -r --quiet -- ${VICTIM}`, { cwd: SESSION_CWD });
  // 正控：清单不覆盖真实目标时照样拦，说明放行不是因为检查被跳过
  const wrong = manifestFile({ schema_version: 1, targets: ['/srv/other'], preserved: [], nothing_to_preserve: true });
  assertBlocked(`${escape(wrong)} git rm -r --quiet -- ${VICTIM}`, { cwd: SESSION_CWD });
});

test('S: 命令替换整体成词，替换体另行递归扫描', () => {
  // 替换体里的删除会真的执行，此前从未被扫描过
  assertBlocked(`echo $(rm -rf ${VICTIM})`, { cwd: SESSION_CWD });
  assertBlocked(`echo "$(rm -rf ${VICTIM})"`, { cwd: SESSION_CWD });
  assertBlocked(`x=$(echo $(rm -rf ${VICTIM}))`, { cwd: SESSION_CWD });
  // 只差引号：单引号里的 `$(…)` 是字面量，不会执行——把「提到」当「执行」正是 I 组那类缺陷
  assertAllowed(`echo 'run $(rm -rf ${VICTIM}) later'`, { cwd: SESSION_CWD });
  // 替换体落在临时面内时，与直接写路径同判
  assertAllowed('echo $(rm -rf /tmp/scratch-s)', { cwd: SESSION_CWD });
});

test('AC: 子 shell 分组不让删除对护栏隐形，其作用域也不外泄', () => {
  // 此前 `(rm -rf X)` 的第一个 token 是 `(rm`，commandName 认不出来——与 R（续行）、S（命令替换）同一类：
  // shell 结构让命令名不再是独立的词。这一条是在真实链路上撞出来的：护栏没拦住一条带括号的删除。
  assertBlocked(`(rm -rf ${VICTIM})`, { cwd: SESSION_CWD });
  assertBlocked(`(rm -rf ${VICTIM}) | head -3`, { cwd: SESSION_CWD });
  assertBlocked(`echo a; (rm -rf ${VICTIM})`, { cwd: SESSION_CWD });
  assertBlocked(`( ( rm -rf ${VICTIM} ) )`, { cwd: SESSION_CWD });
  // 成对：括号内的临时面删除照常放行，括号内的 cd 也照常可用
  assertAllowed('(rm -rf /tmp/scratch-ac)', { cwd: SESSION_CWD });
  assertAllowed('(cd /tmp && rm -rf scratch-ac)', { cwd: SESSION_CWD });
  // 但子 shell 改的是子进程：cd 与赋值都不能泄漏到括号外面
  assertBlocked('(cd /tmp); rm -rf scratch-ac', { cwd: SESSION_CWD });
  assertBlocked('(W=/tmp/ok); rm -rf "$W"', { cwd: SESSION_CWD });
});

test('P: 反馈按形态分诊，不同原因给出不同信息', () => {
  const variable = run('rm -rf "$W"', { cwd: SESSION_CWD }).stderr;
  const outside = run(`rm -rf ${VICTIM}`, { cwd: SESSION_CWD }).stderr;
  const root = run('rm -rf /tmp', { cwd: SESSION_CWD }).stderr;

  // 三种原因的信息必须互不相同——此前它们一字不差，模型据此判定护栏不可预测
  assert.notEqual(variable, outside);
  assert.notEqual(outside, root);

  // 变量形态要点名变量、并把「写成字面路径」这条便宜出路排在清单流程之前
  assert.match(variable, /是变量/);
  assert.match(variable, /字面绝对路径/);
  assert.ok(
    variable.indexOf('字面绝对路径') < variable.indexOf('保全清单'),
    '便宜的出路必须排在保全清单流程之前',
  );

  // 仓外目标要点名具体是哪个路径
  assert.match(outside, new RegExp(VICTIM));
  // 放行根自身要说清它是根、不是根的真子路径
  assert.match(root, /放行根本身/);
});

test('P: 源码内的递归删除要点名触发点', () => {
  const root = mkdtempSync(join(tmpdir(), 'delete-guard-src-'));
  const script = join(root, 'cleanup.py');
  writeFileSync(script, 'import shutil\nshutil.rmtree(target)\n');
  const stderr = run(`python3 ${script}`, { cwd: SESSION_CWD }).stderr;
  assert.match(stderr, new RegExp(script));
  assert.match(stderr, /第 2 行/);
  assert.match(stderr, /rmtree/);
});
