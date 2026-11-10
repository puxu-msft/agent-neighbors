#!/usr/bin/env node

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const testDirectory = dirname(fileURLToPath(import.meta.url));
const script = join(testDirectory, '..', 'scripts', 'find-root-guard.mjs');

function run(command, raw) {
  const input = raw ?? JSON.stringify({ tool_input: { command } });
  const result = spawnSync('node', [script], {
    input,
    encoding: 'utf8',
    timeout: 10000,
  });
  if (result.error) throw result.error;
  return { code: result.status, stderr: result.stderr || '' };
}

function assertBlocked(command) {
  const result = run(command);
  assert.equal(result.code, 2, `expected BLOCK for: ${command}`);
  assert.match(result.stderr, /缩小搜索范围/);
  assert.match(result.stderr, /Rust.*`fd`.*`rg`/);
}

function assertAllowed(command) {
  const result = run(command);
  assert.equal(result.code, 0, `expected ALLOW for: ${command}`);
  assert.equal(result.stderr, '');
}

test('blocks find with the filesystem root as a search path', () => {
  assertBlocked('find /');
  assertBlocked('find // -name "*.log"');
  assertBlocked('find / -name "*.log"');
  assertBlocked('find -L / -type f');
  assertBlocked('printf ready && find / -maxdepth 2');
  assertBlocked('echo ready; find / -maxdepth 2');
  assertBlocked('(find / -type f)');
  assertBlocked('find / -type f 2>/dev/null | head');
  assertBlocked('find /tmp / -type f');
  assertBlocked('LANG=C find / -type f');
  assertBlocked('command find / -type f');
  assertBlocked('time find / -type f');
  assertBlocked('sudo find / -type f');
  assertBlocked('sudo -u root find / -type f');
  assertBlocked('nice -n 10 find / -type f');
  assertBlocked('env LANG=C find / -type f');
  assertBlocked('/usr/bin/find / -type f');
});

test('allows find scoped below the filesystem root', () => {
  assertAllowed('find /tmp -name "*.log"');
  assertAllowed('find /home /var -type f');
  assertAllowed('find . -type f');
  assertAllowed('find "$PWD" -type f');
  assertAllowed('fd --hidden pattern /home/xp');
});

test('does not match quoted prose or unrelated executable names', () => {
  assertAllowed('printf "%s\\n" "find / -type f"');
  assertAllowed('echo "avoid find /" && fd pattern .');
  assertAllowed('# find / -type f');
  assertAllowed('notfind / -type f');
});

test('allows missing, malformed, and non-string hook input', () => {
  assert.equal(run('', '{').code, 0);
  assert.equal(run('', '{}').code, 0);
  assert.equal(run('', JSON.stringify({ tool_input: { command: 7 } })).code, 0);
});

// shell-quote 的 parse 会把反斜杠续行留成两个词，于是 `fi\<换行>nd / -name x` 的命令名认不出来，整条命令隐形——而 bash 执行的就是被拦的 `find / -name x`（实测：连命令名自身被切开都照样解析执行）。（2026-08-31，同源缺陷见 git-argv.mjs 的 segments 与 delete-discipline-guard.mjs 头注释 T 条。）
test('backslash continuation cannot hide a filesystem-root search', () => {
  assertBlocked('fi\\\nnd / -name x');
  assertBlocked('find \\\n/ -name x');
  assertBlocked('find / -na\\\nme x');

  // 成对正控：有范围的根照常放行，续行不该把它们变成误拦
  assertAllowed('find /tmp -name x');
  assertAllowed('find /tm\\\np -name x');
  assertAllowed('find . -name x');
});