import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { ENTRIES, buildOne } from '../scripts/build-bundle.mjs'

for (const e of ENTRIES) {
  test(`提交的 bundle 与源码一致：${e.out}（若失败请运行 npm run build 并提交）`, async () => {
    const result = await buildOne(e.in, { write: false })
    const fresh = result.outputFiles[0].text
    const committed = readFileSync(e.out, 'utf8')
    assert.equal(committed, fresh)
  })
}
