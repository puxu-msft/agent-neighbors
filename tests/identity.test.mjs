import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureDirs } from '../scripts/lib/paths.mjs'
import { generateAlias, writeSelf, readSelf, aliasForSession } from '../scripts/lib/identity.mjs'

beforeEach(() => {
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  delete process.env.NEIGHBORS_DIR
  ensureDirs()
})
test('generateAlias 形如 形容词-动物 且避开已用', () => {
  const a = generateAlias([])
  assert.match(a, /^[a-z]+-[a-z]+(-\d+)?$/)
  assert.notEqual(generateAlias([a]), a)
})
test('self 往返', () => {
  writeSelf('s1', 'amber-fox')
  assert.equal(readSelf('s1').alias, 'amber-fox')
  assert.equal(aliasForSession('s1'), 'amber-fox')
  assert.equal(aliasForSession('nope'), null)
})
