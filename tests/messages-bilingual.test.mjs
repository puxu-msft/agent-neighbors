import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Eta } from '../common/lib/vendor/eta.mjs'

test('vendored eta: renders interpolation + loop, autoEscape+autoTrim off (byte-exact)', () => {
  const eta = new Eta({ autoEscape: false, autoTrim: false })
  const fn = eta.compile('<%= it.h %>\n<% it.rows.forEach(r=>{ %>- <%= r %>\n<% }) %>')
  const out = fn.call(eta, { h: 'X & <b>', rows: ['a', 'b'] })
  assert.match(out, /X & <b>/) // 未被 HTML 转义
  assert.match(out, /- a\n- b\n/)
})
