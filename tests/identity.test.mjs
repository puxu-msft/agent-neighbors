import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureDirs } from '../common/lib/paths.mjs'
import { generateAlias, writeSelf, readSelf, aliasForSession } from '../common/lib/identity.mjs'
import { ADJECTIVES, ANIMALS } from '../common/lib/aliases.mjs'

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
test('base 全冲突时回退到带数字后缀', () => {
  // 仅占满全部 形容词-动物 基名：随机命中的 base 已被占用，
  // 走内层 for 循环的 base-n 数字后缀分支（identity.mjs L11），而非最终穷尽回退。
  const all = []
  for (const adj of ADJECTIVES) for (const ani of ANIMALS) all.push(`${adj}-${ani}`)
  const a = generateAlias(all)
  assert.match(a, /^[a-z]+-[a-z]+-\d+$/)
  assert.ok(!all.includes(a))
})
test('base 与 -2..-99 后缀全冲突时触发穷尽回退', () => {
  // 占满全部 base 以及它们的 -2..-99 后缀，使内层 for 循环也无可用名，
  // 强制走最终穷尽回退分支（identity.mjs L12-13：形容词[0]-动物-<随机>）。
  const all = new Set()
  for (const adj of ADJECTIVES) {
    for (const ani of ANIMALS) {
      const base = `${adj}-${ani}`
      all.add(base)
      for (let n = 2; n < 100; n++) all.add(`${base}-${n}`)
    }
  }
  const a = generateAlias([...all])
  assert.match(a, /^[a-z]+-[a-z]+-\d+$/)
  assert.ok(!all.has(a))
})
test('self 往返', async () => {
  await writeSelf('s1', 'amber-fox')
  assert.equal((await readSelf('s1')).alias, 'amber-fox')
  assert.equal(await aliasForSession('s1'), 'amber-fox')
  assert.equal(await aliasForSession('nope'), null)
})
