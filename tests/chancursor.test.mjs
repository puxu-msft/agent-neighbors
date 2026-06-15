import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readChanCursor, writeChanCursor } from '../scripts/lib/chancursor.mjs'

beforeEach(() => {
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'chancur-')))
  delete process.env.NEIGHBORS_DIR
})

test('缺省读取 → {broadcast:null, inbox:null}', () => {
  assert.deepEqual(readChanCursor('sid-A'), { broadcast: null, inbox: null })
})

test('写入/读取 round-trip', () => {
  writeChanCursor('sid-A', { broadcast: '01B', inbox: '01C' })
  assert.deepEqual(readChanCursor('sid-A'), { broadcast: '01B', inbox: '01C' })
})

test('部分字段缺省补 null', () => {
  writeChanCursor('sid-A', { broadcast: '01B' })
  assert.deepEqual(readChanCursor('sid-A'), { broadcast: '01B', inbox: null })
})

test('坏文件/未知 sid 安全降级为缺省', () => {
  assert.deepEqual(readChanCursor('unknown-sid'), { broadcast: null, inbox: null })
})
