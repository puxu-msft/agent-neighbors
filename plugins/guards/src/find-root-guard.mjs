#!/usr/bin/env node

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'shell-quote';

const COMMAND_BOUNDARIES = new Set(['&&', '||', ';;', '|', '|&', '&', ';', '(', ')']);
const REDIRECTIONS = new Set(['<', '>', '>>', '<<<', '>&', '<&']);
const FIND_INITIAL_FLAGS = new Set(['-H', '-L', '-P']);
const WRAPPERS = new Set(['command', 'env', 'nice', 'nohup', 'sudo', 'time']);
const WRAPPER_VALUE_OPTIONS = {
  env: new Set(['-C', '--chdir', '-S', '--split-string', '-u', '--unset']),
  nice: new Set(['-n', '--adjustment']),
  sudo: new Set(['-C', '--close-from', '-D', '--chdir', '-g', '--group', '-h', '--host', '-p', '--prompt', '-R', '--chroot', '-r', '--role', '-t', '--type', '-u', '--user']),
  time: new Set(['-f', '--format', '-o', '--output']),
};

function shellSegments(command) {
  let tokens;
  try {
    // 反斜杠续行先消掉——「删掉这两个字符」，不是替换成空格。`fi\<换行>nd / -name x` 在 bash 里就是 `find / -name x`（实测：连命令名自身被切开都照样解析执行），而 shell-quote 的 parse 会把它留成两个词，命令名于是认不出来，整条命令隐形。同源缺陷见 git-argv.mjs 的 segments 与 delete-discipline-guard.mjs 头注释 T 条。
    tokens = parse(command.replace(/\\\r?\n/g, ''), (name) => ({ variable: name }));
  } catch {
    return [];
  }

  const segments = [];
  let words = [];
  let skipRedirectionTarget = false;

  const pushSegment = () => {
    if (words.length > 0) segments.push(words);
    words = [];
  };

  for (const token of tokens) {
    if (typeof token === 'string') {
      if (skipRedirectionTarget) {
        skipRedirectionTarget = false;
      } else {
        words.push(token);
      }
      continue;
    }

    if ('comment' in token) {
      pushSegment();
      break;
    }
    if ('variable' in token) {
      if (skipRedirectionTarget) {
        skipRedirectionTarget = false;
      } else {
        words.push(token);
      }
      continue;
    }
    if (token.op === 'glob') {
      words.push(token.pattern);
      continue;
    }
    if (COMMAND_BOUNDARIES.has(token.op)) {
      pushSegment();
      skipRedirectionTarget = false;
      continue;
    }
    if (REDIRECTIONS.has(token.op)) {
      if (typeof words.at(-1) === 'string' && /^\d+$/.test(words.at(-1))) words.pop();
      skipRedirectionTarget = true;
    }
  }

  pushSegment();
  return segments;
}

function findExecutableIndex(words) {
  let index = 0;
  while (index < words.length && typeof words[index] === 'string' && /^[A-Za-z_][A-Za-z0-9_]*=.*/.test(words[index])) index += 1;

  while (index < words.length) {
    if (typeof words[index] !== 'string') return -1;
    const executable = words[index].split('/').pop();
    if (executable === 'find') return index;
    if (!WRAPPERS.has(executable)) return -1;
    index += 1;

    while (index < words.length && typeof words[index] === 'string') {
      const argument = words[index];
      if (argument === '--') {
        index += 1;
        break;
      }
      if (executable === 'env' && /^[A-Za-z_][A-Za-z0-9_]*=.*/.test(argument)) {
        index += 1;
        continue;
      }
      if (!argument.startsWith('-')) break;

      const option = argument.split('=', 1)[0];
      const takesSeparateValue = WRAPPER_VALUE_OPTIONS[executable]?.has(option) && !argument.includes('=');
      index += takesSeparateValue ? 2 : 1;
    }
  }
  return -1;
}

function searchesFilesystemRoot(words, executableIndex) {
  let index = executableIndex + 1;
  while (index < words.length && typeof words[index] === 'string') {
    const argument = words[index];
    if (FIND_INITIAL_FLAGS.has(argument) || /^-O\d+$/.test(argument)) {
      index += 1;
      continue;
    }
    if (argument === '-D') {
      index += 2;
      continue;
    }
    break;
  }

  for (; index < words.length; index += 1) {
    const argument = words[index];
    if (typeof argument !== 'string') continue;
    if (/^\/+$/u.test(argument)) return true;
    if (argument === '!' || argument === '(' || argument === ')' || argument === ',' || argument.startsWith('-')) return false;
  }
  return false;
}

export function evaluateFindRoot(payload) {
  const command = payload?.tool_input?.command;
  if (typeof command !== 'string' || command === '') return null;

  const blocked = shellSegments(command).some((words) => {
    const executableIndex = findExecutableIndex(words);
    return executableIndex >= 0 && searchesFilesystemRoot(words, executableIndex);
  });
  return blocked
    ? '⛔ 已拦截 `find /`：从文件系统根目录遍历范围过大。请缩小搜索范围，优先使用 Rust 工具 `fd`（按文件名查找）或 `rg`（按内容查找）；确需使用 `find` 时请指定具体目录。'
    : null;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let payload;
  try {
    payload = JSON.parse(readFileSync(0, 'utf8') || '{}');
  } catch {
    process.exit(0);
  }
  const message = evaluateFindRoot(payload);
  if (message) {
    process.stderr.write(`${message}\n`);
    process.exit(2);
  }
  process.exit(0);
}