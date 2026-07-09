// lib/split.mjs — 把 app bundle 按模块 wrapper 切成 per-module 数组。
//
// Bun `--compile` 的入口 bundle 是一个 `@bun-cjs` 外层 IIFE，体内顶层用两族 minify 后的 helper
// 把每个原始模块包成懒初始化 wrapper（FINDINGS-phase0.md P0-c）：
//   - `__esm`（ESM 懒初始化，零参 thunk）：`var X=<esmHelper>(()=>…)`
//   - `__commonJS`（双参回调）：       `var X=<cjsHelper>((exports,module)=>…)`
// helper 局部名由 minifier 分配、**跨版本必漂移**（205 是 b/K、191 是 E/Q），绝不硬编码。
//
// 识别地基（评审 M2：naive「arrow 返回 arrow」签名会误捞 ~45 个模块体内 memoizer lookalike，
// 如 ve）：真族 helper 在**外层 body 顶层**以 `var X=name(单个 callback)` 形式**高频**出现
// （实测量级 esm≈4277、cjs≈1583）；lookalike 从不在外层顶层作 `var X=name(...)`（只在模块体内
// 被调）。故先统计外层顶层 `var X=<Ident>(<单参 cb>)` 的 callee 频率，取频率显著（≥50）者为候选
// helper，再按 callback 参数数二分：零参 thunk `()=>…`→esm、含参 `(exports[,module])=>…`→cjs。
// 低频 lookalike 因不满足「外层顶层高频」而天然排除。
import { Parser } from 'acorn'

const FREQ_THRESHOLD = 50 // 候选 helper 的外层顶层调用频率下限（真族数千，lookalike 远低于此）

export function splitModules(app) {
  const ast = Parser.parse(app, { ecmaVersion: 'latest', ranges: true })
  const outer = findOuterIife(ast)
  const body = outer.body.body // 外层函数体的顶层语句
  const helpers = discoverHelpers(body) // { esm:Set<string>, cjs:Set<string> }
  const modules = []
  let seq = 0
  for (const stmt of body) {
    if (stmt.type !== 'VariableDeclaration') continue
    for (const d of stmt.declarations) {
      const call = d.init
      if (call?.type !== 'CallExpression' || call.callee.type !== 'Identifier') continue
      const name = call.callee.name
      const kind = helpers.esm.has(name) ? 'esm' : helpers.cjs.has(name) ? 'cjs' : null
      if (!kind) continue // 've' 等体内 memoizer lookalike 自动排除
      modules.push({ seq: seq++, handle: d.id.name, kind, start: d.start, end: d.end })
    }
  }
  return { modules, helpers: { esm: [...helpers.esm], cjs: [...helpers.cjs] } }
}

// 外层 IIFE：program 顶层的 `@bun-cjs` 模块 wrapper —— 一个 params 以 `exports` 打头的
// FunctionExpression（`(function(exports,require,module,__filename,__dirname){…})`）。
// 它可能被解析为裸表达式语句、或包在 CallExpression 里（loader 立即调用），两种都下钻。
function findOuterIife(ast) {
  for (const stmt of ast.body) {
    if (stmt.type !== 'ExpressionStatement') continue
    const fn = unwrapToFunction(stmt.expression)
    if (fn && fn.params[0]?.type === 'Identifier' && fn.params[0].name === 'exports') return fn
  }
  throw new Error('splitModules: no outer @bun-cjs (function(exports,…){…}) IIFE found')
}

// 剥到底层 FunctionExpression：直接的、或 CallExpression 的 callee（IIFE 调用形态）。
function unwrapToFunction(node) {
  if (!node) return null
  if (node.type === 'FunctionExpression') return node
  if (node.type === 'CallExpression') return unwrapToFunction(node.callee)
  return null
}

// 统计外层 body 顶层 `var X=<Ident>(<单个 callback>)` 的 callee 频率与其 callback 参数数，
// 取频率 ≥ FREQ_THRESHOLD 者为候选 helper，按 callback 参数数二分为 esm（零参）/ cjs（含参）。
function discoverHelpers(body) {
  const stats = new Map() // name -> { count, zero, nonzero }
  for (const stmt of body) {
    if (stmt.type !== 'VariableDeclaration') continue
    for (const d of stmt.declarations) {
      const call = d.init
      if (call?.type !== 'CallExpression' || call.callee.type !== 'Identifier') continue
      if (call.arguments.length !== 1) continue // 真族恒单参 callback
      const cb = call.arguments[0]
      if (cb.type !== 'ArrowFunctionExpression' && cb.type !== 'FunctionExpression') continue
      const name = call.callee.name
      const s = stats.get(name) ?? { count: 0, zero: 0, nonzero: 0 }
      s.count++
      if (cb.params.length === 0) s.zero++
      else s.nonzero++
      stats.set(name, s)
    }
  }
  const esm = new Set()
  const cjs = new Set()
  for (const [name, s] of stats) {
    if (s.count < FREQ_THRESHOLD) continue // 低频 lookalike 排除
    if (s.zero >= s.nonzero) esm.add(name) // 零参 thunk 占多数 → __esm
    else cjs.add(name) // 含参回调 → __commonJS
  }
  if (!esm.size || !cjs.size) {
    throw new Error(`splitModules: helper discovery incomplete (esm=${esm.size}, cjs=${cjs.size})`)
  }
  return { esm, cjs }
}
