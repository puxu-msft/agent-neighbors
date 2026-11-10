#!/usr/bin/env node
// Tests for ../scripts/git-argv.mjs — the structured git-invocation parser.
// These assert the MODEL directly (not exit codes), so a parsing regression is
// pinpointed here rather than surfacing as a downstream rule misfire.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseGitInvocation, segments, hasLeadingAssignment } from '../scripts/git-argv.mjs';

// Helper: parse a one-segment command, return the model (or null).
const P = (cmd) => parseGitInvocation(cmd);
// Convenience accessors turning the model into comparable plain data.
const shorts = (m) => [...m.shorts].sort().join('');
const positionals = (m) => m.positionals;
const longs = (m) => Object.fromEntries(m.longs);

// ── segment splitting ────────────────────────────────────────────────────────

test('segments: splits on && || | & ; and newline', () => {
  assert.deepEqual(segments('a && b'), ['a ', ' b']);
  assert.deepEqual(segments('a; b'), ['a', ' b']);
  assert.deepEqual(segments('a | b'), ['a ', ' b']);
  assert.deepEqual(segments('a\nb'), ['a', 'b']);
  assert.deepEqual(segments('a && b || c'), ['a ', ' b ', ' c']);
});

test('segments: non-string → empty array', () => {
  assert.deepEqual(segments(undefined), []);
  assert.deepEqual(segments(42), []);
});

// 反斜杠续行是「删掉这两个字符」，不是「替换成一个空格」。两者只在 token 内部分岔，而分岔的方向是漏放：实测 `probecmd re\<换行>set --hard` 在 bash 里的 argv 就是 <reset> <--hard>，替换成空格则得到 `re set`，命令名变成 `re`，git 规则完全不触发。（2026-08-31 修正，同源缺陷见 delete-discipline-guard.mjs 头注释 T 条。）
test('segments: backslash continuation joins without inserting a separator', () => {
  // token 内部：必须接成一个词
  assert.deepEqual(segments('git re\\\nset --hard'), ['git reset --hard']);
  // 选项内部
  assert.deepEqual(segments('git reset --ha\\\nrd'), ['git reset --hard']);
  // 命令名自身被切开
  assert.deepEqual(segments('gi\\\nt reset --hard'), ['git reset --hard']);
  // 词间续行：原有行为不变，空格本就在反斜杠之前
  assert.deepEqual(segments('git \\\nreset --hard'), ['git reset --hard']);
  // 续行不得吃掉真正的命令分隔符
  assert.deepEqual(segments('a \\\n&& b'), ['a ', ' b']);
  // CRLF 同样处理
  assert.deepEqual(segments('git re\\\r\nset'), ['git reset']);
});

// ── basic parsing ────────────────────────────────────────────────────────────

test('parse: non-git segment → null', () => {
  assert.equal(P('echo hello'), null);
  assert.equal(P('npm test'), null);
  assert.equal(P(''), null);
  assert.equal(P('git'), null);            // no subcommand
  assert.equal(P('git -v'), null);         // first token after git is a flag, not a sub
});

test('parse: subcommand + simple positional', () => {
  const m = P('git checkout main');
  assert.equal(m.sub, 'checkout');
  assert.deepEqual(positionals(m), ['main']);
  assert.equal(m.dashDash, false);
});

// ── short-flag cluster expansion ─────────────────────────────────────────────

test('parse: commit -am expands to shorts {a,m}, value swallowed', () => {
  const m = P('git commit -am x');
  assert.equal(shorts(m), 'am');
  // -m is a required-value short at cluster end → eats next token "x" as value (dropped)
  assert.deepEqual(positionals(m), []);
});

test('parse: commit -mfast — glued value, `a` must NOT appear', () => {
  const m = P('git commit -mfast');
  assert.equal(shorts(m), 'm');            // only m; "fast" is its glued value
  assert.deepEqual(positionals(m), []);
});

test('parse: commit -va → {a,v}', () => {
  assert.equal(shorts(P('git commit -va')), 'av');
});

test('parse: commit -aS keyid — S is OPTIONAL-value (glue only), keyid is a positional', () => {
  const m = P('git commit -aS keyid');
  assert.equal(shorts(m), 'Sa');           // a AND S present
  assert.deepEqual(positionals(m), ['keyid']); // keyid is NOT S's value → positional (proven empirically)
});

test('parse: commit -Sn / -Cn / -Fn — value-short eats glued value, no real flag leaks', () => {
  assert.equal(shorts(P('git commit -Sn')), 'S'); // -S with glued "n"
  assert.equal(shorts(P('git commit -Cn')), 'C'); // -C required-value, glued "n"
  assert.equal(shorts(P('git commit -Fn')), 'F');
});

test('parse: commit -uall / -unormal / -tanew — optional/required value glued', () => {
  assert.equal(shorts(P('git commit -uall')), 'u');    // -u optional, "all" glued
  assert.equal(shorts(P('git commit -unormal')), 'u');
  assert.equal(shorts(P('git commit -tanew')), 't');   // -t required, "anew" glued
});

test('parse: commit -nF msg.txt — n boolean, F eats msg.txt', () => {
  const m = P('git commit -nF msg.txt');
  assert.equal(shorts(m), 'Fn');
  assert.deepEqual(positionals(m), []);    // msg.txt is F's value
});

test('parse: add -Av / -vA — the bypass being closed, both letters present', () => {
  assert.equal(shorts(P('git add -Av')), 'Av');
  assert.equal(shorts(P('git add -vA')), 'Av');
});

test('parse: clean -fdx → {f,d,x}; -nd → {n,d}', () => {
  assert.equal(shorts(P('git clean -fdx')), 'dfx');
  assert.equal(shorts(P('git clean -nd')), 'dn');
});

// ── value-short does NOT leak value into positionals (checkout -b) ────────────

test('parse: checkout -b feat — b required-value eats "feat", NO positional', () => {
  const m = P('git checkout -b feat');
  assert.equal(shorts(m), 'b');
  assert.deepEqual(positionals(m), []);    // feat is the branch NAME (b's value), not a start-point
});

test('parse: checkout -b feat origin/main — start-point survives as the positional', () => {
  const m = P('git checkout -b feat origin/main');
  assert.equal(shorts(m), 'b');
  assert.deepEqual(positionals(m), ['origin/main']); // exactly one → start-point present
});

test('parse: switch -c feat → no positional; -c feat main → one positional', () => {
  assert.deepEqual(positionals(P('git switch -c feat')), []);
  assert.deepEqual(positionals(P('git switch -c feat main')), ['main']);
});

test('parse: checkout -t is OPTIONAL-value — does not eat the next token', () => {
  // -t (track) is optional-value, so in `checkout -b feat -t origin/main`, origin/main
  // is a positional (start-point), NOT -t's value.
  const m = P('git checkout -b feat -t origin/main');
  assert.equal(m.shorts.has('t'), true);
  assert.deepEqual(positionals(m), ['origin/main']);
});

// ── -- (dashDash) handling ───────────────────────────────────────────────────

test('parse: stash push -- foo.txt — dashDash set, foo.txt in afterDashDash', () => {
  const m = P('git stash push -- foo.txt');
  assert.equal(m.dashDash, true);
  assert.deepEqual(m.afterDashDash, ['foo.txt']);
  assert.deepEqual(positionals(m), ['push']); // push is a positional before --
});

test('parse: add -- -A — the "-A" is a pathspec after --, in afterDashDash not shorts', () => {
  const m = P('git add -- -A');
  assert.equal(m.shorts.has('A'), false);  // NOT a flag — it's after --
  assert.deepEqual(m.afterDashDash, ['-A']);
});

test('parse: add . — "." is a positional (not a flag)', () => {
  const m = P('git add .');
  assert.deepEqual(positionals(m), ['.']);
  assert.equal(m.dashDash, false);
});

// ── long flags ───────────────────────────────────────────────────────────────

test('parse: long boolean vs long value (=form and separate-token form)', () => {
  assert.deepEqual(longs(P('git commit --no-verify')), { 'no-verify': true });
  assert.deepEqual(longs(P('git commit --message=hi')), { message: 'hi' });
  assert.deepEqual(longs(P('git commit --message hi')), { message: 'hi' }); // eats next token
  // A non-value long does NOT eat the next token.
  const m = P('git clean --force foo');
  assert.equal(m.longs.get('force'), true);
  assert.deepEqual(positionals(m), ['foo']);
});

test('parse: branch -u is REQUIRED-value (set-upstream-to), eats next token', () => {
  const m = P('git branch -u origin/main feat');
  assert.equal(m.shorts.has('u'), true);
  assert.deepEqual(positionals(m), ['feat']); // origin/main is -u's value, feat is the branch
});

// ── git found mid-segment (parity with existing regex behavior) ──────────────

test('parse: git located anywhere in the segment', () => {
  const m = P('  git   reset   --hard  ');
  assert.equal(m.sub, 'reset');
  assert.equal(m.longs.get('hard'), true);
});

test('parse: shell redirections are excluded from positionals', () => {
  // Segment splitting keeps > < in-segment, so redirection tokens reach the parser.
  // They must NOT inflate the positional count (branch force-move / start-point rules count them).
  assert.deepEqual(positionals(P('git branch -f feat 2>/dev/null')), ['feat']); // 2>/dev/null glued, dropped
  assert.deepEqual(positionals(P('git branch -f feat >out.log')), ['feat']);     // >out.log glued
  assert.deepEqual(positionals(P('git branch -f feat 2> err')), ['feat']);        // separate: 2> and err both dropped
  assert.deepEqual(positionals(P('git branch -f feat > out.log')), ['feat']);     // separate: > and out.log dropped
  assert.deepEqual(positionals(P('git checkout -b feat 2>/dev/null')), []);        // start-point count stays 0
});

// ── hasLeadingAssignment ─────────────────────────────────────────────────────
// Pins the scope semantics of the guards' escape hatch: an assignment only counts
// when it prefixes the segment's command, exactly like `VAR=1 cmd` in a shell.
// The previous whole-string match let a token grant a bypass to a different command.

test('hasLeadingAssignment: recognises a real env prefix', () => {
  assert.equal(hasLeadingAssignment('GIT_DISCIPLINE_OK=1 git add -A', 'GIT_DISCIPLINE_OK=1'), true);
  assert.equal(hasLeadingAssignment('  GIT_DISCIPLINE_OK=1   git add -A', 'GIT_DISCIPLINE_OK=1'), true);
  // Other leading assignments may precede it.
  assert.equal(hasLeadingAssignment('FOO=1 BAR=2 GIT_DISCIPLINE_OK=1 git add -A', 'GIT_DISCIPLINE_OK=1'), true);
});

test('hasLeadingAssignment: an argument is not an assignment', () => {
  assert.equal(hasLeadingAssignment('echo GIT_DISCIPLINE_OK=1', 'GIT_DISCIPLINE_OK=1'), false);
  assert.equal(hasLeadingAssignment('git commit -m GIT_DISCIPLINE_OK=1', 'GIT_DISCIPLINE_OK=1'), false);
  assert.equal(hasLeadingAssignment('', 'GIT_DISCIPLINE_OK=1'), false);
  assert.equal(hasLeadingAssignment(undefined, 'GIT_DISCIPLINE_OK=1'), false);
});

test('hasLeadingAssignment: deliberately strict about indirection', () => {
  // `env VAR=1 cmd` puts a command name first — not honoured, and documented as such.
  assert.equal(hasLeadingAssignment('env GIT_DISCIPLINE_OK=1 git add -A', 'GIT_DISCIPLINE_OK=1'), false);
});

test('segments: a backslash continuation stays one segment', () => {
  const segs = segments('GIT_DISCIPLINE_OK=1 \\\n  git add -A');
  assert.equal(segs.length, 1);
  // The point of joining it: the env prefix still covers the command it continues onto.
  assert.equal(hasLeadingAssignment(segs[0], 'GIT_DISCIPLINE_OK=1'), true);
  // A bare newline still separates commands.
  assert.equal(segments('git add -A\ngit reset --hard').length, 2);
});
