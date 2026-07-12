// test/patch-tui.test.mjs — 目标选择策略（resolveSelectionPlan 纯决策）。TUI 交互本身（@clack）不单测，
// 只测决定「走哪条路」的纯逻辑：direct / interactive / batch / refuse。
import { test, expect } from 'bun:test'
import { resolveSelectionPlan, confirmDirectWrite } from '../lib/patch-tui.mjs'

const C3 = ['/a', '/b', '/c']

test('explicit bin → direct（无视其它）', () => {
  const p = resolveSelectionPlan({ explicit: '/x', candidates: C3, isWrite: true, isTTY: true, all: false })
  expect(p).toEqual({ mode: 'direct', targets: ['/x'] })
})

test('无候选 → refuse(no-binary)', () => {
  const p = resolveSelectionPlan({ candidates: [], isWrite: true, isTTY: true, all: false })
  expect(p.mode).toBe('refuse')
  expect(p.reason).toBe('no-binary')
})

test('单候选 → direct', () => {
  const p = resolveSelectionPlan({ candidates: ['/only'], isWrite: true, isTTY: false, all: false })
  expect(p).toEqual({ mode: 'direct', targets: ['/only'] })
})

test('--all → direct 全部（跳过菜单）', () => {
  const p = resolveSelectionPlan({ candidates: C3, isWrite: true, isTTY: true, all: true })
  expect(p).toEqual({ mode: 'direct', targets: C3 })
})

test('只读(--check)多候选 → batch（永不弹菜单）', () => {
  const p = resolveSelectionPlan({ candidates: C3, isWrite: false, isTTY: true, all: false })
  expect(p).toEqual({ mode: 'batch', targets: C3 })
  // 非 TTY 也 batch
  const p2 = resolveSelectionPlan({ candidates: C3, isWrite: false, isTTY: false, all: false })
  expect(p2.mode).toBe('batch')
})

test('破坏性写 + 多候选 + TTY + 无 --all → interactive', () => {
  const p = resolveSelectionPlan({ candidates: C3, isWrite: true, isTTY: true, all: false })
  expect(p.mode).toBe('interactive')
})

test('破坏性写 + 多候选 + 非 TTY + 无 --all → refuse(non-interactive-write)', () => {
  const p = resolveSelectionPlan({ candidates: C3, isWrite: true, isTTY: false, all: false })
  expect(p.mode).toBe('refuse')
  expect(p.reason).toBe('non-interactive-write')
})

test('confirmDirectWrite: --yes 短路放行（不触碰 TTY）', async () => {
  expect(await confirmDirectWrite({ targets: ['/a'], op: 'patch', isTTY: true, assumeYes: true })).toBe(true)
})

test('confirmDirectWrite: 非 TTY 直接放行（显式意图视为已确认）', async () => {
  expect(await confirmDirectWrite({ targets: ['/a', '/b'], op: 'revert', isTTY: false, assumeYes: false })).toBe(true)
})
