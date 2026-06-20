// watcher-run.mjs 输出的**行为 / 结构**断言：watcher-run 此前无任何测试覆盖其 console 输出。
// 用 spawn 跑 preexisting 分支（即时 resolve、无超时/tick 等待）端到端验各分支真的跑通 + 关键命令/标记/字段在；
// timeout-only 分支（lock 超时 / reply 超时 / responder-gone）对 messages.mjs 函数直测。
// 展示文案 prose（下一步引导/预览头/re-arm 措辞）随时可改、不钉死——见 [[tests-assert-behavior-not-template-prose]]。
//
// 阶段1 Redis 单后端：播种经 MessageStore.publish；spawn 的子进程继承父 env（STORAGE_BACKEND=redis +
// namespace 已 export 进 process.env）。独立 namespace 隔离键空间，每个测试前 flush 本前缀。
import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { ensureDirs, ensureInbox, inboxNew, inboxTmp, watchDir, watchPidFile } from '../lib/paths.mjs'
import { writeMessage } from '../lib/store.mjs'
import { getMessageStore, __resetStores } from '../lib/storage/index.mjs'
import { __flushRedisNamespace, __closeRedis, getRedisClient } from '../lib/storage/redis/conn.mjs'

const NS = 'test-watcher-run'
let redisUp = false
try { await getRedisClient(); redisUp = true } catch { redisUp = false }
const skipReason = redisUp ? false : 'Redis 不可达，跳过'
const t = (name, fn) => test(name, { skip: skipReason }, fn)

// 信箱按 sid keyed（§2.1）：首参为收件会话 sid（本组会话 sid='s1'）。
const pubInbox = (sid, m) => getMessageStore().publish({ kind: 'inbox', sid, box: 'new' }, m)

let dir
beforeEach(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'wro-')))
  process.env.NEIGHBORS_PROJECT_DIR = dir
  // 子进程继承父 env：显式 export redis 后端 + namespace（_setup.mjs 仅在父预加载里设默认，子进程不走预加载）。
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'redis'
  process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE = NS
  delete process.env.NEIGHBORS_DIR
  __resetStores()
  if (redisUp) await __flushRedisNamespace()
  ensureDirs()
})
after(async () => {
  if (redisUp) await __flushRedisNamespace()
  await __closeRedis()
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'redis'
  delete process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE
  __resetStores()
})

const SCRIPT = join(process.cwd(), 'scripts/watcher-run.mjs')
function run(args, extraEnv = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], {
      env: { ...process.env, NEIGHBORS_PROJECT_DIR: dir, CLAUDE_PROJECT_DIR: dir, NEIGHBORS_DIR: '', ...extraEnv },
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    let out = ''
    child.stdout.on('data', (c) => { out += c })
    child.on('exit', () => resolve(out))
  })
}

t('lock-free 释放分支：引导再 acquire（preexisting=无锁→lockFree 真）', async () => {
  const out = await run(['s1', 'amber-fox', '--lock-free', 'some/res'])
  assert.ok(out.includes('lock(action="acquire", path="some/res")'), `应引导再 acquire（命令含 resource、不含 from）: ${out}`)
  assert.ok(!/from=/.test(out), `acquire 提示不再教填 from: ${out}`)
})

t('reply 到达分支：应答预览 + 引导（preexisting=已有匹配应答）', async () => {
  const reply = { id: '01REPLYAAAAAAA', ts: new Date().toISOString(), from: 'jade-owl', to: 'amber-fox', body: '好的', reply_to: '01ABCDEF234567' }
  await pubInbox('s1', reply) // redis：令 hasReply('s1',...) 谓词命中（信箱按收件会话 sid keyed）
  // watcher-run.mjs 的 reply-arrived 预览仍直读 FS listMessages(inboxNew/inboxCur)（该 watch 子系统后续阶段删，
  // 本阶段不改产品逻辑）；故为预览另播 FS 一份，使预览结构断言可验。两播种同一条应答、内容一致。
  ensureInbox('amber-fox')
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'), reply)
  const out = await run(['s1', 'amber-fox', '--reply-to', '01ABCDEF234567'])
  assert.match(out, /jade-owl: 好的/, `应答预览含 发方:内容（结构，措辞不钉死）: ${out}`)
  assert.match(out, /应答已到|自动注入/, `引导提示应答已到（措辞不钉死）: ${out}`)
})

t('ambient 未读分支：wake:true 私信唤醒（preexisting）+ re-arm 引导/命令', async () => {
  // channel-centric A1：watcher-run（A2 暂留）经 hasUnread 对 wake:true 私信唤醒（why=preexisting）。
  // 预览经 collectUnread（仅 wake:false 投递轨）→ 对 wake:true 无内容可 peek（其投递归 channel）；
  // 故只断言唤醒事件 + re-arm 引导（稳定契约），不再 byte-pin 预览条数。
  await pubInbox('s1',
    { id: '01UNREADAAAAAA', ts: new Date().toISOString(), from: 'jade-owl', to: 'amber-fox', body: '在吗', reply_to: null, wake: true })
  const out = await run(['s1', 'amber-fox'], { CLAUDE_PLUGIN_ROOT: '/plug/root' })
  assert.match(out, /why=preexisting/, `wake:true 私信触发 preexisting 唤醒: ${out}`)
  assert.match(out, /重新武装/, `re-arm 引导（措辞不钉死）: ${out}`)
  assert.match(out, /node "\/plug\/root\/scripts\/watcher-run\.mjs" s1 amber-fox/, `re-arm 命令结构（含正确 root/sid/alias）: ${out}`)
})

t('ambient 单例跳过：已存活则跳过重复武装', async () => {
  mkdirSync(watchDir(), { recursive: true })
  writeFileSync(watchPidFile('s1'), JSON.stringify({ machineId: hostname(), pid: process.pid }))
  const out = await run(['s1', 'amber-fox'])
  assert.match(out, /已存活|跳过/, out)
})

// ── timeout-only 子串行为断言（spawn 难快速触发 timeout/gone 分支，故对 messages.mjs 函数直测；
//    验行为/结构——含 acquire 命令、不含 from=、超时 vs 释放分支可辨——不钉死整句 prose）──
t('lockFreeNextStep / replyNextStep 分支行为（含 timeout/responder-gone）', async () => {
  const { lockFreeNextStep, replyNextStep } = await import('../lib/messages.mjs')
  assert.match(lockFreeNextStep({ why: 'timeout', resource: 'r', ns: 'path', alias: 'a' }), /lock\(action="acquire", path="r"\)/)
  assert.match(lockFreeNextStep({ why: 'timeout', resource: 'r', ns: 'path', alias: 'a' }), /超时/) // timeout 分支可辨
  assert.match(lockFreeNextStep({ why: 'lock-maybe-free', resource: 'r', ns: 'path', alias: 'a' }), /lock\(action="acquire", path="r"\)/)
  assert.match(lockFreeNextStep({ why: 'lock-maybe-free', resource: 'r', ns: 'path', alias: 'a' }), /释放/) // released 分支可辨
  assert.ok(!/from=/.test(lockFreeNextStep({ why: 'timeout', resource: 'r', ns: 'path', alias: 'a' })), 'acquire 提示不再含 from=')
  assert.match(replyNextStep('reply-arrived'), /应答已到|自动注入/)
  assert.match(replyNextStep('responder-gone'), /下线/)
  assert.match(replyNextStep('timeout'), /超时/)
})
