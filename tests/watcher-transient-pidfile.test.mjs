// 回归：transient watcher（--reply-to/--lock-free）收到 SIGTERM 时，其全模式信号处理器
// 不得 clearWatchPid(sid)——transient 与 ambient 共用同一 sid 的 pidfile，误清会抹掉仍存活的
// ambient watcher 的 pidfile（独立审计实测复现的 bug）。仅 ambient 模式才清自己的 pidfile。
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, existsSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { watchPidFile, watchDir } from '../common/lib/paths.mjs'

let dir
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  process.env.NEIGHBORS_PROJECT_DIR = dir; delete process.env.NEIGHBORS_DIR
})

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

test('transient watcher 收到 SIGTERM 不删同 sid 的 ambient pidfile', async () => {
  const sid = 'sharedSid'
  // 模拟一个仍存活的 ambient watcher 的 pidfile（用本测试进程 pid，必然存活）
  mkdirSync(watchDir(), { recursive: true })
  writeFileSync(watchPidFile(sid), String(process.pid))

  // 起一个 transient reply watcher（同 sid），它会阻塞等应答（首 tick=7.5s，远晚于下方 SIGTERM）
  const child = spawn('node', [
    join(process.cwd(), 'plugins/neighbors/scripts/watcher-run.mjs'),
    sid, 'tester', '--reply-to', 'BOGUSREQ', '--responder', 'nobody',
  ], {
    env: { ...process.env, NEIGHBORS_PROJECT_DIR: dir, CLAUDE_PROJECT_DIR: dir, NEIGHBORS_DIR: '' },
    stdio: 'ignore',
  })
  const exited = new Promise((resolve) => child.on('exit', resolve))
  await sleep(1000) // 等它装好信号处理器并进入阻塞
  assert.ok(existsSync(watchPidFile(sid)), '前置：ambient pidfile 应存在')

  child.kill('SIGTERM')
  await exited

  assert.ok(existsSync(watchPidFile(sid)), 'transient 退出不应删除 ambient 的 pidfile')
})
