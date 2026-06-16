import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeSelf, readSelf } from '../common/lib/identity.mjs'
import { selfFile } from '../common/lib/paths.mjs'
import { atomicWriteJson } from '../common/lib/store.mjs'
import { beat, aliveState } from '../common/lib/heartbeat.mjs'
import { registerActive, registerRaw } from './helpers.mjs'

beforeEach(() => {
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  process.env.CLAUDE_CONFIG_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-')))
  delete process.env.NEIGHBORS_DIR
})

test('writeSelf（register）原子播种身份 + beat_ts；beat 刷新保留身份', async () => {
  await writeSelf('s1', 'amber-fox')
  const a = await readSelf('s1')
  assert.equal(a.alias, 'amber-fox'); assert.ok(a.beat_ts, 'register 原子建 beat_ts（无 seed-then-crash 窗口）'); assert.equal(a.state, 'active')
  await beat('s1', 'waiting')
  const b = await readSelf('s1')
  assert.equal(b.alias, 'amber-fox'); assert.equal(b.session_id, 's1')
  assert.equal(b.state, 'waiting'); assert.ok(b.beat_ts, 'beat 刷新 beat_ts')
})

test('beat：.self 不存在则 no-op（不创建）', async () => {
  await beat('ghost', 'active')
  assert.equal(await readSelf('ghost'), null)
})

test('aliveState：活 + beat 新鲜 → ENGAGED', async () => {
  await registerActive('amber-fox', 's1')
  assert.equal(await aliveState('amber-fox'), 'ENGAGED')
})

test('aliveState：pid 活但 beat 陈旧 → AMBIGUOUS', async () => {
  await registerActive('amber-fox', 's1')
  const self = await readSelf('s1')
  atomicWriteJson(selfFile('s1'), { ...self, beat_ts: new Date(Date.now() - 3600_000).toISOString() })
  assert.equal(await aliveState('amber-fox'), 'AMBIGUOUS')
})

test('aliveState：无存活会话持此别名 → DEAD', async () => {
  await writeSelf('s1', 'amber-fox')
  registerRaw('s1', process.env.NEIGHBORS_PROJECT_DIR, 2 ** 30) // 几乎不可能存在的 pid
  assert.equal(await aliveState('amber-fox'), 'DEAD')
})
