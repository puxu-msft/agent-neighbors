// tests/contract/fs-message.test.mjs
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { messageContract } from './message-contract.mjs'
import { getMessageStore, __resetStores } from '../../common/lib/storage/index.mjs'
import { broadcastDir, ensureDirs } from '../../common/lib/paths.mjs'

beforeEach(() => {
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'nb-msg-')))
  delete process.env.NEIGHBORS_DIR
  delete process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND
  __resetStores()
  ensureDirs()
})
messageContract(test, 'fs', () => getMessageStore())

test('[fs] list 跳过坏 JSON 文件，不抛', async () => {
  const s = getMessageStore()
  await s.publish({ kind: 'broadcast' }, { id: '01A', from: 'x', body: 'ok' })
  writeFileSync(join(broadcastDir(), '01B.json'), '{bad json')
  const got = await s.list({ kind: 'broadcast' })
  assert.deepEqual(got.map((m) => m.id), ['01A'])
})
