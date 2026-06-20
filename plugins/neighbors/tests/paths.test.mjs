import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import {
  neighborsDir, neighborsDirFor, ensureDirs, ensureInbox, broadcastDir, broadcastTmpDir,
  inboxNew, inboxCur, inboxTmp, statusFile, selfFile, cursorFile,
} from '../lib/paths.mjs'

let dir
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  process.env.NEIGHBORS_PROJECT_DIR = dir
  delete process.env.NEIGHBORS_DIR
  delete process.env.CLAUDE_PLUGIN_OPTION_SCOPE
})

test('非 git：neighborsDir = startDir/.claude/neighbors', () => {
  assert.equal(neighborsDir(), join(dir, '.claude', 'neighbors'))
})
test('git repo：从子目录启动锚定到 repo 级 .claude', () => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'repo-')))
  execFileSync('git', ['-C', repo, 'init', '-q'])
  mkdirSync(join(repo, '.claude'))
  const sub = join(repo, 'packages', 'app'); mkdirSync(sub, { recursive: true })
  assert.equal(neighborsDirFor(sub), join(repo, '.claude', 'neighbors'))
})
test('git repo：全程无 .claude 锚定到 git root', () => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'repo-')))
  execFileSync('git', ['-C', repo, 'init', '-q'])
  const sub = join(repo, 'a'); mkdirSync(sub, { recursive: true })
  assert.equal(neighborsDirFor(sub), join(repo, '.claude', 'neighbors'))
})
test('ensureDirs / ensureInbox', () => {
  ensureDirs()
  for (const p of ['broadcast/.tmp', 'status', '.self', '.cursors']) assert.ok(existsSync(join(neighborsDir(), p)), p)
  ensureInbox('amber-fox')
  for (const p of ['tmp', 'new', 'cur']) assert.ok(existsSync(join(neighborsDir(), 'inbox', 'amber-fox', p)), p)
})
test('路径正确', () => {
  const b = neighborsDir()
  assert.equal(broadcastDir(), join(b, 'broadcast'))
  assert.equal(broadcastTmpDir(), join(b, 'broadcast', '.tmp'))
  assert.equal(inboxNew('a'), join(b, 'inbox', 'a', 'new'))
  assert.equal(inboxCur('a'), join(b, 'inbox', 'a', 'cur'))
  assert.equal(inboxTmp('a'), join(b, 'inbox', 'a', 'tmp'))
  assert.equal(statusFile('a'), join(b, 'status', 'a.json'))
})
test('assertAlias 接受合法别名、拒绝穿越', async () => {
  const { assertAlias } = await import('../lib/paths.mjs')
  assert.equal(assertAlias('amber-fox'), 'amber-fox')
  assert.equal(assertAlias('a'), 'a')
  assert.equal(assertAlias('amber-fox-2'), 'amber-fox-2')
  for (const bad of ['../x', 'a/b', 'a.b', '..', '', 'A', 'x\\y']) assert.throws(() => assertAlias(bad), /非法别名/)
})

function makeRepoWithWorktree() {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'repo-')))
  execFileSync('git', ['-C', repo, 'init', '-q'])
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'a@b.c'])
  execFileSync('git', ['-C', repo, 'config', 'user.name', 't'])
  writeFileSync(join(repo, 'f'), 'x')
  execFileSync('git', ['-C', repo, 'add', '.'])
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'init'])
  const wt = join(realpathSync(mkdtempSync(join(tmpdir(), 'wt-'))), 'feature')
  execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', wt, '-b', 'feature'])
  return { repo, wt }
}

test('SCOPE=repo：worktree 与主仓库锚定到同一 repo 根', () => {
  const { repo, wt } = makeRepoWithWorktree()
  process.env.CLAUDE_PLUGIN_OPTION_SCOPE = 'repo'
  const expected = join(repo, '.claude', 'neighbors')
  assert.equal(neighborsDirFor(wt), expected)
  assert.equal(neighborsDirFor(repo), expected)
  delete process.env.CLAUDE_PLUGIN_OPTION_SCOPE
})

test('SCOPE 默认(repo)：worktree 锚到 repo 根', () => {
  const { repo, wt } = makeRepoWithWorktree()
  assert.equal(neighborsDirFor(wt), join(repo, '.claude', 'neighbors'))   // 默认 repo:跨 worktree 共享
})

test('SCOPE=repo 但非 git → 回退默认 startDir', () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  process.env.CLAUDE_PLUGIN_OPTION_SCOPE = 'repo'
  assert.equal(neighborsDirFor(d), join(d, '.claude', 'neighbors'))
  delete process.env.CLAUDE_PLUGIN_OPTION_SCOPE
})
