// tests/contract/fs-lock.test.mjs
import { test, beforeEach } from 'node:test'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { lockContract } from './lock-contract.mjs'
import { getLockStore, __resetStores } from '../../common/lib/storage/index.mjs'

beforeEach(() => {
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'nb-lock-')))
  delete process.env.NEIGHBORS_DIR
  delete process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND
  __resetStores()
})
lockContract(test, 'fs', () => getLockStore())
