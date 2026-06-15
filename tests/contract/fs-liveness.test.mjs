// tests/contract/fs-liveness.test.mjs
import { test, beforeEach } from 'node:test'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { livenessContract } from './liveness-contract.mjs'
import { getLivenessStore, __resetStores } from '../../common/lib/storage/index.mjs'
import { writeSelf } from '../../common/lib/identity.mjs'

beforeEach(() => {
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'nb-live-')))
  delete process.env.NEIGHBORS_DIR
  delete process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND
  __resetStores()
})
livenessContract(test, 'fs', () => getLivenessStore(), (sid, alias) => writeSelf(sid, alias))
