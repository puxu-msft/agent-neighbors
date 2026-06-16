import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureDirs } from '../common/lib/paths.mjs'
import { readCursor, writeCursor } from '../common/lib/cursor.mjs'

beforeEach(() => {
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  delete process.env.NEIGHBORS_DIR
  ensureDirs()
})
test('未初始化 {broadcast:null}', async () => assert.deepEqual(await readCursor('s1'), { broadcast: null }))
test('写读往返', async () => { await writeCursor('s1', { broadcast: '01A' }); assert.deepEqual(await readCursor('s1'), { broadcast: '01A' }) })
test('按 sid 隔离', async () => { await writeCursor('s1', { broadcast: '01A' }); assert.deepEqual(await readCursor('s2'), { broadcast: null }) })
