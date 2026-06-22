#!/usr/bin/env node
// git-discipline-guard.mjs — Claude Code PreToolUse(Bash) 守卫。
//
// 本仓库是「多会话共享同一 git 工作树」（见 ./CLAUDE.md「核心约束」、
// docs/memory/git-fine-grained-staging.md）。本守卫在命令执行前拦截一组
// 常见的、会危及同伴会话未提交工作的 git add/commit/破坏性命令。
//
// 机制：读 PreToolUse 的 JSON（stdin）→ 取 tool_input.command → 正则匹配 →
//   命中则 exit 2 + stderr（Claude Code 约定：PreToolUse exit 2 = 拦截并把
//   stderr 反馈给 Claude）；未命中 exit 0 放行。
// 逃生舱：命令前缀 GIT_DISCIPLINE_OK=1 即放行（用于自有 worktree 内的有意操作）。
// 守卫只约束 Claude 的 Bash 工具调用；用户在终端手敲 git 不受影响。
//
// 范围与局限（有意）：这是拦「常见不合规模式」的纪律护栏，不是安全边界。
// 它匹配字面 `git add/commit/...` 形式；shell 别名（`gaa`）、`git -C <dir> add -A`
// 这类选项注入、或把命令藏进变量等可绕过——这些非「常见」误用，不在拦截目标内。
// 设计取舍：宁可漏掉刁钻形式，也不误伤合法操作（误伤会侵蚀信任、逼人用逃生舱）。

import { readFileSync } from 'node:fs';

let raw = '';
try {
  raw = readFileSync(0, 'utf8'); // fd 0 = stdin
} catch {
  process.exit(0); // 无 stdin → 不拦
}

let cmd = '';
try {
  cmd = JSON.parse(raw || '{}')?.tool_input?.command ?? '';
} catch {
  process.exit(0); // 非 JSON → 不拦
}
if (!cmd || typeof cmd !== 'string') process.exit(0);

// 显式逃生舱
if (/\bGIT_DISCIPLINE_OK=1\b/.test(cmd)) process.exit(0);

// 剥离引号串，避免 commit message 等里的 "-a"/"." 等误触发旗标检测。
const scrubbed = cmd
  .replace(/"(?:[^"\\]|\\.)*"/g, '""')
  .replace(/'(?:[^'\\]|\\.)*'/g, "''");

// 每条规则在 scrubbed 上匹配；`[^&|;\n]*` 把判定限制在单个命令段内。
const RULES = [
  {
    name: 'git add -A / --all / .',
    re: /\bgit\s+add\b[^&|;\n]*\s(?:-A\b|--all\b|\.(?:\s|$))/,
    why: '`git add -A` / `git add .` / `git add --all` 会把别的会话未提交的改动一起暂存进你的提交。',
    safe: '改用精确 pathspec：`git add -- <你的文件>`。',
  },
  {
    name: 'git add -u（无 pathspec）',
    re: /\bgit\s+add\s+(?:-u|--update)(?![^&|;\n]*\s--\s)(?:\s|$)/,
    why: '`git add -u` 暂存所有已跟踪文件的改动，含别人的在途修改。',
    safe: '改用精确 pathspec：`git add -- <你的文件>`。',
  },
  {
    name: 'git commit -a / -am / --all',
    re: /\bgit\s+commit\b[^&|;\n]*\s(?:-[a-z]*a[a-z]*|--all)\b/,
    why: '`git commit -a` / `-am` 自动暂存所有已跟踪文件，会夹带别人的在途修改。',
    safe: '先 `git add -- <文件>` 再 `git commit -- <文件>`（`-m`/`-F` 放 `--` 之前）。',
  },
  {
    name: 'git reset --hard',
    re: /\bgit\s+reset\b[^&|;\n]*\s--hard\b/,
    why: '`git reset --hard` 摧毁共享工作树里所有未提交改动，含别的会话的 WIP（不可恢复）。',
    safe: '只回退自己的文件用 `git restore -- <文件>`；真要整树清理先 `git stash -u`。',
  },
  {
    name: 'git clean -f / -d / -x（非 dry-run）',
    // 负向先行：同段内出现 -n（含组合如 -nd/-dn）或 --dry-run 则放行（dry-run 不删东西）。
    re: /\bgit\s+clean\b(?![^&|;\n]*\s(?:-[a-z]*n[a-z]*|--dry-run)\b)[^&|;\n]*\s(?:-[a-z]*[fdx]|--force)/,
    why: '`git clean -f/-d/-x` 永久删除共享树里未跟踪文件，含别人未认领的 WIP。',
    safe: '先 `git clean -n`（可加 -d）预览；真要清理先 `git stash -u`，或只删自己的具体文件。',
  },
  {
    name: 'git checkout . / -- .',
    re: /\bgit\s+checkout\b[^&|;\n]*\s(?:--\s+)?(?:\.|:\/)(?:\s|$)/,
    why: '`git checkout .` 丢弃整棵工作树的未提交改动，含别人的 WIP。',
    safe: '只还原自己的文件：`git checkout -- <你的文件>`。',
  },
  {
    name: 'git restore . / :/',
    re: /\bgit\s+restore\b[^&|;\n]*\s(?:\.|:\/)(?:\s|$)/,
    why: '`git restore .` 丢弃整棵工作树的未提交改动，含别人的 WIP。',
    safe: '只还原自己的文件：`git restore -- <你的文件>`。',
  },
];

for (const r of RULES) {
  if (r.re.test(scrubbed)) {
    process.stderr.write(
      [
        `⛔ git 纪律护栏拦截：${r.name}`,
        ``,
        `本仓库多会话共享同一 git 工作树（见 ./CLAUDE.md「核心约束」）。${r.why}`,
        `✅ ${r.safe}`,
        ``,
        `确属自己 worktree 内的有意操作？前缀 GIT_DISCIPLINE_OK=1 重跑即绕过本护栏。`,
      ].join('\n') + '\n',
    );
    process.exit(2);
  }
}
process.exit(0);
