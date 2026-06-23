import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { readStdin } from '../lib/stdin.mjs'

// readStdin 的健壮性契约：永远 resolve 成已读到的字符串（data→end 或 error 终止都 resolve），绝不 reject、
// 绝不带外抛、绝不 hang。stdin 'error'（EPIPE/EIO/WSL2 fd 异常/父进程读 stdin 中途被 kill）若无监听器，会被
// EventEmitter 带外 rethrow 成 uncaughtException → 钩子崩 exit 1，且**不在 await 同步栈、promise 也不 settle**
// → 调用方 try/catch 抓不到。注入 stream 参数（默认 process.stdin）使 error 路径可单元测；四钩子无参调用行为不变。

test('注入 stream：data→end 时 resolve 全部已读（多次 data 拼接）', async () => {
  const fake = new EventEmitter()
  const p = readStdin(fake)
  fake.emit('data', '{"session_id":'); fake.emit('data', '"s1"}')
  fake.emit('end')
  assert.equal(await p, '{"session_id":"s1"}')
})

test('注入 stream：error（已读部分）→ resolve 已读、不抛不 reject', async () => {
  const fake = new EventEmitter()
  const p = readStdin(fake)
  fake.emit('data', 'partial')
  fake.emit('error', new Error('EIO')) // 无监听会带外 throw；readStdin 须挂 error→resolve 把它收敛为正常返回
  assert.equal(await p, 'partial')
})

test('注入 stream：error 先于任何 data → resolve 空串（调用方据此走 ||"{}" 优雅退出）', async () => {
  const fake = new EventEmitter()
  const p = readStdin(fake)
  fake.emit('error', new Error('EPIPE'))
  assert.equal(await p, '')
})

// 真实类型守护（非 EventEmitter mock）：process.stdin 是 node:stream.Readable，其无监听 'error' 会带外
// rethrow（premise）。此用例确保修复对**真实 stream 类型**生效——而非仅 mock 自洽（self-consistent 需独立 oracle）。
test('真实 Readable（process.stdin 同族）：destroy(error) → resolve、绝不带外抛', async () => {
  const r = new Readable({ read() {} })
  const p = readStdin(r)
  r.push('partial')
  r.destroy(new Error('EIO')) // 真实 Readable：destroy(err) 异步 emit 'error'；OLD 实现无监听 → rethrow → 崩
  const out = await p          // PATCHED：error 监听接住 → resolve 已读（data 与 error 时序因 runtime 而异）
  assert.ok(out === 'partial' || out === '', `须 resolve 已读、不带外抛；实得 ${JSON.stringify(out)}`)
})
