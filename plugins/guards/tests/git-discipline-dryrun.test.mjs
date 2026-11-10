#!/usr/bin/env node
// Dry-run refinement tests for ../scripts/git-discipline-guard.mjs
//
// Run:  node --test my/guards/tests/git-discipline-dryrun.test.mjs
//
// These exercise the verdict-refinement layer: a recognized, simple `git add`
// whose REAL effect (probed via `git add --dry-run`) would stage nothing is
// allowed; anything else stays blocked. The probe must never mutate the repo,
// and must never execute a chained/compound command.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'git-discipline-guard.mjs');

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
}

function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'gd-dryrun-'));
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 't@example.com');
  git(dir, 'config', 'user.name', 't');
  writeFileSync(join(dir, 'seed.txt'), 'seed\n');
  git(dir, 'add', 'seed.txt');
  git(dir, 'commit', '-qm', 'init');
  return dir;
}

// Run the guard with an optional cwd in the hook payload. Returns {code, stderr}.
function runGuard(command, cwd) {
  const payload = { tool_input: { command } };
  if (cwd !== undefined) payload.cwd = cwd;
  const r = spawnSync('node', [SCRIPT], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    timeout: 10000,
  });
  if (r.error) throw r.error;
  return { code: r.status, stderr: r.stderr || '' };
}

const stagedFiles = (cwd) => git(cwd, 'diff', '--cached', '--name-only').trim();

// ── Safety: the probe must never mutate, never execute chains ────────────────

test('probe never stages anything (dirty tree, git add -A stays blocked)', () => {
  const repo = makeRepo();
  try {
    writeFileSync(join(repo, 'other.txt'), 'wip from another session\n');
    assert.equal(stagedFiles(repo), '', 'precondition: nothing staged');

    const { code } = runGuard('git add -A', repo);
    assert.equal(stagedFiles(repo), '', 'probe must NOT have staged anything');
    assert.equal(code, 2, 'a non-empty affected set is still blocked');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('never executes a chained command (git add -A && touch pwned)', () => {
  const repo = makeRepo();
  try {
    const { code } = runGuard('git add -A && touch pwned', repo);
    assert.equal(code, 2, 'compound command is blocked');
    assert.ok(!existsSync(join(repo, 'pwned')), 'the chained `touch` must NOT run');
    assert.equal(stagedFiles(repo), '', 'nothing staged');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

// ── Refinement: allow over-broad add only when it would stage nothing ────────

test('allows git add -A on a clean tree (nothing would be staged)', () => {
  const repo = makeRepo();
  try {
    const { code } = runGuard('git add -A', repo);
    assert.equal(code, 0, 'harmless over-broad add is allowed');
    assert.equal(stagedFiles(repo), '', 'still nothing staged');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('blocks git add -A when changes would be staged', () => {
  const repo = makeRepo();
  try {
    writeFileSync(join(repo, 'other.txt'), 'wip\n');
    const { code } = runGuard('git add -A', repo);
    assert.equal(code, 2);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('refines git add -u / --all / . the same way', () => {
  const repo = makeRepo();
  try {
    // clean tree → all allowed
    assert.equal(runGuard('git add -u', repo).code, 0);
    assert.equal(runGuard('git add --all', repo).code, 0);
    assert.equal(runGuard('git add .', repo).code, 0);
    // dirty tree → blocked
    writeFileSync(join(repo, 'd.txt'), 'x\n');
    assert.equal(runGuard('git add .', repo).code, 2);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

// ── Fail-closed: no cwd, non-repo, or anything not trivially safe → block ────

test('without an explicit cwd, stays statically blocking (no probe)', () => {
  // No cwd in payload → the guard cannot safely probe → keep the static block.
  assert.equal(runGuard('git add -A').code, 2);
});

test('falls closed when cwd is not a git repository', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gd-nonrepo-'));
  try {
    assert.equal(runGuard('git add -A', dir).code, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('does not refine commit -a (out of PoC scope, stays blocked)', () => {
  const repo = makeRepo();
  try {
    // even on a clean tree, commit -a is not probed in this PoC
    assert.equal(runGuard('git commit -a', repo).code, 2);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('precise pathspec is allowed regardless of cwd (no rule match, no probe)', () => {
  const repo = makeRepo();
  try {
    assert.equal(runGuard('git add -- seed.txt', repo).code, 0);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

// ── Correctness: only refine commands whose effect we can soundly measure ────

test('blocks an unmodellable flag on a matched over-broad add (fail closed)', () => {
  const repo = makeRepo();
  try {
    // `--pathspec-from-file` passes the metacharacter filter but is NOT in the
    // safe-arg whitelist. We can't soundly measure its effect (the probe would
    // measure a FILE's contents, not the working tree), so we fail closed to
    // the static block rather than risk a wrong "allow". Not an anti-adversary
    // check — a discipline guard's author can bypass via GIT_DISCIPLINE_OK=1.
    assert.equal(runGuard('git add -A --pathspec-from-file=/etc/passwd', repo).code, 2);
    assert.equal(runGuard('git add -A --chmod=+x', repo).code, 2);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('user-supplied --dry-run on a dirty tree still blocks (fail closed)', () => {
  const repo = makeRepo();
  try {
    writeFileSync(join(repo, 'x.txt'), 'x\n');
    assert.equal(runGuard('git add --dry-run -A', repo).code, 2);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('git -C <dir> add -A is now normalized then blocked (global-prefix stripping)', () => {
  const repo = makeRepo();
  try {
    // The guard now strips git's global-option prefix (`-C dir`, `-c k=v`,
    // `--git-dir=`, `--work-tree`, …) before matching, so `git -C dir add -A`
    // normalizes to `git add -A` and hits the static add rule. (Was a documented
    // gap; closed to stop `git -C` from being a trivial bypass for LLM agents.)
    assert.equal(runGuard('git -C /tmp add -A', repo).code, 2);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
