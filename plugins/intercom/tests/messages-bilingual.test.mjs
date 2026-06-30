import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Eta } from '../lib/vendor/eta.mjs'
import { lang } from '../lib/config.mjs'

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
import { L, compilePair } from '../lib/messages.mjs'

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
  noPeers, descList, broadcastLabel, deliveryReminder,
  descSend, descStatus, descQuery, descLock, descRelease, descTakeover,
  sentBroadcast, sentP2p, lockHeld, lockNotYours, lockWaitTimedOut, messageTooLong,
} from '../lib/messages.mjs'

test('static string accessors: zh default, return non-empty strings', () => {
  for (const f of [noPeers, descList, broadcastLabel, deliveryReminder]) {
    assert.equal(typeof f, 'function')
    assert.equal(typeof f(), 'string')
    assert.ok(f().length > 0) // 只验"有内容"，不钉措辞——文本须能自由改
  }
})

test('structured tool descriptions: summary + per-param describes (all non-empty), keys match schema fields', () => {
  const cases = [
    [descSend, ['to', 'message', 'reply_to', 'expects_reply', 'wake', 'from']],
    [descStatus, ['text', 'primary']],
    [descQuery, ['channel', 'as', 'sender', 'unanswered', 'contains', 'since', 'until', 'before', 'after', 'offset', 'limit']],
    [descLock, ['action', 'op', 'path', 'wait', 'ttl_s', 'note', 'notify', 'to']],
    [descRelease, ['alias']],
    [descTakeover, ['alias', 'to', 'force']],
  ]
  for (const [f, params] of cases) {
    const d = f()
    assert.equal(typeof d.summary, 'string'); assert.ok(d.summary.length > 0) // tool 描述非空
    assert.deepEqual(Object.keys(d.params).sort(), [...params].sort()) // 参数键覆盖且仅这些（与 inputSchema 对齐）
    for (const p of params) { assert.equal(typeof d.params[p], 'string'); assert.ok(d.params[p].length > 0) } // 每参描述非空
  }
})

test('simple functions: destructured params, vars wired, branch differs', () => {
  const bc = sentBroadcast({ from: 'me', id: '7', online: 2, count: 5 })
  for (const v of ['me', '7', '2/5']) assert.match(bc, new RegExp(v)) // from/id/在线计数 接线
  const a = sentP2p({ from: 'me', to: 'you', id: '42', expects_reply: true, online: true })
  const b = sentP2p({ from: 'me', to: 'you', id: '42', expects_reply: false, online: true })
  assert.notEqual(a, b) // expects_reply 分支可辨（不钉具体措辞）
  for (const s of [a, b]) { assert.match(s, /me/); assert.match(s, /you/); assert.match(s, /42/); assert.match(s, /在线/) } // 在线态标注（不钉措辞）
  // online 分支可辨：在线/离线措辞不同，但**两者都已投递**（离线也含 id，非「未送达」）
  const off = sentP2p({ from: 'me', to: 'you', id: '42', expects_reply: false, online: false })
  assert.notEqual(b, off); assert.match(off, /离线/); assert.match(off, /42/)
  assert.match(lockHeld({ resource: 'rr', from: 'me', reentrant: true }), /rr/) // resource 接线
  const lny = lockNotYours({ resource: 'rr', holder: 'hh', from: 'me' })
  for (const v of ['rr', 'hh', 'me']) assert.ok(lny.includes(v)) // 三变量接线
  assert.match(lockWaitTimedOut({ resource: 'rr', ns: 'path' }), /lock\(action="acquire", path="rr", wait=true\)/) // re-acquire 命令是功能契约（非装饰措辞）
  assert.match(messageTooLong({ len: 9, max: 5 }), /9/) // 数值接线
  assert.match(messageTooLong({ len: 9, max: 5 }), /5/)
})

// ════════ Eta 装配块：结构性断言（合成输入，不钉中文措辞——文本自由可改） ════════
import { listBlock, queryBlock, deliverBatch, personaBlock } from '../lib/messages.mjs'

test('listBlock: structure — ## 顶层标题 + ### 在线同伴 每同伴一行（可选 label / null-text 占位），空锁/空房间区块整块略', () => {
  const out = listBlock({ now: 0, peers: [{ alias: 'aa', text: 't1', label: '5m' }, { alias: 'bb', text: null, label: null }], peersEmpty: 'EMPTY', lockRows: [], roomRows: [] })
  assert.ok(out.startsWith('## '), 'markdown 顶层标题')
  assert.match(out, /### 在线同伴/, '同伴 ### 子标题')
  const lines = out.split('\n')
  const aa = lines.find((l) => l.includes('aa'))
  for (const v of ['aa', 't1', '5m']) assert.ok(aa.includes(v)) // 行字段接线
  const bb = lines.find((l) => l.includes('bb'))
  assert.ok(!bb.includes('5m')) // label 缺省 → 不带 label
  assert.ok(bb.length > 'bb'.length + 2) // text 缺省 → 仍有占位内容（非空，措辞不钉）
  assert.ok(!out.includes('### 活动资源锁') && !out.includes('### 我的房间'), '空锁/空房间 → 整块略')
})

test('deliverBatch: structure — head, one line per msg, reminder tail (synthetic)', () => {
  assert.deepEqual(deliverBatch({ head: 'HEAD', lines: ['l1', 'l2'], reminder: 'REM' }).split('\n'), ['HEAD', 'l1', 'l2', 'REM'])
})

test('listBlock: 同伴空→peersEmpty 文案；活动锁/我的房间区块各一行装配（合成输入，行格式骨架）', () => {
  const out = listBlock({
    now: 0, peers: [], peersEmpty: 'EMPTY-PEERS',
    lockRows: [
      { resource: 'rr', ns: 'path', holder: 'hh', state: 'ss', note: 'nn', subscribers: ['sub1'] },
      { resource: 'r2', ns: 'op', holder: 'h2', state: 's2', note: null, subscribers: [] },
    ],
    roomRows: [
      { rid: 'foo', description: 'd1', count: 3, closed: false },
      { rid: 'bar', description: '', count: 1, closed: true },
    ],
  })
  assert.ok(out.includes('EMPTY-PEERS'), '同伴空 → peersEmpty 文案')
  // 活动锁区块：每锁一行，含 resource/holder/state、可选 note、订阅者；op 命名空间带 op: 前缀
  assert.match(out, /### 活动资源锁/)
  const lockLine1 = out.split('\n').find((l) => l.includes('rr'))
  for (const v of ['rr', 'hh', 'ss', 'nn', 'sub1']) assert.ok(lockLine1.includes(v))
  const lockLine2 = out.split('\n').find((l) => l.includes('r2'))
  for (const v of ['r2', 'h2', 's2']) assert.ok(lockLine2.includes(v))
  assert.ok(!lockLine2.includes('nn'), 'note 缺省 → 不带')
  assert.ok(lockLine2.includes('op:'), 'op 命名空间前缀')
  // 我的房间区块：每房间一行，含 rid/描述/成员数；closed → 标记
  assert.match(out, /### 我的房间/)
  const roomFoo = out.split('\n').find((l) => l.includes('foo'))
  for (const v of ['foo', 'd1', '3']) assert.ok(roomFoo.includes(v))
  const roomBar = out.split('\n').find((l) => l.includes('bar'))
  assert.ok(roomBar.includes('已关闭'), 'closed → 标记')
})

test('queryBlock: structure — ## 标题 + one list item per msg (synthetic)', () => {
  const out = queryBlock({ now: 0, lines: ['x', 'y'], footer: '' }).split('\n')
  assert.ok(out[0].startsWith('## '), 'markdown 顶层标题')
  assert.deepEqual(out.slice(1), ['- x', '- y'], '每条一个 `- ` 列表项')
})

test('lockWaitTimedOut: structure — resource + ns prefix + retry-acquire command (functional contract)', () => {
  const op = lockWaitTimedOut({ resource: 'deploy', ns: 'op', holder: 'hh' })
  assert.match(op, /op:deploy/) // op ns 前缀
  assert.match(op, /hh/) // holder 接线
  assert.match(op, /lock\(action="acquire", op="deploy", wait=true\)/) // 可重试命令契约（功能，非装饰措辞）
  const path = lockWaitTimedOut({ resource: 'src/auth', ns: 'path' })
  assert.match(path, /lock\(action="acquire", path="src\/auth", wait=true\)/)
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
    assert.doesNotThrow(() => listBlock({ now: 0, peers: [{ alias: 'a', text: 't', label: null }], peersEmpty: 'E', lockRows: [], roomRows: [] }))
    assert.doesNotThrow(() => deliverBatch({ head: 'H', lines: ['l'], reminder: 'R' }))
    assert.doesNotThrow(() => sentP2p({ from: 'a', to: 'b', id: '1', expects_reply: true, online: true }))
    assert.doesNotThrow(() => sentP2p({ from: 'a', to: 'b', id: '1', expects_reply: false, online: false }))
    assert.doesNotThrow(() => personaBlock({ alias: 'm', replyNote: 'r', anchor: 'a', idleArm: null }))
  })
})

test('vendored eta: renders interpolation + loop, autoEscape+autoTrim off (byte-exact)', () => {
  const eta = new Eta({ autoEscape: false, autoTrim: false })
  const fn = eta.compile('<%= it.h %>\n<% it.rows.forEach(r=>{ %>- <%= r %>\n<% }) %>')
  const out = fn.call(eta, { h: 'X & <b>', rows: ['a', 'b'] })
  assert.match(out, /X & <b>/) // 未被 HTML 转义
  assert.match(out, /- a\n- b\n/)
})
