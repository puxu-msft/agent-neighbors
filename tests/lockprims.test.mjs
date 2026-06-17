import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { canonicalizeResource, canonicalizeTarget } from '../common/lib/paths.mjs'
import { conflict, isPrefix } from '../common/lib/lockoverlap.mjs'
import { createJsonExclusive, readJson } from '../common/lib/store.mjs'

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
test('canonicalizeTarget：op/path 二选一 → {ns,canonical}', () => {
  assert.deepEqual(canonicalizeTarget({ path: 'src/auth/' }), { ns: 'path', canonical: 'src/auth' })
  assert.deepEqual(canonicalizeTarget({ op: 'deploy' }), { ns: 'op', canonical: 'deploy' })
  assert.throws(() => canonicalizeTarget({}), '都不填应拒绝')
  assert.throws(() => canonicalizeTarget({ op: 'x', path: 'y' }), '双填应拒绝')
  assert.throws(() => canonicalizeTarget({ op: '' }), '空串应拒绝')
  assert.throws(() => canonicalizeTarget({ op: 'a/b' }), 'op 禁 /')
  assert.throws(() => canonicalizeTarget({ op: 'a:b' }), 'op 禁 :')
})
test('lockoverlap：path 命名空间边界感知前缀冲突', () => {
  const P = (canonical) => ({ ns: 'path', canonical })
  assert.equal(conflict(P('src/au'), P('src/auth')), false, 'src/au 不撞 src/auth')
  assert.equal(conflict(P('src/auth'), P('src/auth/login')), true, '父子冲突')
  assert.equal(conflict(P('src/auth'), P('src/auth')), true, '相等冲突')
  assert.equal(conflict(P('src'), P('srcx')), false)
  assert.equal(conflict(P('a'), P('a/b/c')), true)
  assert.equal(conflict(P('x/y'), P('x/z')), false)
  assert.equal(isPrefix(['a'], ['a', 'b']), true)
  assert.equal(isPrefix(['a', 'b'], ['a']), false)
})
test('lockoverlap：op 命名空间仅精确名冲突（无级联）', () => {
  const O = (canonical) => ({ ns: 'op', canonical })
  assert.equal(conflict(O('deploy'), O('deploy')), true, '同名冲突')
  assert.equal(conflict(O('deploy'), O('deploy2')), false, '异名不冲突')
  assert.equal(conflict(O('a'), O('a.b')), false, 'op 无前缀级联')
})
test('lockoverlap：跨命名空间永不冲突', () => {
  assert.equal(conflict({ ns: 'op', canonical: 'src/auth' }, { ns: 'path', canonical: 'src/auth' }), false)
  assert.equal(conflict({ ns: 'path', canonical: 'deploy' }, { ns: 'op', canonical: 'deploy' }), false)
})
test('lockoverlap：ns 缺省（旧记录无 ns 字段）视作 path', () => {
  assert.equal(conflict({ canonical: 'src/auth' }, { ns: 'path', canonical: 'src/auth/x' }), true, '旧锁默认 path → 与新 path 锁正常冲突')
  assert.equal(conflict({ canonical: 'src/auth' }, { canonical: 'src/auth' }), true)
  assert.equal(conflict({ canonical: 'src/auth' }, { ns: 'op', canonical: 'src/auth' }), false, '旧锁(path) 与 op 锁不冲突')
})
test('createJsonExclusive：首建成功、再建 EEXIST 返 false 不覆盖', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lk-'))
  const f = join(dir, 'a.json')
  assert.equal(createJsonExclusive(f, { v: 1 }), true)
  assert.equal(createJsonExclusive(f, { v: 2 }), false)
  assert.deepEqual(readJson(f), { v: 1 })
  rmSync(dir, { recursive: true, force: true })
})
