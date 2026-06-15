import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureDirs } from '../common/lib/paths.mjs'
import { readChain, bumpChain, resetChain } from '../common/lib/contchain.mjs'

beforeEach(() => {
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  delete process.env.NEIGHBORS_DIR
  ensureDirs()
})
test('read 默认 0；bump 累加；reset 归零；按 sid 隔离', async () => {
  assert.equal(await readChain('s1'), 0)
  await bumpChain('s1'); await bumpChain('s1'); assert.equal(await readChain('s1'), 2)
  await resetChain('s1'); assert.equal(await readChain('s1'), 0)
  await bumpChain('s1'); assert.equal(await readChain('s2'), 0)
})
