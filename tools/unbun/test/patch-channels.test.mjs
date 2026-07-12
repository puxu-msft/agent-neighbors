// test/patch-channels.test.mjs — channels 补丁：决策函数塌缩 + 配套字节补丁（合成 fixture，无需真二进制）。
import { test, expect } from 'bun:test'
import {
  applyChannels, classifyChannels, findMatchingBrace, quickStatusChannels,
  locateDecisionBodies, locatePatchedDecisionBodies,
  locateFeatureFlagSites, locateBunSites, locateCapStripSites,
} from '../lib/patch-channels.mjs'

// 合成一个逼近真结构的决策函数体：capability 检查（保留）→ provider 检查（含 feature-message）→ register。
const DECISION =
  '{if(!c?.experimental?.["claude/channel"])return{action:"skip",kind:"capability"};' +
  'if(n6()!=="firstParty")return{action:"skip",kind:"provider",message:"channels feature is not currently available"};' +
  'return{action:"register"}}'

// 配套锚点：essential feature flag（默认关 !1）、bun bytecode 标记、cap-strip 剥离行、permissions（可选）。
const SUPPORT =
  'a("tengu_harbor",!1);' +
  '// @bun @bytecode\n' +
  'if(i6["claude/channel"]&&(!oYH()||!b$q(u8.config.pluginSource)))delete i6["claude/channel"];' +
  'b("tengu_harbor_permissions",!1);'

const CLEAN = 'HEADER;' + DECISION + SUPPORT + 'FOOTER'

test('findMatchingBrace skips strings/comments', () => {
  const t = '{a"}"/*}*/b}'
  expect(findMatchingBrace(t, 0)).toBe(t.length - 1)
})

test('locates the collapsible decision body on a clean fixture', () => {
  expect(locateDecisionBodies(CLEAN).length).toBe(1)
  expect(locatePatchedDecisionBodies(CLEAN).length).toBe(0)
  expect(locateFeatureFlagSites(Buffer.from(CLEAN, 'latin1')).length).toBe(1)
  expect(locateBunSites(Buffer.from(CLEAN, 'latin1')).length).toBe(1)
  expect(locateCapStripSites(Buffer.from(CLEAN, 'latin1')).length).toBe(1)
})

test('apply collapses the decision + flips support bytes, size unchanged', () => {
  const buf = Buffer.from(CLEAN, 'latin1')
  const { patched, edits } = applyChannels(buf)
  expect(patched.length).toBe(buf.length) // 等长
  expect(edits).toBeGreaterThanOrEqual(4) // decision + bun + feature + capstrip(+permissions)
  const text = patched.toString('latin1')
  // 决策体已塌缩：保留 capability，丢掉 feature-message/provider
  expect(text).toContain('return{action:"register"}')
  expect(text).not.toContain('channels feature is not currently available')
  // 配套字节翻转
  expect(text).toContain('"tengu_harbor",!0')
  expect(text).toContain('// @bun @source__')
  expect(text).toContain('!oYH()&&!b$q')
})

test('classify: clean → patched round-trip on the fixture', () => {
  const clean = Buffer.from(CLEAN, 'latin1')
  expect(classifyChannels(clean).status).toBe('clean')
  const { patched } = applyChannels(clean)
  expect(classifyChannels(patched).status).toBe('patched')
  expect(locatePatchedDecisionBodies(patched.toString('latin1')).length).toBe(1)
})

test('apply is idempotent (already-patched → edits 0, size stable)', () => {
  const { patched } = applyChannels(Buffer.from(CLEAN, 'latin1'))
  const { patched: again, edits } = applyChannels(patched)
  expect(edits).toBe(0)
  expect(again.equals(patched)).toBe(true)
})

test('unsupported structure → apply throws', () => {
  expect(() => applyChannels(Buffer.from('no decision fn here', 'latin1'))).toThrow()
  expect(classifyChannels(Buffer.from('nope', 'latin1')).status).toBe('unsupported')
})

test('missing essential feature flag → apply throws (fail-loud)', () => {
  const noFlag = 'HEADER;' + DECISION + '// @bun @bytecode\n' + 'FOOTER'
  expect(() => applyChannels(Buffer.from(noFlag, 'latin1'))).toThrow()
})

test('does not mutate caller buffer', () => {
  const src = Buffer.from(CLEAN, 'latin1')
  const copy = Buffer.from(src)
  applyChannels(copy)
  expect(copy.equals(src)).toBe(true)
})

test('quickStatusChannels agrees with full classify (clean/patched/unsupported)', () => {
  // 尾窗快速判级须与完整 classify 同解（这是性能路径的正确性契约）。
  const clean = Buffer.from(CLEAN, 'latin1')
  expect(quickStatusChannels(clean)).toBe('clean')
  const { patched } = applyChannels(clean)
  expect(quickStatusChannels(patched)).toBe('patched')
  expect(quickStatusChannels(Buffer.from('no decision here', 'latin1'))).toBe('unsupported')
})
