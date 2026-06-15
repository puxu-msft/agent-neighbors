// tests/contract/fs-kv.test.mjs
import { test, beforeEach } from 'node:test'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { kvContract } from './kv-contract.mjs'
import { getKvStore, __resetStores } from '../../common/lib/storage/index.mjs'

beforeEach(() => {
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'nb-kv-')))
  delete process.env.NEIGHBORS_DIR
  delete process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND
  __resetStores()
})
kvContract(test, 'fs', () => getKvStore())
