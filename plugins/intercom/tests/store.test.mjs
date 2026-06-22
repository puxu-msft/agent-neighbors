import { test } from 'node:test'
import assert from 'node:assert/strict'
import { shortRef } from '../lib/store.mjs'

test('shortRef 取末 6 位（短 id 原样，空→空串）', () => {
  assert.equal(shortRef('01HXYZABCDEF234567'), '234567')
  assert.equal(shortRef('01A'), '01A')
  assert.equal(shortRef(''), '')
  assert.equal(shortRef(null), '')
  assert.equal(shortRef(undefined), '')
})
