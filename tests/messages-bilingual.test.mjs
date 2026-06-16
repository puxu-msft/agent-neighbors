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
  noNeighbors, descSend, broadcastLabel, deliveryReminder,
  sentBroadcast, sentP2p, lockHeld, lockNotYours, lockFreeNextStep, messageTooLong,
} from '../common/lib/messages.mjs'

test('static accessors: zh default, non-empty', () => {
  for (const f of [noNeighbors, descSend, broadcastLabel, deliveryReminder]) {
    assert.equal(typeof f, 'function')
    assert.ok(f().length > 0)
  }
  assert.match(noNeighbors(), /没有其他在线邻居/)
  assert.equal(broadcastLabel(), '广播')
})

test('simple functions: destructured params, branch differs, vars present', () => {
  assert.equal(sentBroadcast({ from: 'me', id: '7' }), 'me 已发送广播（id=7）。')
  const a = sentP2p({ from: 'me', to: 'you', id: '42', expects_reply: true })
  const b = sentP2p({ from: 'me', to: 'you', id: '42', expects_reply: false })
  assert.notEqual(a, b)
  for (const s of [a, b]) { assert.match(s, /me/); assert.match(s, /you/); assert.match(s, /42/) }
  assert.match(a, /要求回应/)
  assert.match(lockHeld({ resource: 'r', from: 'me', reentrant: true }), /✅.*r.*重入/)
  assert.match(lockNotYours({ resource: 'r', holder: 'h', from: 'me' }), /r 由 h 持有，非你（me）/)
  assert.match(lockFreeNextStep({ why: 'timeout', resource: 'r', alias: 'me' }), /lock\(op="acquire", resource="r"\)/)
  assert.match(messageTooLong({ len: 9, max: 5 }), /9>5/)
})

// ════════ Task 6: Eta assembly blocks — byte-exact vs original formula ════════
import { listBlock, readBlock, lockListBlock, deliverBatch, lockProgressInjection, personaBlock } from '../common/lib/messages.mjs'

test('listBlock: byte-exact (head + rows, no-status placeholder, optional label)', () => {
  const out = listBlock({ anchor: 'ANCHOR', rows: [{ alias: 'a', text: 't1', label: '5m' }, { alias: 'b', text: null, label: null }] })
  assert.equal(out, 'ANCHOR在线邻居：\n- a：t1（5m）\n- b：（无任务简述）')
})

test('deliverBatch: byte-exact (head + lines + reminder)', () => {
  assert.equal(deliverBatch({ head: 'H', lines: ['l1', 'l2'], reminder: 'R' }), 'H\nl1\nl2\nR')
})

test('lockListBlock: byte-exact (head + rows, optional note)', () => {
  const out = lockListBlock({ anchor: 'A', rows: [{ resource: 'r', holder: 'h', state: 's', note: 'n' }, { resource: 'r2', holder: 'h2', state: 's2', note: null }] })
  assert.equal(out, 'A活动资源锁：\n- r ← h（s；n）\n- r2 ← h2（s2）')
})

test('readBlock: byte-exact (anchor + lines)', () => {
  assert.equal(readBlock({ anchor: 'A', lines: ['x', 'y'] }), 'A\nx\ny')
})

test('lockProgressInjection: byte-exact (head + lines + warning)', () => {
  assert.equal(
    lockProgressInjection(['• r（等待超时）']),
    '🔓 你在等的区段锁有进展：\n• r（等待超时）\n⚠️ 被唤醒只表示“可以再试”，你**仍未持有**——必须再次 lock(op="acquire", resource=...)，仅当返回 ✅ 才可进入该区段。',
  )
})

test('personaBlock: structure — alias, tool names, replyNote+anchor tail, optional idleArm', () => {
  const out = personaBlock({ alias: 'me', replyNote: 'RN', anchor: 'AN', idleArm: null })
  assert.match(out, /^你是邻居 \*\*me\*\*/)
  assert.match(out, /`list`.*`send`.*`status`.*`lock`.*`read`/s)
  assert.ok(out.endsWith('RNAN'))
  const withArm = personaBlock({ alias: 'me', replyNote: 'RN', anchor: 'AN', idleArm: 'IA' })
  assert.ok(withArm.endsWith('RNAN\n\nIA'))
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

test('mirrored lib renders an Eta-assembled block (vendored eta works in bare-hook tree)', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..')
  const mirror = 'plugins/neighbors/scripts/lib/messages.mjs' // build 镜像（裸钩子运行时按 ./lib 解析的同一副本）
  const code = `import('./${mirror}').then(m=>process.stdout.write(m.listBlock({anchor:'A',rows:[{alias:'x',text:'t',label:'5m'}]})))`
  const out = execFileSync('node', ['--input-type=module', '-e', code], { cwd: root, encoding: 'utf8' })
  assert.equal(out, 'A在线邻居：\n- x：t（5m）') // 镜像 + vendored eta 渲染 == 源
})

test('vendored eta: renders interpolation + loop, autoEscape+autoTrim off (byte-exact)', () => {
  const eta = new Eta({ autoEscape: false, autoTrim: false })
  const fn = eta.compile('<%= it.h %>\n<% it.rows.forEach(r=>{ %>- <%= r %>\n<% }) %>')
  const out = fn.call(eta, { h: 'X & <b>', rows: ['a', 'b'] })
  assert.match(out, /X & <b>/) // 未被 HTML 转义
  assert.match(out, /- a\n- b\n/)
})
