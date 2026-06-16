import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Eta } from '../common/lib/vendor/eta.mjs'
import { lang } from '../common/lib/config.mjs'

const LANG_KEY = 'CLAUDE_PLUGIN_OPTION_LANG'
function withLang(value, fn) {
  const orig = process.env[LANG_KEY]
  try {
    if (value === undefined) delete process.env[LANG_KEY]
    else process.env[LANG_KEY] = value
    return fn()
  } finally {
    if (orig === undefined) delete process.env[LANG_KEY]
    else process.env[LANG_KEY] = orig
  }
}

test('lang(): en when option=en (case-insensitive), else zh', () => {
  withLang(undefined, () => assert.equal(lang(), 'zh'))
  withLang('en', () => assert.equal(lang(), 'en'))
  withLang('EN', () => assert.equal(lang(), 'en'))
  withLang('fr', () => assert.equal(lang(), 'zh'))
})

test('vendored eta: renders interpolation + loop, autoEscape+autoTrim off (byte-exact)', () => {
  const eta = new Eta({ autoEscape: false, autoTrim: false })
  const fn = eta.compile('<%= it.h %>\n<% it.rows.forEach(r=>{ %>- <%= r %>\n<% }) %>')
  const out = fn.call(eta, { h: 'X & <b>', rows: ['a', 'b'] })
  assert.match(out, /X & <b>/) // 未被 HTML 转义
  assert.match(out, /- a\n- b\n/)
})
