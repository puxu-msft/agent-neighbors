// watcher-run.mjs 输出的**行为 / 结构**断言：watcher-run 此前无任何测试覆盖其 console 输出。
// 用 spawn 跑 preexisting 分支（即时 resolve、无超时/tick 等待）端到端验各分支真的跑通 + 关键命令/标记/字段在；
// timeout-only 分支（lock 超时 / reply 超时 / responder-gone）对 messages.mjs 函数直测。
// 展示文案 prose（下一步引导/预览头/re-arm 措辞）随时可改、不钉死——见 [[tests-assert-behavior-not-template-prose]]。
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { ensureDirs, ensureInbox, inboxNew, inboxTmp, watchDir, watchPidFile } from '../common/lib/paths.mjs'
import { writeMessage } from '../common/lib/store.mjs'

let dir
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'wro-')))
  process.env.NEIGHBORS_PROJECT_DIR = dir
  delete process.env.NEIGHBORS_DIR
  ensureDirs()
})

const SCRIPT = join(process.cwd(), 'plugins/neighbors/scripts/watcher-run.mjs')
function run(args, extraEnv = {}) {
  return new Promise((resolve) => {
    const child = spawn('node', [SCRIPT, ...args], {
      env: { ...process.env, NEIGHBORS_PROJECT_DIR: dir, CLAUDE_PROJECT_DIR: dir, NEIGHBORS_DIR: '', ...extraEnv },
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    let out = ''
    child.stdout.on('data', (c) => { out += c })
    child.on('exit', () => resolve(out))
  })
}

test('lock-free 释放分支：引导再 acquire（preexisting=无锁→lockFree 真）', async () => {
  const out = await run(['s1', 'amber-fox', '--lock-free', 'some/res'])
  assert.ok(out.includes('lock(action="acquire", path="some/res")'), `应引导再 acquire（命令含 resource、不含 from）: ${out}`)
  assert.ok(!/from=/.test(out), `acquire 提示不再教填 from: ${out}`)
})

test('reply 到达分支：应答预览 + 引导（preexisting=已有匹配应答）', async () => {
  ensureInbox('amber-fox')
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'),
    { id: '01REPLYAAAAAAA', ts: new Date().toISOString(), from: 'jade-owl', to: 'amber-fox', body: '好的', reply_to: '01ABCDEF234567' })
  const out = await run(['s1', 'amber-fox', '--reply-to', '01ABCDEF234567'])
  assert.match(out, /jade-owl: 好的/, `应答预览含 发方:内容（结构，措辞不钉死）: ${out}`)
  assert.match(out, /应答已到|自动注入/, `引导提示应答已到（措辞不钉死）: ${out}`)
})

test('ambient 未读分支：未读预览 + re-arm 引导/命令（preexisting=有私信）', async () => {
  ensureInbox('amber-fox')
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'),
    { id: '01UNREADAAAAAA', ts: new Date().toISOString(), from: 'jade-owl', to: 'amber-fox', body: '在吗', reply_to: null })
  const out = await run(['s1', 'amber-fox'], { CLAUDE_PLUGIN_ROOT: '/plug/root' })
  assert.ok(/未读预览（1 条/.test(out), `未读预览头含条数（措辞不钉死）: ${out}`)
  assert.match(out, /重新武装/, `re-arm 引导（措辞不钉死）: ${out}`)
  assert.match(out, /node "\/plug\/root\/scripts\/watcher-run\.mjs" s1 amber-fox/, `re-arm 命令结构（含正确 root/sid/alias）: ${out}`)
})

test('ambient 单例跳过：已存活则跳过重复武装', async () => {
  mkdirSync(watchDir(), { recursive: true })
  writeFileSync(watchPidFile('s1'), JSON.stringify({ machineId: hostname(), pid: process.pid }))
  const out = await run(['s1', 'amber-fox'])
  assert.match(out, /已存活|跳过/, out)
})

// ── timeout-only 子串行为断言（spawn 难快速触发 timeout/gone 分支，故对 messages.mjs 函数直测；
//    验行为/结构——含 acquire 命令、不含 from=、超时 vs 释放分支可辨——不钉死整句 prose）──
test('lockFreeNextStep / replyNextStep 分支行为（含 timeout/responder-gone）', async () => {
  const { lockFreeNextStep, replyNextStep } = await import('../common/lib/messages.mjs')
  assert.match(lockFreeNextStep({ why: 'timeout', resource: 'r', ns: 'path', alias: 'a' }), /lock\(action="acquire", path="r"\)/)
  assert.match(lockFreeNextStep({ why: 'timeout', resource: 'r', ns: 'path', alias: 'a' }), /超时/) // timeout 分支可辨
  assert.match(lockFreeNextStep({ why: 'lock-maybe-free', resource: 'r', ns: 'path', alias: 'a' }), /lock\(action="acquire", path="r"\)/)
  assert.match(lockFreeNextStep({ why: 'lock-maybe-free', resource: 'r', ns: 'path', alias: 'a' }), /释放/) // released 分支可辨
  assert.ok(!/from=/.test(lockFreeNextStep({ why: 'timeout', resource: 'r', ns: 'path', alias: 'a' })), 'acquire 提示不再含 from=')
  assert.match(replyNextStep('reply-arrived'), /应答已到|自动注入/)
  assert.match(replyNextStep('responder-gone'), /下线/)
  assert.match(replyNextStep('timeout'), /超时/)
})

