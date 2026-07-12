// test/patch-binary.test.mjs — 文件级编排：备份 / 就地改写 / check / revert（对临时假二进制，不碰 live）。
import { test, expect, beforeEach, afterEach } from 'bun:test'
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runPatch, runPatchCheck, runRevert, backupPath, binaryVersion } from '../lib/patch-binary.mjs'

// 复用 channels/agent-model 测试用的合成锚点，拼一个「足够像」的假二进制文本。
const DECISION =
  '{if(!c?.experimental?.["claude/channel"])return{action:"skip",kind:"capability"};' +
  'if(n6()!=="firstParty")return{action:"skip",kind:"provider",message:"channels feature is not currently available"};' +
  'return{action:"register"}}'
const SUPPORT =
  'a("tengu_harbor",!1);// @bun @bytecode\n' +
  'if(i6["claude/channel"]&&(!oYH()||!b$q(u8.config.pluginSource)))delete i6["claude/channel"];'
const AGENT = 'model:E.enum(["sonnet","opus","haiku","fable"])'
const VER = 'PACKAGE_URL:"@anthropic-ai/claude-code",README_URL:"x",VERSION:"2.1.999"'
const FAKE = 'HEAD;' + VER + DECISION + SUPPORT + AGENT + 'FOOT'

let dir, bin
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'unbun-patch-'))
  bin = join(dir, 'claude')
  writeFileSync(bin, FAKE)
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))
const silent = () => {}

test('binaryVersion parses embedded version', () => {
  expect(binaryVersion(Buffer.from(FAKE))).toBe('2.1.999')
})

test('channels: patch creates .bak, rewrites in place, size unchanged', () => {
  const before = readFileSync(bin)
  const res = runPatch({ binary: bin, feature: 'channels', log: silent })
  expect(res.patched).toBe(true)
  const after = readFileSync(bin)
  expect(after.length).toBe(before.length) // 等长
  expect(existsSync(backupPath(bin))).toBe(true)
  expect(after.toString('latin1')).toContain('// @bun @source__')
})

test('channels: revert restores from .bak (whole-file)', () => {
  const orig = readFileSync(bin)
  runPatch({ binary: bin, feature: 'channels', log: silent })
  const r = runRevert({ binary: bin, feature: 'channels', log: silent })
  expect(r.reverted).toBe(true)
  expect(readFileSync(bin).equals(orig)).toBe(true)
})

test('agent-model: patch (no .bak needed) + inplace revert is lossless', () => {
  const orig = readFileSync(bin)
  const res = runPatch({ binary: bin, feature: 'agent-model', log: silent })
  expect(res.patched).toBe(true)
  expect(existsSync(backupPath(bin))).toBe(false) // requiresBackup=false
  expect(readFileSync(bin).toString('latin1')).toContain('E.string()')
  const r = runRevert({ binary: bin, feature: 'agent-model', log: silent })
  expect(r.reverted).toBe(true)
  expect(readFileSync(bin).equals(orig)).toBe(true)
})

test('patch is idempotent (second patch no-op)', () => {
  runPatch({ binary: bin, feature: 'agent-model', log: silent })
  const once = readFileSync(bin)
  const res = runPatch({ binary: bin, feature: 'agent-model', log: silent })
  expect(res.patched).toBe(false)
  expect(readFileSync(bin).equals(once)).toBe(true)
})

test('check (full) reports status + details without modifying file', () => {
  const before = readFileSync(bin)
  const out = []
  const r = runPatchCheck({ binary: bin, feature: 'channels', full: true, log: (m) => out.push(m) })
  expect(r.status).toBe('clean')
  expect(readFileSync(bin).equals(before)).toBe(true)
  expect(out.join('\n')).toContain('2.1.999')
})

test('unknown feature throws', () => {
  expect(() => runPatch({ binary: bin, feature: 'nope', log: silent })).toThrow()
})

test('C1: channels re-patches from clean .bak, not from current (mixed-state self-heal)', () => {
  runPatch({ binary: bin, feature: 'channels', log: silent })
  const firstPatched = readFileSync(bin)
  // 手动损坏 live（模拟部分损坏/被外部改动），但 .bak 仍干净 → 再打补丁应从 .bak 派生、自愈
  writeFileSync(bin, Buffer.concat([firstPatched, Buffer.from('GARBAGE')]))
  const res = runPatch({ binary: bin, feature: 'channels', log: silent })
  expect(res.patched).toBe(true)
  // 结果 = 从干净 .bak 重新塌缩，尾部 GARBAGE 已消失、size 回到基线补丁态
  expect(readFileSync(bin).equals(firstPatched)).toBe(true)
})

test('C1: stale .bak refreshed when binary updated in place (clean current != bak)', () => {
  // 先建一个 stale .bak（旧干净字节），再把 live 覆盖成「新版干净字节」
  const oldClean = readFileSync(bin)
  writeFileSync(backupPath(bin), oldClean)
  const newClean = Buffer.from(FAKE.replace('2.1.999', '2.2.000'))
  writeFileSync(bin, newClean)
  runPatch({ binary: bin, feature: 'channels', log: silent })
  // .bak 应被刷新为 newClean（而非停留在 oldClean）→ revert 回到 newClean 而非降级
  runRevert({ binary: bin, feature: 'channels', log: silent })
  expect(readFileSync(bin).equals(newClean)).toBe(true)
})

test('binaryVersion prefers overview VERSION anchor', () => {
  const buf = Buffer.from('x overview",VERSION:"2.1.207" y', 'latin1')
  expect(binaryVersion(buf)).toBe('2.1.207')
})
