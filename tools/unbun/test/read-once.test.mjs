// test/read-once.test.mjs — 证明 E1 优化「每命令只读一次二进制」（消除 parseModuleGraph 的隐藏重复读）。
//
// 改前：extractApp / computeLayout / runAssets 都是 readBinary(bin) 一次 + parseModuleGraph(bin) 又
// readBinary 一次 = 每命令双读整块二进制（活 claude 257MB）。改后：readBinary 一次、把 {buf,sections}
// 透传给 parseModuleGraph(bin, preRead) → 只读一遍。
//
// 两路判别式（都非空、都 revert-to-red 可红）：
//   ① fs 计数：spyOn(node:fs, readFileSync) 数以 bin 为第一参的读，断言 extractApp/computeLayout/
//      runAssets 各只触发 1 次（改前 2 次）。spyOn 确实拦得住 bun-binary.mjs 的解构 import（已实测）。
//   ② preRead 诚实性：parseModuleGraph(不存在的 bin, 合法 preRead) 必须用 preRead 解出 blobs 而**不
//      重读 bin**；若忽略 preRead 去读不存在路径 → ENOENT 抛（改前无 preRead 参必抛 = RED）。
import { test, expect, beforeAll, spyOn } from 'bun:test'
import * as fs from 'node:fs'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readBinary } from '../lib/bun-binary.mjs'
import { parseModuleGraph } from '../lib/module-graph.mjs'
import { extractApp } from '../lib/extract.mjs'
import { computeLayout } from '../lib/layout.mjs'
import { runAssets } from '../cli.mjs'
import { buildFixture } from './fixtures/build-fixture.mjs'

const tmp = (p) => mkdtempSync(join(tmpdir(), p))

let mini // 真 bun --compile SFX（临时目录、即时构建）
beforeAll(() => {
  mini = buildFixture({ outDir: tmp('unbun-readonce-build-') }).miniPath
})

// 计数辅助：spy fs.readFileSync，只数「以 path 为第一参」的读（滤掉 buildFixture / esbuild 等无关读）。
// spy 只覆盖 fn() 执行期，事后 restore。
function countReadsOf(path, fn) {
  const spy = spyOn(fs, 'readFileSync')
  try {
    fn()
    return spy.mock.calls.filter((c) => c[0] === path).length
  } finally {
    spy.mockRestore()
  }
}

test('extractApp reads the binary exactly once (no hidden parseModuleGraph re-read)', () => {
  expect(countReadsOf(mini, () => extractApp(mini))).toBe(1)
})

test('computeLayout reads the binary exactly once', () => {
  expect(countReadsOf(mini, () => computeLayout(mini))).toBe(1)
})

test('runAssets reads the binary exactly once', () => {
  const outdir = tmp('unbun-readonce-assets-')
  expect(countReadsOf(mini, () => runAssets({ bin: mini, outdir }))).toBe(1)
})

// 判别式：parseModuleGraph(bin, preRead) 必须诚实用 preRead 且**不重读 bin**。传不存在的 bin 路径 +
// 合法 preRead：诚实 → 成功解出 blobs；忽略 preRead 重读 bin → ENOENT。改前（无 preRead 参）必抛 = RED。
test('parseModuleGraph honors preRead and does not re-read bin', () => {
  const pre = readBinary(mini)
  const { blobs } = parseModuleGraph('/no/such/unbun-bin-does-not-exist', pre)
  expect(blobs.length).toBeGreaterThan(0)
})

// 回归：单参调用（无 preRead）照旧自读；传 preRead 路径与单参结果逐字段一致（透传不改解码）。
test('parseModuleGraph single-arg unchanged; preRead path equivalent', () => {
  const a = parseModuleGraph(mini)
  const b = parseModuleGraph(mini, readBinary(mini))
  expect(b.trailerOffset).toBe(a.trailerOffset)
  expect(b.entryPointId).toBe(a.entryPointId)
  expect(b.blobs).toEqual(a.blobs)
})
