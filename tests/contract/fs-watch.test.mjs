// tests/contract/fs-watch.test.mjs
import { test, beforeEach } from 'node:test'
import { mkdtempSync, realpathSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { watchContract } from './watch-contract.mjs'
import { getWatchPort, __resetStores } from '../../common/lib/storage/index.mjs'

let base
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'nb-watch-')))
  process.env.NEIGHBORS_PROJECT_DIR = base
  delete process.env.NEIGHBORS_DIR
  delete process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND
  __resetStores()
})
watchContract(
  test, 'fs', () => getWatchPort(),
  () => { const d = join(base, 'wd'); mkdirSync(d, { recursive: true }); return d },
  (dir) => writeFileSync(join(dir, `f-${Date.now()}.json`), '{}'),
)
