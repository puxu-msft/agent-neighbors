import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { ensureDirs, broadcastDir } from '../scripts/lib/paths.mjs'
import { listMessages } from '../scripts/lib/store.mjs'

let dir
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  process.env.NEIGHBORS_PROJECT_DIR = dir; delete process.env.NEIGHBORS_DIR
  ensureDirs()
})
test('5 进程各写 50 条，共 250 文件无丢失无半写', async () => {
  const worker = join(dir, 'worker.mjs')
  writeFileSync(worker, `
import { writeMessage } from '${join(process.cwd(), 'scripts/lib/store.mjs')}'
import { broadcastDir, broadcastTmpDir } from '${join(process.cwd(), 'scripts/lib/paths.mjs')}'
import { ulid } from '${join(process.cwd(), 'scripts/lib/ulid.mjs')}'
const from = process.argv[2], n = Number(process.argv[3])
for (let i = 0; i < n; i++) writeMessage(broadcastDir(), broadcastTmpDir(), { id: ulid(), from, to: 'broadcast', body: 'x'.repeat(2000) })
`)
  function runWorker(p) {
    return new Promise((resolve, reject) => {
      const c = spawn('node', [worker, p, '50'], {
        env: { ...process.env, NEIGHBORS_PROJECT_DIR: dir, NEIGHBORS_DIR: '' },
        stdio: 'ignore',
      })
      c.on('exit', (code) => (code === 0 ? resolve() : reject(new Error('worker ' + p + ' exit ' + code))))
      c.on('error', reject)
    })
  }
  // 全部 spawn 在任何 await 完成前发生 → 真正并发争用 broadcast/
  await Promise.all(['p1', 'p2', 'p3', 'p4', 'p5'].map(runWorker))
  const rows = listMessages(broadcastDir())
  assert.equal(rows.length, 250)
  assert.equal(new Set(rows.map((r) => r.id)).size, 250)
})
