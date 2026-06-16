import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeWait, readWaits, removeWait, pruneWaits, writeResolved, drainResolved, waitMet, anyWaitMet } from '../common/lib/waits.mjs'

beforeEach(() => {
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'waits-')))
  delete process.env.NEIGHBORS_DIR
})

const lockWait = (over = {}) => ({ id: 'lock-abc123def456', kind: 'lock-free', resource: 'src/foo', deadline: 9999999999999, from: 'golden-puma', ...over })

// ── 存储 round-trip ──
test('写入/读取 round-trip：单个 lock-free wait', async () => {
  const w = lockWait()
  await writeWait('sid-A', w)
  const got = await readWaits('sid-A')
  assert.equal(got.length, 1)
  assert.deepEqual(got[0], w)
})

test('未知 sid / 空目录 → 空数组（绝不抛）', async () => {
  assert.deepEqual(await readWaits('never-armed'), [])
})

test('同 id 覆盖（幂等重武装）：deadline 刷新而非追加', async () => {
  await writeWait('sid-A', lockWait({ deadline: 1000 }))
  await writeWait('sid-A', lockWait({ deadline: 5000 }))
  const got = await readWaits('sid-A')
  assert.equal(got.length, 1)
  assert.equal(got[0].deadline, 5000)
})

// ── removeWait ──
test('removeWait 仅删指定 id，其余保留；删不存在静默', async () => {
  await writeWait('sid-A', lockWait({ id: 'lock-aaa' }))
  await writeWait('sid-A', lockWait({ id: 'lock-bbb' }))
  await removeWait('sid-A', 'lock-aaa')
  assert.deepEqual((await readWaits('sid-A')).map((w) => w.id), ['lock-bbb'])
  await removeWait('sid-A', 'lock-nonexist') // 不抛
})

// ── pruneWaits ──
test('pruneWaits 删 deadline<=now 的过期项，返回被删 id，保留未过期', async () => {
  await writeWait('sid-A', lockWait({ id: 'lock-old', deadline: 1000 }))
  await writeWait('sid-A', lockWait({ id: 'lock-now', deadline: 5000 }))
  await writeWait('sid-A', lockWait({ id: 'lock-new', deadline: 9999999999999 }))
  const removed = await pruneWaits('sid-A', 5000)
  assert.deepEqual(removed.sort(), ['lock-now', 'lock-old'], 'deadline<=now 含等于边界')
  assert.deepEqual((await readWaits('sid-A')).map((w) => w.id), ['lock-new'])
})

// ── resolved 标记（lock-free 唤醒呈现） ──
test('writeResolved/drainResolved：写标记，drain 读后删（仅一次）', async () => {
  await writeResolved('sid-A', 'lock-aaa', { resource: 'src/foo', outcome: 'maybe-free' })
  await writeResolved('sid-A', 'lock-bbb', { resource: 'src/bar', outcome: 'timeout' })
  const drained = await drainResolved('sid-A')
  assert.equal(drained.length, 2)
  assert.deepEqual(drained.find((r) => r.id === 'lock-aaa'), { id: 'lock-aaa', resource: 'src/foo', outcome: 'maybe-free' })
  assert.deepEqual(await drainResolved('sid-A'), [], '已排空')
})

test('drainResolved 不串 wait 记录（.resolved 与 wait 同会话目录互不污染）', async () => {
  await writeWait('sid-A', lockWait({ id: 'lock-w' }))
  await writeResolved('sid-A', 'lock-r', { resource: 'src/x', outcome: 'timeout' })
  assert.deepEqual((await drainResolved('sid-A')).map((r) => r.id), ['lock-r'])
  assert.deepEqual((await readWaits('sid-A')).map((w) => w.id), ['lock-w'], 'wait 不被 drain 误删')
})

// ── 穿越守卫 ──
test('穿越守卫：非法 wait id 拒绝', async () => {
  await assert.rejects(() => writeWait('sid-A', lockWait({ id: '../evil' })), /非法 wait id/)
})

test('穿越守卫：非法 sid 拒绝', async () => {
  await assert.rejects(() => writeWait('../evil', lockWait()), /非法 session_id/)
})

// ── waitMet（注入式判定，便于单测、解耦 locks/deliver） ──
const replyWait = (over = {}) => ({ id: 'reply-Q17M0K', kind: 'reply', reqId: '01ABCDEFGHQ17M0K', deadline: 9999999999999, ...over })

test('waitMet：lock-free → 委托 deps.lockFree(resource)', async () => {
  const w = lockWait({ resource: 'src/foo' })
  assert.equal(await waitMet(w, 'me', { lockFree: async (r) => r === 'src/foo' }), true)
  assert.equal(await waitMet(w, 'me', { lockFree: async () => false }), false)
})

test('waitMet：reply → hasReply 命中即 true', async () => {
  assert.equal(await waitMet(replyWait(), 'me', { hasReply: async () => true, hasFromAfter: async () => false }), true)
})

test('waitMet：reply hasReply 未中、有 responder 且 hasFromAfter 命中 → true（透传 alias/responder/sinceId）', async () => {
  const seen = {}
  const met = await waitMet(replyWait({ responder: 'bob', sinceId: '05' }), 'me', {
    hasReply: async () => false,
    hasFromAfter: async (a, f, s) => { Object.assign(seen, { a, f, s }); return true },
  })
  assert.equal(met, true)
  assert.deepEqual(seen, { a: 'me', f: 'bob', s: '05' })
})

test('waitMet：reply 无 responder → 仅 hasReply（broadcast 期待回应无兜底，不调 hasFromAfter）', async () => {
  let called = false
  const met = await waitMet(replyWait(), 'me', { hasReply: async () => false, hasFromAfter: async () => { called = true; return true } })
  assert.equal(met, false)
  assert.equal(called, false)
})

test('waitMet：未知 kind → false（不误唤醒）', async () => {
  assert.equal(await waitMet({ id: 'x', kind: 'bogus', deadline: 9e15 }, 'me', {}), false)
})

// ── anyWaitMet（复合谓词核心：过期排除 + 多 wait OR） ──
test('anyWaitMet：任一未过期 wait 满足 → true', async () => {
  await writeWait('sid-A', lockWait({ id: 'lock-a', resource: 'src/a' }))
  await writeWait('sid-A', lockWait({ id: 'lock-b', resource: 'src/b' }))
  const deps = { lockFree: async (r) => r === 'src/b', hasReply: async () => false, hasFromAfter: async () => false }
  assert.equal(await anyWaitMet('sid-A', 'me', deps, 1000), true)
})

test('anyWaitMet：已过期(deadline<=now)的 wait 即使满足也不计（防永久唤醒）', async () => {
  await writeWait('sid-A', lockWait({ id: 'lock-old', resource: 'src/a', deadline: 500 }))
  const deps = { lockFree: async () => true, hasReply: async () => false, hasFromAfter: async () => false }
  assert.equal(await anyWaitMet('sid-A', 'me', deps, 1000), false)
})

test('anyWaitMet：无 wait → false', async () => {
  assert.equal(await anyWaitMet('sid-A', 'me', {}, 1000), false)
})

