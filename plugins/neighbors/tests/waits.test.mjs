import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeWait, readWaits, removeWait, pruneWaits, writeResolved, drainResolved, waitMet, anyWaitMet, waitsWouldWake, hasLockWait, settleWaits, sessionId, canArmHookWait, armLockWait, armReplyWait } from '../lib/waits.mjs'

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

test('waitMet：lock-free → 委托 deps.lockFree(ns, resource)', async () => {
  const w = lockWait({ resource: 'src/foo' })
  // §2.1：waitMet(wait, sid, alias, deps)——lock-free 仍按 alias，reply 类按 sid。
  assert.equal(await waitMet(w, 'sid-me', 'me', { lockFree: async (ns, r) => r === 'src/foo' }), true)
  assert.equal(await waitMet(w, 'sid-me', 'me', { lockFree: async () => false }), false)
})

test('waitMet：reply → hasReply 命中即 true', async () => {
  assert.equal(await waitMet(replyWait(), 'sid-me', 'me', { hasReply: async () => true, hasFromAfter: async () => false }), true)
})

test('waitMet：reply hasReply 未中、有 responder 且 hasFromAfter 命中 → true（透传 sid/responder/sinceId）', async () => {
  const seen = {}
  const met = await waitMet(replyWait({ responder: 'bob', sinceId: '05' }), 'sid-me', 'me', {
    hasReply: async () => false,
    hasFromAfter: async (s, f, since) => { Object.assign(seen, { s, f, since }); return true },
  })
  assert.equal(met, true)
  assert.deepEqual(seen, { s: 'sid-me', f: 'bob', since: '05' }, 'hasFromAfter 收 sid（非 alias）')
})

test('waitMet：reply 无 responder → 仅 hasReply（broadcast 期待回应无兜底，不调 hasFromAfter）', async () => {
  let called = false
  const met = await waitMet(replyWait(), 'sid-me', 'me', { hasReply: async () => false, hasFromAfter: async () => { called = true; return true } })
  assert.equal(met, false)
  assert.equal(called, false)
})

test('waitMet：未知 kind → false（不误唤醒）', async () => {
  assert.equal(await waitMet({ id: 'x', kind: 'bogus', deadline: 9e15 }, 'sid-me', 'me', {}), false)
})

// ── anyWaitMet（复合谓词核心：过期排除 + 多 wait OR） ──
test('anyWaitMet：任一未过期 wait 满足 → true', async () => {
  await writeWait('sid-A', lockWait({ id: 'lock-a', resource: 'src/a' }))
  await writeWait('sid-A', lockWait({ id: 'lock-b', resource: 'src/b' }))
  const deps = { lockFree: async (ns, r) => r === 'src/b', hasReply: async () => false, hasFromAfter: async () => false }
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

const nfDeps = { lockFree: async () => false, hasReply: async () => false, hasFromAfter: async () => false }

// ── waitsWouldWake（idle-rewake 唤醒谓词：满足 || lock-free 过期；reply 过期静默） ──
test('waitsWouldWake：lock-free 满足 → true', async () => {
  await writeWait('sid-A', lockWait({ resource: 'src/a' }))
  assert.equal(await waitsWouldWake('sid-A', 'me', { ...nfDeps, lockFree: async () => true }, 1000), true)
})

test('waitsWouldWake：lock-free 过期 → true（需提示 timeout）', async () => {
  await writeWait('sid-A', lockWait({ resource: 'src/a', deadline: 500 }))
  assert.equal(await waitsWouldWake('sid-A', 'me', nfDeps, 1000), true)
})

test('waitsWouldWake：reply 满足 → true', async () => {
  await writeWait('sid-A', replyWait({ id: 'reply-a' }))
  assert.equal(await waitsWouldWake('sid-A', 'me', { ...nfDeps, hasReply: async () => true }, 1000), true)
})

test('waitsWouldWake：reply 过期 → true（超时也唤醒，对齐 agent watcher-run 消灭 hang）', async () => {
  await writeWait('sid-A', replyWait({ id: 'reply-a', deadline: 500 }))
  assert.equal(await waitsWouldWake('sid-A', 'me', nfDeps, 1000), true)
})

// ── hasLockWait（channel 让位优先级：有未过期 lock-wait 则不让位） ──
test('hasLockWait：有未过期 lock-free wait → true', async () => {
  await writeWait('sid-A', lockWait({ resource: 'src/a' }))
  assert.equal(await hasLockWait('sid-A', 1000), true)
})

test('hasLockWait：仅 reply wait → false（reply 走 inbox/channel，不需抑制让位）', async () => {
  await writeWait('sid-A', replyWait({ id: 'reply-a' }))
  assert.equal(await hasLockWait('sid-A', 1000), false)
})

test('hasLockWait：lock-free 已过期 → false', async () => {
  await writeWait('sid-A', lockWait({ resource: 'src/a', deadline: 500 }))
  assert.equal(await hasLockWait('sid-A', 1000), false)
})

// ── settleWaits（退出收尾：写 resolved → 删 wait → 定 woke；先写标记再删保证不丢） ──
test('settleWaits：lock-free 满足 → 写 resolved(maybe-free) + 删 wait + woke', async () => {
  await writeWait('sid-A', lockWait({ id: 'lock-a', resource: 'src/a' }))
  const { woke } = await settleWaits('sid-A', 'me', { ...nfDeps, lockFree: async () => true }, 1000)
  assert.equal(woke, true)
  assert.deepEqual(await readWaits('sid-A'), [])
  assert.deepEqual(await drainResolved('sid-A'), [{ id: 'lock-a', resource: 'src/a', outcome: 'maybe-free' }])
})

test('settleWaits：lock-free 过期 → 写 resolved(timeout) + 删 + woke', async () => {
  await writeWait('sid-A', lockWait({ id: 'lock-a', resource: 'src/a', deadline: 500 }))
  const { woke } = await settleWaits('sid-A', 'me', nfDeps, 1000)
  assert.equal(woke, true)
  assert.equal((await drainResolved('sid-A'))[0].outcome, 'timeout')
  assert.deepEqual(await readWaits('sid-A'), [])
})

test('settleWaits：reply 满足 → woke + 删 wait，不写 resolved（消息自然注入）', async () => {
  await writeWait('sid-A', replyWait({ id: 'reply-a' }))
  const { woke } = await settleWaits('sid-A', 'me', { ...nfDeps, hasReply: async () => true }, 1000)
  assert.equal(woke, true)
  assert.deepEqual(await readWaits('sid-A'), [])
  assert.deepEqual(await drainResolved('sid-A'), [])
})

test('settleWaits：reply 过期 → 写 resolved(timeout) + 删 + woke（超时唤醒提示自行决定）', async () => {
  await writeWait('sid-A', replyWait({ id: 'reply-a', responder: 'bob', deadline: 500 }))
  const { woke } = await settleWaits('sid-A', 'me', nfDeps, 1000)
  assert.equal(woke, true)
  assert.deepEqual(await readWaits('sid-A'), [])
  const res = await drainResolved('sid-A')
  assert.equal(res.length, 1)
  assert.equal(res[0].outcome, 'timeout'); assert.equal(res[0].reqId, '01ABCDEFGHQ17M0K'); assert.equal(res[0].responder, 'bob')
})

test('settleWaits：未决 wait 保留，不 woke、不写标记', async () => {
  await writeWait('sid-A', lockWait({ id: 'lock-a', resource: 'src/a' }))
  const { woke } = await settleWaits('sid-A', 'me', nfDeps, 1000)
  assert.equal(woke, false)
  assert.deepEqual((await readWaits('sid-A')).map((w) => w.id), ['lock-a'])
  assert.deepEqual(await drainResolved('sid-A'), [])
})

test('settleWaits：多 wait 只收尾满足者，未决保留', async () => {
  await writeWait('sid-A', lockWait({ id: 'lock-met', resource: 'src/met' }))
  await writeWait('sid-A', lockWait({ id: 'lock-pend', resource: 'src/pend' }))
  await settleWaits('sid-A', 'me', { ...nfDeps, lockFree: async (ns, r) => r === 'src/met' }, 1000)
  assert.deepEqual((await readWaits('sid-A')).map((w) => w.id), ['lock-pend'])
  assert.deepEqual((await drainResolved('sid-A')).map((r) => r.id), ['lock-met'])
})

// ── handler 武装决策（hook 模式写 .waits；agent/sid缺/cap超 → 回退 agent 文案） ──
test('sessionId：读 CLAUDE_CODE_SESSION_ID，缺失 → null', () => {
  const prev = process.env.CLAUDE_CODE_SESSION_ID
  process.env.CLAUDE_CODE_SESSION_ID = 'sid-xyz'
  assert.equal(sessionId(), 'sid-xyz')
  delete process.env.CLAUDE_CODE_SESSION_ID
  assert.equal(sessionId(), null)
  if (prev !== undefined) process.env.CLAUDE_CODE_SESSION_ID = prev
})

test('canArmHookWait：hook 模式（默认）+ sid + 未超 cap → true', async () => {
  assert.equal(await canArmHookWait('sid-A'), true)
})

test('canArmHookWait：sid 缺失 → false', async () => {
  assert.equal(await canArmHookWait(null), false)
})

test('canArmHookWait：agent 模式 → false', async () => {
  process.env.CLAUDE_PLUGIN_OPTION_IDLE_WAKE_MODE = 'agent'
  try { assert.equal(await canArmHookWait('sid-A'), false) }
  finally { delete process.env.CLAUDE_PLUGIN_OPTION_IDLE_WAKE_MODE }
})

test('canArmHookWait：达到 cap → false', async () => {
  process.env.CLAUDE_PLUGIN_OPTION_MAX_TRANSIENT_WATCHERS = '2'
  try {
    await writeWait('sid-A', lockWait({ id: 'lock-1' }))
    await writeWait('sid-A', lockWait({ id: 'lock-2' }))
    assert.equal(await canArmHookWait('sid-A'), false)
  } finally { delete process.env.CLAUDE_PLUGIN_OPTION_MAX_TRANSIENT_WATCHERS }
})

test('armLockWait：可武装 → 写 lock-free wait + armed，deadline=now+lockWaitTimeout(默认120s)', async () => {
  const arm = await armLockWait('sid-A', { id: 'lock-x', ns: 'path', resource: 'src/a', from: 'me' }, 1000)
  assert.equal(arm.armed, true)
  assert.equal(arm.deadline, 1000 + 120 * 1000)
  const w = (await readWaits('sid-A'))[0]
  assert.deepEqual(w, { id: 'lock-x', kind: 'lock-free', ns: 'path', resource: 'src/a', deadline: 1000 + 120000, from: 'me' })
})

test('armLockWait：agent 模式 → armed=false 不写 wait', async () => {
  process.env.CLAUDE_PLUGIN_OPTION_IDLE_WAKE_MODE = 'agent'
  try {
    const arm = await armLockWait('sid-A', { id: 'lock-x', resource: 'src/a', from: 'me' }, 1000)
    assert.equal(arm.armed, false)
    assert.deepEqual(await readWaits('sid-A'), [])
  } finally { delete process.env.CLAUDE_PLUGIN_OPTION_IDLE_WAKE_MODE }
})

test('armReplyWait：点对点 → 写 reply wait 含 responder/sinceId，deadline=now+requestDefaultTimeout(默认300s)', async () => {
  const arm = await armReplyWait('sid-A', { id: 'reply-x', reqId: '01ABC', responder: 'bob', sinceId: '05' }, 1000)
  assert.equal(arm.armed, true)
  assert.equal(arm.deadline, 1000 + 300 * 1000)
  const w = (await readWaits('sid-A'))[0]
  assert.deepEqual(w, { id: 'reply-x', kind: 'reply', reqId: '01ABC', deadline: 1000 + 300000, responder: 'bob', sinceId: '05' })
})

test('armReplyWait：broadcast（无 responder）→ 不含 responder/sinceId', async () => {
  await armReplyWait('sid-A', { id: 'reply-x', reqId: '01ABC' }, 1000)
  const w = (await readWaits('sid-A'))[0]
  assert.equal(w.responder, undefined)
  assert.equal(w.sinceId, undefined)
})



