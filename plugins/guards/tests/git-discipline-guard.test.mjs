#!/usr/bin/env node
// Tests for ../scripts/git-discipline-guard.mjs — the PreToolUse(Bash) guard that blocks over-broad / destructive git commands in a shared worktree.
//
// Run:  node --test my/guards/tests/*.test.mjs (this Node treats a bare directory arg as a module path, so glob the files)
//
// Strategy: the guard is a pure stdin → exit-code function. Each case spawns it as a subprocess, feeds a PreToolUse JSON payload on stdin, and asserts the exit code (2 = blocked, 0 = allowed) plus that a blocked command emits stderr.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(__dirname, '..', 'scripts', 'git-discipline-guard.mjs');

// Run the guard with `command` wrapped in a PreToolUse payload (or a raw string for malformed-input cases). Returns { code, stderr }.
function run(command, { raw } = {}) {
  const input =
    raw !== undefined ? raw : JSON.stringify({ tool_input: { command } });
  const r = spawnSync('node', [SCRIPT], {
    input,
    encoding: 'utf8',
    timeout: 10000,
  });
  if (r.error) throw r.error;
  return { code: r.status, stderr: r.stderr || '' };
}

// A blocked command must exit 2 AND explain itself on stderr.
function assertBlocked(command) {
  const { code, stderr } = run(command);
  assert.equal(code, 2, `expected BLOCK (exit 2) for: ${command}`);
  assert.match(stderr, /⛔/, `blocked command should emit stderr: ${command}`);
}

function assertAllowed(command) {
  const { code, stderr } = run(command);
  assert.equal(code, 0, `expected ALLOW (exit 0) for: ${command}`);
  // Allowed commands must be silent — an allow path that writes stderr would be a semantic drift (e.g. "warn but allow") this should catch.
  assert.equal(stderr, '', `allowed command should be silent: ${command}`);
}

// ── Blocked: each rule ──────────────────────────────────────────────────────

test('rule: git add -A / --all / .', () => {
  assertBlocked('git add -A');
  assertBlocked('git add --all');
  assertBlocked('git add .');
});

test('rule: git add -u (no pathspec)', () => {
  assertBlocked('git add -u');
  assertBlocked('git add --update');
});

test('rule: git commit -a / -am / --all', () => {
  assertBlocked('git commit -a');
  assertBlocked('git commit -am "msg"');
  assertBlocked('git commit --all -m "msg"');
});

test('rule: git commit --no-verify / -n (skips pre-commit hooks)', () => {
  assertBlocked('git commit --no-verify');
  assertBlocked('git commit --no-verify -m "msg"');
  assertBlocked('git commit -m "msg" --no-verify');
  assertBlocked('git commit -n');
  assertBlocked('git commit -n -m "msg"');
  assertBlocked('git commit -nm "msg"');   // -n -m
  assertBlocked('git commit -vn');          // -v -n
  // Regression: `n` glued before an UPPERCASE arg-taking flag (S/C/F) still skips the hook — verified `git commit -nF msg.txt` commits with the hook skipped. The old `n[a-z]*\b` tail missed these (uppercase not [a-z], and n->S has no \b).
  assertBlocked('git commit -nS');
  assertBlocked('git commit -nS keyid');    // -n --gpg-sign keyid
  assertBlocked('git commit -nC HEAD');     // -n --reuse-message=HEAD
  assertBlocked('git commit -nF msg.txt');  // -n --file=msg.txt
  assertBlocked('git commit -vnS keyid');
});

// The same latent tail bug lived in the -a rule (modeled on it): `-aS`/`-aC` glued auto-stage everything but slipped. Fixed together.
test('rule: git commit -a glued before an uppercase arg-flag (-aS/-aC)', () => {
  assertBlocked('git commit -aS');
  assertBlocked('git commit -aS keyid');    // -a --gpg-sign keyid
  assertBlocked('git commit -aC HEAD');     // -a --reuse-message=HEAD
  assertBlocked('git commit -aF msg.txt');
});

// A `-n`/`-a` that is actually the VALUE of a preceding arg-flag must NOT trigger. The arg-taking short-opt set is m/F/c/C/S/t/u — all excluded from the prefix.
test('allow: -n / -a as an arg-flag value (ordering matters)', () => {
  assertAllowed('git commit -Sn');          // -S with keyid "n"
  assertAllowed('git commit -Sa');          // -S with keyid "a"
  assertAllowed('git commit -Cn');          // -C with commit "n"
  assertAllowed('git commit -Fn');          // -F with file "n"
  assertAllowed('git commit -uall');        // --untracked-files=all (valid, common)
  assertAllowed('git commit -unormal');     // --untracked-files=normal ("n" in value)
  assertAllowed('git commit -tanew');       // --template "anew" ("a" in value)
  // But a real `-a`/`-n` as a SEPARATE token still blocks.
  assertBlocked('git commit -u -a');
  assertBlocked('git commit -u all -n');
});

// The --no-verify rule must be COMMIT-scoped: `git push -n` is --dry-run (safe), not --no-verify, and a `-m` message value containing "n" is not the flag.
test('allow: -n / no-verify lookalikes that are NOT commit --no-verify', () => {
  assertAllowed('git push -n');             // push -n = --dry-run, harmless
  assertAllowed('git push --dry-run');
  assertAllowed('git commit -mn');          // -m "n"
  assertAllowed('git commit -mnote');       // -m "note"
  assertAllowed('git commit -m "no-verify note"'); // quoted → scrubbed
  assertAllowed('git commit --no-edit');    // not --no-verify
});

test('rule: git reset --hard', () => {
  assertBlocked('git reset --hard');
  assertBlocked('git reset --hard HEAD~1');
});

test('rule: git clean -f / -d / -x (not dry-run)', () => {
  assertBlocked('git clean -f');
  assertBlocked('git clean -fd');
  assertBlocked('git clean -x -f');
  assertBlocked('git clean --force');
});

test('rule: git checkout . / -- .', () => {
  assertBlocked('git checkout .');
  assertBlocked('git checkout -- .');
});

test('rule: git restore . / :/', () => {
  assertBlocked('git restore .');
  assertBlocked('git restore :/');
});

// ── Blocked: third axis — moving shared HEAD / repo-global destruction ────────

test('rule: git checkout <branch/commit> (switches shared HEAD)', () => {
  assertBlocked('git checkout main');
  assertBlocked('git checkout feature/x');
  assertBlocked('git checkout HEAD~1');
  assertBlocked('git checkout master && npm test');
});

test('rule: git switch <branch> (switches shared HEAD)', () => {
  assertBlocked('git switch main');
  assertBlocked('git switch feature/x');
  assertBlocked('git switch -'); // previous branch = real tree switch
});

// Regression: the trailing-`--` bypass (a `--` with NO pathspec after it is a switch, not a file-restore) and start-point branch-create (content DOES move).
test('rule: checkout/switch edge switches (trailing --, force, start-point)', () => {
  assertBlocked('git checkout main --');          // empty pathspec = switch
  assertBlocked('git checkout -f main --');       // force switch, discards WIP
  assertBlocked('git checkout -');                // previous branch
  assertBlocked('git checkout -b feat origin/main');   // create at a different ref → content moves
  assertBlocked('git switch -c feat origin/main');
  assertBlocked('git checkout -B feat other-branch');
});

test('rule: repo-global maintenance (prune / gc --prune=now / reflog expire)', () => {
  assertBlocked('git prune');
  assertBlocked('git gc --prune=now');
  assertBlocked('git gc --aggressive --prune=now');
  assertBlocked('git reflog expire --all');
  assertBlocked('git reflog expire --expire=now --all');
  assertBlocked('git reflog expire --expire-unreachable=now refs/stash');
  assertBlocked('git reflog delete stash@{0}');
});

// ── Blocked: ref-store / stash / worktree destruction (A-group: guard-upgraded from ask) ──
// These destroy shared refs, stashes, or worktrees peers may depend on. The guard now OWNS the
// dangerous forms (exit 2 preempts the permission layer), so their `ask` entries are removed;
// the SAFE siblings below stay allowed (some remain `ask` — e.g. branch -d/-m, worktree prune).

test('rule: git worktree remove (deletes a peer\'s linked worktree)', () => {
  assertBlocked('git worktree remove ../wt');
  assertBlocked('git worktree remove --force /tmp/wt');
  assertBlocked('git status && git worktree remove ../wt'); // later segment still blocks
});

test('rule: git branch -D / --delete --force (force-deletes a branch, orphans commits)', () => {
  assertBlocked('git branch -D feat');
  assertBlocked('git branch -D old1 old2');
  assertBlocked('git branch -v -D feat');                 // leading flag before -D
  assertBlocked('git branch --delete --force feat');
  assertBlocked('git branch --force --delete feat');      // reversed order
  // git force-deletes whenever ANY delete flag co-occurs with ANY force flag — every mixed
  // short/long spelling must block (real git DELETES an unmerged branch that plain `-d` refuses).
  assertBlocked('git branch -d --force feat');
  assertBlocked('git branch --force -d feat');
  assertBlocked('git branch -d -f feat');
  assertBlocked('git branch -f -d feat');
  assertBlocked('git branch -fd feat');                   // the -fd muscle-memory (cf. clean -fd)
  assertBlocked('git branch -df feat');
  assertBlocked('git branch --delete -f feat');
  assertBlocked('git branch -rdf origin/foo');            // remote force-delete
  assertBlocked('git branch -d feat --force');            // force flag AFTER the name
});

// The force-delete rule must NOT catch force-RENAME/-COPY (-m/-c with -f) or a lone -d — only delete∧force.
test('allow: force-rename / force-copy / lone safe-delete are not force-delete', () => {
  assertAllowed('git branch -m -f old new');              // force-rename (-M equivalent)
  assertAllowed('git branch -f -m old new');
  assertAllowed('git branch --force --move a b');
  assertAllowed('git branch -c -f a b');                  // force-copy
  assertAllowed('git branch -rd origin/foo');             // safe remote-delete (no force)
  assertAllowed('git branch -d feat && rm -f junk');      // -f in a later segment must not combine
  // Newline seam: a `--force` on the NEXT shell line must not combine with this line's safe `-d`
  // (the `[ \t]` seam must not cross `\n`, mirroring the -b rule's line-288 regression).
  assertAllowed('git branch -d feat\n--force x');
  assertAllowed('git branch feat\n-D x');                  // line-1 create; line-2 -D is a separate command
});

test('rule: git branch -f <name> <start-point> (force-moves a ref, orphans commits)', () => {
  assertBlocked('git branch -f feat main');
  assertBlocked('git branch --force feat origin/main');
  assertBlocked('git branch -f feat HEAD~3');
  assertBlocked('git branch -f feat 1a2b3c');             // sha start-point (digit-first)
  assertBlocked('git branch feat main -f');               // force flag AFTER the positionals
  assertBlocked('git branch -fq feat main');              // glued force+quiet
  assertBlocked('git status && git branch -f feat main'); // later segment still blocks
  assertBlocked('git branch -f feat main\n-m tmp');       // next-line rename must not suppress the block
});

// Force-move must NOT catch: create/reset at HEAD (no start-point), force-rename/-copy, redirects, later segments.
test('allow: branch force-move lookalikes (no start-point / rename / copy / redirect)', () => {
  assertAllowed('git branch -f feat');                    // force-create-or-reset at HEAD (parallels -b <name> at HEAD)
  assertAllowed('git branch -f feat --quiet');            // trailing flag, still no start-point
  assertAllowed('git branch feat main');                  // create pointing at main, NO force → refuses to overwrite
  assertAllowed('git branch -f feat 2>/dev/null');        // fd-redirect is not a start-point
  assertAllowed('git branch -f feat && npm test');        // start-point mustn't eat the next segment
  assertAllowed('git branch -f feat\nnpm run build');     // next line's words are NOT a start-point (newline seam)
  assertAllowed('git branch -f feat\ngit push');
});

test('rule: git update-ref (directly mutates the shared ref store)', () => {
  assertBlocked('git update-ref refs/heads/x HEAD~3');
  assertBlocked('git update-ref -d refs/heads/x');
  assertBlocked('git update-ref --stdin');
});

test('rule: git stash drop / clear (destroys stash entries shared across worktrees)', () => {
  assertBlocked('git stash drop');
  assertBlocked('git stash drop stash@{2}');
  assertBlocked('git stash clear');
});

test('rule: bare git stash sweep (no pathspec — sweeps peers WIP off disk)', () => {
  assertBlocked('git stash');                          // bare = push, no pathspec
  assertBlocked('git stash push');
  assertBlocked('git stash push -u');
  assertBlocked('git stash --include-untracked');
  assertBlocked('git stash save');
  assertBlocked('git stash save "wip message"');       // scrubbed to `save ""`
  assertBlocked('git stash push --');                  // empty pathspec still sweeps all
  assertBlocked('git stash push -k -u');
  assertBlocked('git stash push --quiet');
  // subcommand-exclusion must anchor to the token after `stash`, not scan the whole
  // segment — else `store`/`create`/`drop` as a message VALUE would wrongly allow a sweep.
  assertBlocked('git stash push --message create');
  assertBlocked('git stash save create');
  assertBlocked('git stash push -m store');
});

test('normalization: git global-option prefix is stripped, then rules match through it', () => {
  // `git -C <dir> <destructive>` and friends used to bypass every rule (rules
  // require `git` adjacent to the subcommand). The guard now strips the global
  // prefix first, so the underlying subcommand is caught.
  assertBlocked('git -C sub reset --hard');
  assertBlocked('git -C /a/b add -A');
  assertBlocked('git --work-tree=. reset --hard');
  assertBlocked('git --git-dir=/r/.git stash');           // bare stash sweep through prefix
  assertBlocked('git -c a=b -C dir reset --hard');         // stacked globals
  assertBlocked('git -C sub -p add .');
  assertBlocked('git --exec-path=/x reset --hard');        // value-taking global
  assertBlocked('git --attr-source=HEAD reset --hard');    // value-taking global
  // Semantic bypass of the --no-verify rule via -c core.hooksPath is closed:
  assertBlocked('git -c core.hooksPath=/dev/null commit -am x');
});

test('normalization: prefix stripping does not create false positives', () => {
  // Precise pathspec / safe forms still pass through the prefix.
  assertAllowed('git -C sub add -- foo.txt');
  assertAllowed('git -C sub stash push -- foo.txt');
  assertAllowed('git -c a=b commit -m "msg"');
  assertAllowed('git --paginate log');
  assertAllowed('git -C sub status');
  // No prefix present → command untouched, still classified correctly.
  assertAllowed('git commit -m "msg"');
});

// ── Allowed: escape hatch, precise pathspecs, safe variants ──────────────────

test('escape hatch: GIT_DISCIPLINE_OK=1 bypasses any rule', () => {
  assertAllowed('GIT_DISCIPLINE_OK=1 git add -A');
  assertAllowed('GIT_DISCIPLINE_OK=1 git reset --hard');
});

// The escape hatch is scoped to the segment it prefixes, exactly like a real shell env assignment.
// It was previously matched against the whole command string, so the token could grant a bypass to a
// DIFFERENT command in the same call — including from a branch that never executes. Reproduced live
// on 2026-08-11: `false && GIT_DISCIPLINE_OK=1 echo x` let a following `git worktree remove` through.
test('escape hatch is scoped: token in a non-executing branch grants nothing', () => {
  assertBlocked('false && GIT_DISCIPLINE_OK=1 echo unreachable; git worktree remove /tmp/wt');
  assertBlocked('true || GIT_DISCIPLINE_OK=1 git add -A; git reset --hard');
});

test('escape hatch is scoped: token as a mere argument grants nothing', () => {
  assertBlocked('echo GIT_DISCIPLINE_OK=1 && git add -A');
  assertBlocked('grep GIT_DISCIPLINE_OK=1 notes.txt; git reset --hard');
  // Same segment as the dangerous command, but an operand rather than an env prefix.
  // Splitting into segments alone does NOT catch this one — it is what pins the
  // leading-assignment rule itself, so a regression to substring matching goes red here.
  assertBlocked('git clean -fdx GIT_DISCIPLINE_OK=1');
});

test('escape hatch is scoped: it does not cover a sibling segment', () => {
  assertBlocked('GIT_DISCIPLINE_OK=1 git add -A && git reset --hard');
  assertBlocked('git reset --hard && GIT_DISCIPLINE_OK=1 git add -A');
});

test('escape hatch still covers its own segment after a cd or a line continuation', () => {
  assertAllowed('cd /tmp && GIT_DISCIPLINE_OK=1 git reset --hard');
  assertAllowed('GIT_DISCIPLINE_OK=1 \\\n  git add -A');
  assertAllowed('GIT_DISCIPLINE_OK=1 git worktree remove /tmp/wt');
});

test('allow: precise pathspec add', () => {
  assertAllowed('git add -- foo.txt');
  assertAllowed('git add foo.txt');
  assertAllowed('git add -u -- foo.txt');
});

test('allow: commit without -a', () => {
  assertAllowed('git commit -m "msg"');
  assertAllowed('git commit -- foo.txt');
});

test('allow: git clean dry-run (negative lookahead)', () => {
  assertAllowed('git clean -n');
  assertAllowed('git clean -nd');
  assertAllowed('git clean --dry-run');
});

test('allow: non-destructive reset / restore / file-checkout', () => {
  // reset --soft/--mixed move the shared HEAD (a discipline concern documented in the skill) but have heavy legitimate use (undo your own tip, filtered-patch recovery) — deliberately NOT hook-blocked to avoid false-positive fatigue.
  assertAllowed('git reset --soft HEAD~1');
  assertAllowed('git reset --mixed HEAD~1');
  assertAllowed('git restore -- foo.txt');
  assertAllowed('git checkout -- foo.txt');       // pathspec file-restore, not a switch
  assertAllowed('git checkout HEAD~1 -- foo.txt'); // restore file from a commit, not a switch
});

test('allow: branch-creating checkout/switch (content unchanged)', () => {
  assertAllowed('git checkout -b new-branch');
  assertAllowed('git checkout -B existing');
  assertAllowed('git switch -c new-branch');
  assertAllowed('git switch -C new-branch');
  assertAllowed('git switch --create new-branch');
  assertAllowed('git switch --force-create new-branch'); // long form of -C, at HEAD
  assertAllowed('git checkout main -- foo.txt');         // restore file from a branch (has pathspec)
  assertAllowed('GIT_DISCIPLINE_OK=1 git checkout main'); // deliberate switch in own worktree
  assertAllowed('git checkout -b feat && npm test');     // start-point rule must not eat `&&`
  // Regression: the start-point rule must be segment-scoped — a following command / redirect / newline must NOT be mistaken for a start-point.
  assertAllowed('git checkout -b feat; npm test');       // `;` with no leading space
  assertAllowed('git switch -c feat; ls');
  assertAllowed('git checkout -b feat > out.log');       // redirect
  assertAllowed('git checkout -b feat >out.log');
  assertAllowed('git checkout -b feat&&npm test');       // glued `&&`
  assertAllowed('git checkout -b feat\nnpm test');       // newline-separated (multi-line script)
  assertAllowed('git checkout -b feat 2>/dev/null');     // fd-prefixed redirect (suppress "Switched to…")
  assertAllowed('git checkout -b feat 2> err');
  assertAllowed('git switch -c feat 2>/dev/null');
  // The flag-skip in the start-point rule must not turn a trailing *pure* flag (no start-point after it) into a false block.
  assertAllowed('git checkout -b feat --quiet');
  assertAllowed('git switch -c feat --no-track');
  assertAllowed('git checkout -b feat --quiet 2>/dev/null');
});

test('block: branch-create WITH a start-point (content moves), even digit/sha starts', () => {
  assertBlocked('git checkout -b feat origin/main');
  assertBlocked('git switch -c feat main');
  assertBlocked('git checkout -b feat 1a2b3c');          // sha start-point starting with a digit
  assertBlocked('git checkout -b feat HEAD~3');
});

// Regression: a start-point may sit *after* option flags (`--track`, `-t`, …). The rule must skip those flags and still catch the content-moving start-point; in the -b/-c context none of these flags consume a separate next-token value, so any non-flag token after them is the start-point.
test('block: branch-create with flags between name and start-point', () => {
  assertBlocked('git checkout -b feat --track origin/main');
  assertBlocked('git checkout -b feat -t origin/main');
  assertBlocked('git switch -c feat --track origin/foo');
  assertBlocked('git checkout -b feat --quiet main');    // flag then start-point
});

// Regression: leading flags BEFORE -b/-c (e.g. `-f -b`, `-q -c`) must not disarm the start-point rule. `-f` is strictly MORE destructive (force-discards tracked WIP), so leaking it would be the worst false negative. The identical command without the leading flag is already blocked.
test('block: branch-create with a leading flag before -b/-c + start-point', () => {
  assertBlocked('git checkout -f -b feat origin/main');
  assertBlocked('git checkout -q -b feat origin/main');
  assertBlocked('git checkout --quiet -b feat origin/main');
  assertBlocked('git switch -f -c feat main');
  assertBlocked('git switch --force -c feat main');
  assertBlocked('git switch -q -c feat main');
  // Leading flag but NO start-point (create at HEAD) stays allowed.
  assertAllowed('git checkout -f -b feat');
  assertAllowed('git switch -q -c feat');
});

// `--orphan` splits by verb: `git checkout --orphan <name>` KEEPS the working tree (content unchanged → allowed), but `git switch --orphan <name>` EMPTIES it (removes every tracked file, git 2.x — verified index/worktree → 0) → block. A `checkout --orphan <name> <start-point>` moves content → block (start-point rule).
test('rule: orphan branch-create splits by verb (switch empties, checkout keeps)', () => {
  assertAllowed('git checkout --orphan gh-pages');       // keeps worktree → safe
  assertBlocked('git switch --orphan wip');              // empties worktree → destructive
  assertBlocked('git checkout --orphan gh-pages main');  // start-point → content moves
});

test('allow: safe repo maintenance / lookalikes (not the destructive forms)', () => {
  assertAllowed('git gc');                    // default ~2-week prune, safe
  assertAllowed('git gc --aggressive');       // repack, no --prune=now
  assertAllowed('git reflog');                // show
  assertAllowed('git reflog show');
  assertAllowed('git remote prune origin');   // prunes remote-tracking refs, not objects
  assertAllowed('git prune-packed');          // harmless, not `git prune`
  assertAllowed('git prune -n');              // dry-run lists only, deletes nothing
  assertAllowed('git prune --dry-run');       // same — consistent with the clean rule
});

// Safe siblings of the A-group rules must stay allowed — the guard blocks only the destructive forms.
test('allow: safe ref/stash/worktree/branch siblings (not the A-group destructive forms)', () => {
  // branch: only -D / --delete --force are blocked. Safe-delete (-d, refuses unmerged),
  // rename (-m/-M), and read/list stay allowed (some remain `ask` in settings — that's fine).
  assertAllowed('git branch -d feat');          // safe delete, refuses if unmerged
  assertAllowed('git branch --delete feat');    // long form of -d (no --force)
  assertAllowed('git branch -m old new');       // rename
  assertAllowed('git branch -M old new');        // force-rename
  assertAllowed('git branch feat');             // create
  assertAllowed('git branch -a');               // list
  assertAllowed('git branch --list');
  // stash: bare/no-pathspec sweeps AND drop/clear are blocked (separate rules).
  // Only the pathspec-scoped push and the read/apply forms are non-destructive.
  assertAllowed('git stash push -- foo.txt');
  assertAllowed('git stash push -u -- foo.txt');
  assertAllowed('git stash pop');
  assertAllowed('git stash apply');
  assertAllowed('git stash list');
  assertAllowed('git stash show');
  // worktree: remove is the only destructive form. add/list/prune stay (prune remains `ask`).
  assertAllowed('git worktree add ../wt feat');
  assertAllowed('git worktree list');
  assertAllowed('git worktree prune');          // reaps stale admin entries (recoverable) — kept as `ask`
  // update-ref has no benign read form (reads are rev-parse/symbolic-ref), so all forms block — nothing to allow here.
});

// ── Quote scrubbing: flags inside quoted strings must not trigger ────────────

test('quote scrubbing: dangerous-looking flags inside quotes are inert', () => {
  assertAllowed('git commit -m "add -A everything"');
  assertAllowed('git commit -m "run git add ."');
  assertAllowed("git commit -m 'reset --hard done'");
});

// ── Command-segment boundary: a destructive segment in a chain still blocks ──

test('segment boundary: destructive command later in a chain blocks', () => {
  assertBlocked('git status && git add -A');
  assertBlocked('npm test; git reset --hard');
});

test('segment boundary: dangerous text only inside a quoted echo is allowed', () => {
  assertAllowed('echo "git add -A" && ls');
});

// ── Malformed input: never block, always exit 0 ─────────────────────────────

test('malformed: empty stdin → allow', () => {
  assert.equal(run(undefined, { raw: '' }).code, 0);
});

test('malformed: non-JSON stdin → allow', () => {
  assert.equal(run(undefined, { raw: 'not json at all' }).code, 0);
});

test('malformed: JSON without tool_input.command → allow', () => {
  assert.equal(run(undefined, { raw: JSON.stringify({ foo: 'bar' }) }).code, 0);
  assert.equal(run(undefined, { raw: JSON.stringify({ tool_input: {} }) }).code, 0);
});

test('malformed: command not a string → allow', () => {
  assert.equal(
    run(undefined, { raw: JSON.stringify({ tool_input: { command: 42 } }) }).code,
    0,
  );
});

// ── Regression: `-m<msg>` whose glued value contains "a" is NOT git commit -a ──
// Fixed: the commit rule now requires the `a` flag to precede any argument-taking short option (m/F/c/C/S/t/u), so a `-m` message value containing "a" no longer misfires. These lock the fix in place.

test('git commit -m<msg> is allowed even when the glued message contains "a"', () => {
  assertAllowed('git commit -ma');     // -m "a"
  assertAllowed('git commit -mfast');  // -m "fast"
  assertAllowed('git commit -madd');   // -m "add"
  assertAllowed('git commit -mfix');   // -m "fix" (already worked; guards regression)
});

test('KNOWN LIMITATION: a file literally named -A after -- is still blocked', () => {
  // `git add -- -A` stages a file named "-A" (explicit pathspec), but the add rule ignores the `--` separator. Left as-is: a blanket `--` exemption would wrongly ALLOW `git add -- .` (which stages all of cwd — genuinely dangerous), and a file literally named "-A" is vanishingly rare (use GIT_DISCIPLINE_OK=1).
  assertBlocked('git add -- -A');
});

// ── Phase 0 anchors for the structured-argv-parser refactor ─────────────────
// These pin the SUBTLE behaviors the parser rewrite must preserve (or intentionally
// improve). See docs/2026-07-13-structured-argv-parser-design-and-plan.md. They
// pass on the CURRENT (regex) engine, so any parser regression trips them immediately.

test('parser-anchor: `.` and `-- -A` are dangerous despite NOT being short flags', () => {
  // The parser models `.` as a positional and `-A` after `--` as afterDashDash.
  // add/checkout/restore must NOT trust `--` — these stay BLOCKED.
  assertBlocked('git add .');           // positional `.`
  assertBlocked('git add -- .');        // `.` after -- still stages all of cwd
  assertBlocked('git add -- -A');       // KNOWN LIMITATION, preserved
  assertBlocked('git checkout .');      // positional
  assertBlocked('git checkout -- .');
  assertBlocked('git restore .');
});

test('parser-anchor: value-short flags do not leak their value into positionals', () => {
  // `-b feat` → shorts has b, feat is the branch NAME (a value), NOT a start-point
  // positional. Branch-create at HEAD must stay ALLOWED (no start-point).
  assertAllowed('git checkout -b feat');
  assertAllowed('git switch -c feat');
  assertAllowed('git checkout -b feat 2>/dev/null');
  // With a real start-point (an extra positional) it must BLOCK.
  assertBlocked('git checkout -b feat origin/main');
});

test('parser-anchor: combined-short-flag bypass is now closed (-Av/-vA blocked)', () => {
  // `git add -Av` / `-vA`: the `v` broke the `-A\b` word boundary in the old
  // regex, so these slipped through. The parser expands -Av → -A -v, so the add
  // rule's `shorts.has('A')` now catches them. (Flipped from ALLOW in Phase 3.)
  assertBlocked('git add -Av');
  assertBlocked('git add -vA');
});

// 反斜杠续行曾被归一成一个空格，于是 `git re\<换行>set --hard` 在模型里成了 `git re set`，命令名变成 `re`，规则完全不触发——而 bash 执行的就是被拦的那条 `git reset --hard`（实测 argv 为 <reset> <--hard>）。这是漏放不是误拦。（2026-08-31，同源缺陷见 delete-discipline-guard.mjs 头注释 T 条与 find-root-guard 的 shellSegments。）
test('backslash continuation cannot hide a blocked command', () => {
  assertBlocked('git re\\\nset --hard');
  assertBlocked('git reset --ha\\\nrd');
  assertBlocked('gi\\\nt reset --hard');
  assertBlocked('git \\\nreset --hard');

  // 成对正控：这些本就该放行，不能因为收紧续行处理而误拦
  assertAllowed('GIT_DISCIPLINE_OK=1 \\\ngit reset --hard');
  assertAllowed('git status \\\n--porcelain');
  assertAllowed('git restore -- foo.txt');
});
