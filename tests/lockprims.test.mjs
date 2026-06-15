import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { canonicalizeResource } from '../scripts/lib/paths.mjs'
import { conflict, isPrefix } from '../scripts/lib/lockoverlap.mjs'
import { createJsonExclusive, readJson } from '../scripts/lib/store.mjs'

test('canonicalizeResource：规范化', () => {
  assert.equal(canonicalizeResource('src/auth/'), 'src/auth')
  assert.equal(canonicalizeResource('./src/auth'), 'src/auth')
  assert.equal(canonicalizeResource('a/../b'), 'b')
  assert.equal(canonicalizeResource('src//auth'), 'src/auth')
  assert.equal(canonicalizeResource('src\\auth'), 'src/auth')
  assert.equal(canonicalizeResource('a/.'), 'a')
})
test('canonicalizeResource：逃逸/非法一律拒绝', () => {
  for (const bad of ['', '   ', '..', '/abs', '\\abs', 'a/../../x', '.', './', 'a b', 'x;y', 'a|b', 42]) {
    assert.throws(() => canonicalizeResource(bad), `应拒绝：${JSON.stringify(bad)}`)
  }
})
test('lockoverlap：边界感知前缀冲突', () => {
  assert.equal(conflict('src/au', 'src/auth'), false, 'src/au 不撞 src/auth')
  assert.equal(conflict('src/auth', 'src/auth/login'), true, '父子冲突')
  assert.equal(conflict('src/auth', 'src/auth'), true, '相等冲突')
  assert.equal(conflict('src', 'srcx'), false)
  assert.equal(conflict('a', 'a/b/c'), true)
  assert.equal(conflict('x/y', 'x/z'), false)
  assert.equal(isPrefix(['a'], ['a', 'b']), true)
  assert.equal(isPrefix(['a', 'b'], ['a']), false)
})
test('createJsonExclusive：首建成功、再建 EEXIST 返 false 不覆盖', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lk-'))
  const f = join(dir, 'a.json')
  assert.equal(createJsonExclusive(f, { v: 1 }), true)
  assert.equal(createJsonExclusive(f, { v: 2 }), false)
  assert.deepEqual(readJson(f), { v: 1 })
  rmSync(dir, { recursive: true, force: true })
})
