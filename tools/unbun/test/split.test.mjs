// test/split.test.mjs — 动态 helper 识别 + 按模块 wrapper 切分 app bundle。
// 判据不是「非空」（评审 M2）：helper 集合规模有界（≤5，反过匹配护栏，防把 45 个体内 memoizer
// lookalike 全认成 helper）；esm/cjs 计数落量级带（跨小版本稳、不 pin 精确数）；总模块数不因
// 误捞 body-local memoizer（其调用点 ~600 量级）而暴涨；跨区间抽样模块可 acorn 独立重解析。
import { test, expect, beforeAll } from 'bun:test'
import { extractApp } from '../lib/extract.mjs'
import { splitModules } from '../lib/split.mjs'
import { defaultBinary } from '../lib/bun-binary.mjs'
import { Parser } from 'acorn'

// app 抽取要读 257MB binary + 权威切 ~19MB，缓存到 beforeAll 免每例重跑（不改 lib 接口）。
let app
beforeAll(() => {
  app = extractApp(defaultBinary()).app
})

test('discovers exactly the two real helper families; excludes body-local lookalikes', () => {
  const { modules, helpers } = splitModules(app)
  // 正向：两族均识别到，且 helper 集合规模有界（不该把 45 个 memoizer 全认成 helper）
  expect(helpers.esm.length).toBeGreaterThan(0)
  expect(helpers.cjs.length).toBeGreaterThan(0)
  expect(helpers.esm.length + helpers.cjs.length).toBeLessThanOrEqual(5) // 反过匹配护栏
  // 计数落在量级带内（余量足、跨小版本稳；不 pin 精确数）
  const esm = modules.filter((m) => m.kind === 'esm').length
  const cjs = modules.filter((m) => m.kind === 'cjs').length
  expect(esm).toBeGreaterThan(3000); expect(esm).toBeLessThan(6000)
  expect(cjs).toBeGreaterThan(1000); expect(cjs).toBeLessThan(2500)
  // 反向：body-local memoizer（其调用点数量级 ~600）不得被当模块——总模块数不该暴涨到含它们
  expect(modules.length).toBeLessThan(esm + cjs + 200)
  // 每个模块可被 acorn 独立重解析（跨区间抽样，非只前 5）
  for (const i of [0, (modules.length >> 1), modules.length - 1]) {
    const m = modules[i]
    expect(() => Parser.parse(app.slice(m.start, m.end), { ecmaVersion: 'latest' })).not.toThrow()
  }
})
