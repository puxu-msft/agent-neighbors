#!/usr/bin/env node

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { dispatchBashGuards } from '../scripts/bash-guard-dispatcher.mjs';

const testDirectory = dirname(fileURLToPath(import.meta.url));
const pluginRoot = join(testDirectory, '..');
const dispatcher = join(pluginRoot, 'scripts', 'bash-guard-dispatcher.mjs');

function run(command, extra = {}) {
  const payload = JSON.stringify({ ...extra, tool_input: { command } });
  const result = spawnSync('node', [dispatcher], {
    input: payload,
    encoding: 'utf8',
    timeout: 10000,
  });
  if (result.error) throw result.error;
  return { code: result.status, stdout: result.stdout || '', stderr: result.stderr || '' };
}

test('hook manifest has one Bash hook entry pointing to the dispatcher', () => {
  const manifest = JSON.parse(readFileSync(join(pluginRoot, 'hooks', 'hooks.json'), 'utf8'));
  const entries = manifest.hooks.PreToolUse;
  assert.equal(entries.length, 1);
  assert.equal(entries[0].matcher, 'Bash');
  assert.equal(entries[0].hooks.length, 1);
  assert.match(entries[0].hooks[0].command, /bash-guard-dispatcher\.mjs/);
});

test('dispatches the payload to the git guard', () => {
  const result = run('git reset --hard');
  assert.equal(result.code, 2);
  assert.match(result.stderr, /git reset --hard/);
});

test('dispatches the payload to the find-root guard', () => {
  const result = run('find / -type f');
  assert.equal(result.code, 2);
  assert.match(result.stderr, /缩小搜索范围/);
});

test('dispatches the payload to the delete guard', () => {
  // 用非临时路径：`/tmp` 及系统临时目录已是删除护栏的放行面，拿它当样本会让这条断言空跑。
  const result = run('rm -rf /srv/build-output');
  assert.equal(result.code, 2);
  assert.match(result.stderr, /删除操作护栏/);
  assert.match(result.stderr, /保全清单/);
});

test('aggregates diagnostics when multiple guards block the same command', () => {
  const result = run('git reset --hard && find / -type f');
  assert.equal(result.code, 2);
  assert.match(result.stderr, /git reset --hard/);
  assert.match(result.stderr, /缩小搜索范围/);
});

test('allows a command only when every guard allows it', () => {
  const result = run('find /tmp -type f && git status');
  assert.equal(result.code, 0);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
});

test('passes cwd through unchanged for git dry-run refinement', () => {
  const result = run('git add -A', { cwd: testDirectory });
  assert.equal(result.code, 2);
});

test('malformed payload does not block Bash', () => {
  const result = spawnSync('node', [dispatcher], {
    input: '{',
    encoding: 'utf8',
    timeout: 10000,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
});

test('fails open when every evaluator throws', () => {
  const throwing = () => { throw new Error('broken evaluator'); };
  const result = dispatchBashGuards({}, [throwing, throwing]);
  assert.deepEqual(result.messages, []);
  assert.deepEqual(result.errors, ['broken evaluator', 'broken evaluator']);
});

test('keeps a blocking verdict when a sibling evaluator throws', () => {
  const throwing = () => { throw new Error('broken evaluator'); };
  const blocking = () => 'blocked by healthy evaluator';
  const result = dispatchBashGuards({}, [throwing, blocking]);
  assert.deepEqual(result.messages, ['blocked by healthy evaluator']);
  assert.deepEqual(result.errors, ['broken evaluator']);
});