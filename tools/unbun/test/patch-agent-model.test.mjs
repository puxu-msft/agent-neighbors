// test/patch-agent-model.test.mjs — agent-model 等长枚举补丁纯字节正确性 + 可逆性。
import { test, expect } from 'bun:test'
import {
  applyAgentModel, revertAgentModel, classifyAgentModel,
  locateEnumSites, locatePatchedSites, AGENT_MODEL_CORE, AGENT_MODEL_REPLACE,
} from '../lib/patch-agent-model.mjs'

const CLEAN = 'model:E.enum(["sonnet","opus","haiku","fable"])'

test('replacement is equal-length to the enum core', () => {
  expect(AGENT_MODEL_REPLACE.length).toBe(AGENT_MODEL_CORE.length)
  expect(AGENT_MODEL_REPLACE.toString('latin1')).toContain('E.string()')
})

test('apply rewrites enum → string, size unchanged, idempotent', () => {
  const buf = Buffer.from('XX' + CLEAN + 'YY', 'latin1')
  const { patched, edits } = applyAgentModel(buf)
  expect(edits).toBe(1)
  expect(patched.length).toBe(buf.length)
  expect(classifyAgentModel(patched).status).toBe('patched')
  // 幂等：再打一次 edits=0
  expect(applyAgentModel(patched).edits).toBe(0)
})

test('multi-site apply patches every occurrence', () => {
  const buf = Buffer.from(CLEAN + '....' + CLEAN, 'latin1')
  const { patched, edits } = applyAgentModel(buf)
  expect(edits).toBe(2)
  expect(locateEnumSites(patched).length).toBe(0)
  expect(locatePatchedSites(patched).length).toBe(2)
})

test('revert restores original bytes exactly (lossless)', () => {
  const orig = Buffer.from('head' + CLEAN + 'tail', 'latin1')
  const { patched } = applyAgentModel(orig)
  const { patched: back, reverted } = revertAgentModel(patched)
  expect(reverted).toBe(1)
  expect(back.equals(orig)).toBe(true)
})

test('no anchor → apply throws, classify unsupported', () => {
  const buf = Buffer.from('nothing here', 'latin1')
  expect(() => applyAgentModel(buf)).toThrow()
  expect(classifyAgentModel(buf).status).toBe('unsupported')
})

test('does not mutate caller buffer', () => {
  const src = Buffer.from(CLEAN, 'latin1')
  const copy = Buffer.from(src)
  applyAgentModel(copy)
  expect(copy.equals(src)).toBe(true)
})
