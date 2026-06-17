import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Eta } from '../common/lib/vendor/eta.mjs'
import { lang } from '../common/lib/config.mjs'

const LANG_KEY = 'CLAUDE_PLUGIN_OPTION_LANG'
function withLang(value, fn) {
  const orig = process.env[LANG_KEY]
  try {
    if (value === undefined) delete process.env[LANG_KEY]
    else process.env[LANG_KEY] = value
    return fn()
  } finally {
    if (orig === undefined) delete process.env[LANG_KEY]
    else process.env[LANG_KEY] = orig
  }
}

test('lang(): en when option=en (case-insensitive), else zh', () => {
  withLang(undefined, () => assert.equal(lang(), 'zh'))
  withLang('en', () => assert.equal(lang(), 'en'))
  withLang('EN', () => assert.equal(lang(), 'en'))
  withLang('fr', () => assert.equal(lang(), 'zh'))
})

// ════════ Task 3: core mechanism ════════
import { L, compilePair } from '../common/lib/messages.mjs'

test('L(): picks en when lang=en and en present; falls back to zh', () => {
  withLang('en', () => {
    assert.equal(L({ zh: '中', en: 'EN' }), 'EN')
    assert.equal(L({ zh: '中' }), '中') // en 缺失 → zh
    assert.equal(L({ zh: '中', en: null }), '中') // en=null → zh
  })
  withLang(undefined, () => assert.equal(L({ zh: '中', en: 'EN' }), '中'))
})

test('compilePair(): en absent reuses zh compiled fn, never compile(undefined)', () => {
  let p
  assert.doesNotThrow(() => { p = compilePair({ zh: '<%= it.x %>' }) }) // 无 en 不崩(C1)
  assert.equal(p.zh, p.en) // 同一编译函数
})

// ════════ Task 4/5: accessors + simple functions ════════
import {
  noNeighbors, descList, broadcastLabel, deliveryReminder,
  descSend, descStatus, descQuery, descLock,
  sentBroadcast, sentP2p, lockHeld, lockNotYours, lockFreeNextStep, messageTooLong,
} from '../common/lib/messages.mjs'

test('static string accessors: zh default, return non-empty strings', () => {
  for (const f of [noNeighbors, descList, broadcastLabel, deliveryReminder]) {
    assert.equal(typeof f, 'function')
    assert.equal(typeof f(), 'string')
    assert.ok(f().length > 0) // 只验"有内容"，不钉措辞——文本须能自由改
  }
})

test('structured tool descriptions: summary + per-param describes (all non-empty), keys match schema fields', () => {
  const cases = [
    [descSend, ['to', 'body', 'reply_to', 'expects_reply', 'wake']],
    [descStatus, ['text']],
    [descQuery, ['channel', 'as', 'sender', 'unanswered', 'contains', 'before', 'after', 'offset', 'limit']],
    [descLock, ['action', 'op', 'path', 'wait', 'ttl_s', 'note', 'notify', 'to']],
  ]
  for (const [f, params] of cases) {
    const d = f()
    assert.equal(typeof d.summary, 'string'); assert.ok(d.summary.length > 0) // tool 描述非空
    assert.deepEqual(Object.keys(d.params).sort(), [...params].sort()) // 参数键覆盖且仅这些（与 inputSchema 对齐）
    for (const p of params) { assert.equal(typeof d.params[p], 'string'); assert.ok(d.params[p].length > 0) } // 每参描述非空
  }
})

test('simple functions: destructured params, vars wired, branch differs', () => {
  assert.match(sentBroadcast({ from: 'me', id: '7' }), /me/) // from/id 接线
  assert.match(sentBroadcast({ from: 'me', id: '7' }), /7/)
  const a = sentP2p({ from: 'me', to: 'you', id: '42', expects_reply: true })
  const b = sentP2p({ from: 'me', to: 'you', id: '42', expects_reply: false })
  assert.notEqual(a, b) // expects_reply 分支可辨（不钉具体措辞）
  for (const s of [a, b]) { assert.match(s, /me/); assert.match(s, /you/); assert.match(s, /42/) }
  assert.match(lockHeld({ resource: 'rr', from: 'me', reentrant: true }), /rr/) // resource 接线
  const lny = lockNotYours({ resource: 'rr', holder: 'hh', from: 'me' })
  for (const v of ['rr', 'hh', 'me']) assert.ok(lny.includes(v)) // 三变量接线
  assert.match(lockFreeNextStep({ why: 'timeout', resource: 'rr', ns: 'path', alias: 'me' }), /lock\(action="acquire", path="rr"\)/) // re-acquire 命令是功能契约（非装饰措辞）
  assert.match(messageTooLong({ len: 9, max: 5 }), /9/) // 数值接线
  assert.match(messageTooLong({ len: 9, max: 5 }), /5/)
})

// ════════ Eta 装配块：结构性断言（合成输入，不钉中文措辞——文本自由可改） ════════
import { listBlock, queryBlock, lockListBlock, deliverBatch, lockProgressInjection, personaBlock } from '../common/lib/messages.mjs'

test('listBlock: structure — anchor head + one line per row, optional label, null-text placeholder', () => {
  const out = listBlock({ anchor: 'A|', rows: [{ alias: 'aa', text: 't1', label: '5m' }, { alias: 'bb', text: null, label: null }] })
  const lines = out.split('\n')
  assert.equal(lines.length, 3) // 头 + 每邻居一行（验换行装配，不验头文案）
  assert.ok(lines[0].startsWith('A|')) // anchor 前缀在
  for (const v of ['aa', 't1', '5m']) assert.ok(lines[1].includes(v)) // 行1 字段接线
  assert.ok(lines[2].includes('bb'))
  assert.ok(!lines[2].includes('5m')) // label 缺省 → 不带 label
  assert.ok(lines[2].length > 'bb'.length + 2) // text 缺省 → 仍有占位内容（非空，措辞不钉）
})

test('deliverBatch: structure — head, one line per msg, reminder tail (synthetic)', () => {
  assert.deepEqual(deliverBatch({ head: 'HEAD', lines: ['l1', 'l2'], reminder: 'REM' }).split('\n'), ['HEAD', 'l1', 'l2', 'REM'])
})

test('lockListBlock: structure — anchor head + one line per lock, optional note (synthetic)', () => {
  const out = lockListBlock({ anchor: 'A|', rows: [{ resource: 'rr', holder: 'hh', state: 'ss', note: 'nn' }, { resource: 'r2', holder: 'h2', state: 's2', note: null }] })
  const lines = out.split('\n')
  assert.equal(lines.length, 3)
  assert.ok(lines[0].startsWith('A|'))
  for (const v of ['rr', 'hh', 'ss', 'nn']) assert.ok(lines[1].includes(v)) // 含 note
  for (const v of ['r2', 'h2', 's2']) assert.ok(lines[2].includes(v))
  assert.ok(!lines[2].includes('nn')) // note 缺省 → 不带
})

test('queryBlock: structure — anchor + one line per msg (synthetic)', () => {
  assert.deepEqual(queryBlock({ anchor: 'A|', lines: ['x', 'y'], footer: '' }).split('\n'), ['A|', 'x', 'y'])
})

test('lockProgressInjection: structure — head + body lines + reacquire-command warning (synthetic body)', () => {
  const lines = lockProgressInjection(['• r1', '• r2']).split('\n')
  assert.equal(lines.length, 4) // 头 + 2 body + 警告
  assert.deepEqual(lines.slice(1, 3), ['• r1', '• r2'])
  assert.match(lines[3], /lock\(action="acquire"/) // 警告含 re-acquire 命令契约（功能，非装饰措辞）
})

test('personaBlock: structure — alias wired, tool names listed, replyNote+anchor tail, optional idleArm', () => {
  const out = personaBlock({ alias: 'me', replyNote: 'RN', anchor: 'AN', idleArm: null })
  assert.ok(out.includes('me')) // alias 接线
  assert.match(out, /`list`.*`send`.*`status`.*`lock`.*`query`/s) // 工具名清单（MCP 工具名=API 契约）
  assert.ok(out.endsWith('RNAN')) // replyNote→anchor 装配顺序（合成值）
  assert.ok(personaBlock({ alias: 'me', replyNote: 'RN', anchor: 'AN', idleArm: 'IA' }).endsWith('RNAN\n\nIA')) // idleArm 条件追加
})

test('en fallback: lang=en renders all blocks without throw (en pending → zh)', () => {
  withLang('en', () => {
    assert.doesNotThrow(() => listBlock({ anchor: 'A', rows: [{ alias: 'a', text: 't', label: null }] }))
    assert.doesNotThrow(() => deliverBatch({ head: 'H', lines: ['l'], reminder: 'R' }))
    assert.doesNotThrow(() => sentP2p({ from: 'a', to: 'b', id: '1', expects_reply: true }))
    assert.doesNotThrow(() => personaBlock({ alias: 'm', replyNote: 'r', anchor: 'a', idleArm: null }))
  })
})

// ════════ Task 11: mirrored (bare-hook) copy renders Eta blocks (vendored eta, lib-only deps) ════════
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

test('mirrored lib renders Eta block byte-identical to source (vendored eta in bare-hook tree)', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..')
  const mirror = 'plugins/neighbors/scripts/lib/messages.mjs' // build 镜像（裸钩子运行时按 ./lib 解析的同一副本）
  const input = { anchor: 'A|', rows: [{ alias: 'x', text: 't', label: '5m' }] }
  const code = `import('./${mirror}').then(m=>process.stdout.write(m.listBlock(${JSON.stringify(input)})))`
  const out = execFileSync('node', ['--input-type=module', '-e', code], { cwd: root, encoding: 'utf8' })
  assert.equal(out, listBlock(input)) // 镜像渲染 == 源渲染（只验镜像一致、不钉措辞）
})

test('vendored eta: renders interpolation + loop, autoEscape+autoTrim off (byte-exact)', () => {
  const eta = new Eta({ autoEscape: false, autoTrim: false })
  const fn = eta.compile('<%= it.h %>\n<% it.rows.forEach(r=>{ %>- <%= r %>\n<% }) %>')
  const out = fn.call(eta, { h: 'X & <b>', rows: ['a', 'b'] })
  assert.match(out, /X & <b>/) // 未被 HTML 转义
  assert.match(out, /- a\n- b\n/)
})
