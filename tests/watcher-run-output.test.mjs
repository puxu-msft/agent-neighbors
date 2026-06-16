// watcher-run.mjs 输出 byte-pin（group E 的独立 oracle）：watcher-run 此前无任何测试覆盖其 console 输出。
// 用 spawn 跑**preexisting 分支**（即时 resolve、无超时/tick 等待）端到端钉死 wiring + 非超时串；
// timeout-only 子串（lock 超时 / reply 超时 / responder-gone）由 messages.mjs 函数的字面 unit-pin 覆盖（见末段）。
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

test('lock-free 释放分支：下一步引导 byte-pinned（preexisting=无锁→lockFree 真）', async () => {
  const out = await run(['s1', 'amber-fox', '--lock-free', 'some/res'])
  assert.ok(out.includes('→ 下一步：锁可能已释放；必须再调 lock(op="acquire", resource="some/res", from="amber-fox")，仅当返回 ✅ 才可进入该区段。'), out)
})

test('reply 到达分支：应答预览头 + 下一步 byte-pinned（preexisting=已有匹配应答）', async () => {
  ensureInbox('amber-fox')
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'),
    { id: '01REPLYAAAAAAA', ts: new Date().toISOString(), from: 'jade-owl', to: 'amber-fox', body: '好的', reply_to: '01ABCDEF234567' })
  const out = await run(['s1', 'amber-fox', '--reply-to', '01ABCDEF234567'])
  assert.ok(out.includes('—— 应答预览 ——\njade-owl: 好的'), `预览头: ${out}`)
  assert.ok(out.includes('→ 下一步：应答已到，将随后自动注入，直接阅读处理。'), `下一步: ${out}`)
})

test('ambient 未读分支：未读预览头 + re-arm 引导 + re-arm 命令 byte-pinned（preexisting=有私信）', async () => {
  ensureInbox('amber-fox')
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'),
    { id: '01UNREADAAAAAA', ts: new Date().toISOString(), from: 'jade-owl', to: 'amber-fox', body: '在吗', reply_to: null })
  const out = await run(['s1', 'amber-fox'], { CLAUDE_PLUGIN_ROOT: '/plug/root' })
  assert.ok(out.includes('—— 未读预览（1 条，正式投递仍由你下个动作的钩子完成）——'), `未读预览头: ${out}`)
  assert.ok(out.includes('⟳ 你被邻居消息（或保活超时）唤醒。处理完邻居消息后，请重新武装 watcher，以便下次 idle 仍能被唤醒：'), `re-arm 引导: ${out}`)
  assert.ok(out.includes('   以 run_in_background 运行  node "/plug/root/scripts/watcher-run.mjs" s1 amber-fox'), `re-arm 命令: ${out}`)
})

test('ambient 单例跳过：已存活则提示 byte-pinned', async () => {
  mkdirSync(watchDir(), { recursive: true })
  writeFileSync(watchPidFile('s1'), JSON.stringify({ machineId: hostname(), pid: process.pid }))
  const out = await run(['s1', 'amber-fox'])
  assert.ok(out.includes('neighbors watcher 已存活，跳过重复武装'), out)
})

// ── timeout-only 子串 unit-pin（spawn 难快速触发 timeout/gone 分支，故对 messages.mjs 函数字面钉死；
//    字面 RHS 逐字抄自 watcher-run 原始 inline 源，与函数实现相互独立 → 独立 oracle）──
test('lockFreeNextStep / replyNextStep 全分支 byte-pinned（含 timeout/responder-gone）', async () => {
  const { lockFreeNextStep, replyNextStep } = await import('../common/lib/messages.mjs')
  assert.equal(lockFreeNextStep('timeout', 'r', 'a'),
    '→ 下一步：等锁超时（对方可能也在等 → 考虑改 broadcast 协调或换不冲突区段）；必须再调 lock(op="acquire", resource="r", from="a")，仅当返回 ✅ 才可进入该区段。')
  assert.equal(lockFreeNextStep('lock-maybe-free', 'r', 'a'),
    '→ 下一步：锁可能已释放；必须再调 lock(op="acquire", resource="r", from="a")，仅当返回 ✅ 才可进入该区段。')
  assert.equal(replyNextStep('reply-arrived'), '→ 下一步：应答已到，将随后自动注入，直接阅读处理。')
  assert.equal(replyNextStep('responder-gone'), '→ 下一步：对端已下线，无应答；自行决定重问 / 继续 / 放弃。')
  assert.equal(replyNextStep('timeout'), '→ 下一步：等待超时，暂无应答；自行决定重问 / 继续 / 放弃。')
})

