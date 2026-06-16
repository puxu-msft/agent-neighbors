import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { handlers } from '../plugins/neighbors/mcp/neighbors-server.mjs'
import { registerActive } from './helpers.mjs'

beforeEach(() => {
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  process.env.CLAUDE_CONFIG_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-')))
  delete process.env.NEIGHBORS_DIR
  delete process.env.CLAUDE_CODE_SESSION_ID
  delete process.env.CLAUDE_PLUGIN_OPTION_IDLE_WAKE_MODE
})

// 合并工具：acquire/release 经单一 lock(op=...) 入口；查看用只读 lock_list。
const acquire = (a) => handlers.lock({ op: 'acquire', ...a })
const release = (a) => handlers.lock({ op: 'release', ...a })

test('lock acquire 持有 → ✅（含释放指引）；同资源他人 → ❌ 含持有者', async () => {
  await registerActive('amber-fox', 'sA'); await registerActive('jade-owl', 'sB')
  const a = await acquire({ resource: 'src/auth/', from: 'amber-fox' })
  assert.match(a, /✅/); assert.match(a, /src\/auth/); assert.match(a, /lock\(op="release"/)
  const b = await acquire({ resource: 'src/auth', from: 'jade-owl' })
  assert.match(b, /❌/); assert.match(b, /amber-fox/)
})
test('lock acquire wait=true（hook 默认 + sid）→ 写 .waits 自动唤醒文案（无 Bash）+ 强约定仍未持有', async () => {
  await registerActive('amber-fox', 'sA'); await registerActive('jade-owl', 'sB')
  process.env.CLAUDE_CODE_SESSION_ID = 'sB'
  try {
    await acquire({ resource: 'src/auth', from: 'amber-fox' })
    const b = await acquire({ resource: 'src/auth', from: 'jade-owl', wait: true })
    assert.match(b, /结束本回合即可/)
    assert.doesNotMatch(b, /--lock-free|watcher-run|run_in_background/) // 无 Bash 悬空引用
    assert.match(b, /仍未持有/)
    assert.match(b, /lock\(op="acquire"/)
  } finally { delete process.env.CLAUDE_CODE_SESSION_ID }
})
test('lock acquire wait=true（agent 模式）→ watcher-run --lock-free 武装指令 byte-unchanged', async () => {
  await registerActive('amber-fox', 'sA'); await registerActive('jade-owl', 'sB')
  process.env.CLAUDE_PLUGIN_OPTION_IDLE_WAKE_MODE = 'agent'
  await acquire({ resource: 'src/auth', from: 'amber-fox' })
  const b = await acquire({ resource: 'src/auth', from: 'jade-owl', wait: true })
  assert.match(b, /--lock-free "src\/auth"/)
  assert.match(b, /仍未持有/)
  assert.match(b, /lock\(op="acquire"/)
})
test('lock acquire wait=true（hook 默认但无 sid）→ sid 守卫回退 watcher-run 文案', async () => {
  await registerActive('amber-fox', 'sA'); await registerActive('jade-owl', 'sB')
  // beforeEach 已 delete CLAUDE_CODE_SESSION_ID → hook 模式但 sid 不可得 → canArmHookWait=false
  await acquire({ resource: 'src/auth', from: 'amber-fox' })
  const b = await acquire({ resource: 'src/auth', from: 'jade-owl', wait: true })
  assert.match(b, /--lock-free "src\/auth"/, 'sid 缺 → 回退 agent 文案（不写错址 wait）')
})
test('lock release 持有者可、非持有者不可', async () => {
  await registerActive('amber-fox', 'sA'); await registerActive('jade-owl', 'sB')
  await acquire({ resource: 'src/auth', from: 'amber-fox' })
  assert.match(await release({ resource: 'src/auth', from: 'jade-owl' }), /未释放/)
  assert.match(await release({ resource: 'src/auth', from: 'amber-fox' }), /已释放/)
})
test('lock_list 空/有', async () => {
  await registerActive('amber-fox', 'sA')
  assert.match(await handlers.lock_list(), /没有活动的资源锁/)
  await acquire({ resource: 'src/auth', from: 'amber-fox', note: '改登录' })
  const l = await handlers.lock_list()
  assert.match(l, /src\/auth/); assert.match(l, /amber-fox/); assert.match(l, /改登录/)
})
test('lock acquire 非法 resource → 抛', async () => {
  await registerActive('amber-fox', 'sA')
  await assert.rejects(() => acquire({ resource: '../escape', from: 'amber-fox' }))
})
test('lock 未知 op → 抛（引导用 acquire/release，查看用 lock_list）', async () => {
  await registerActive('amber-fox', 'sA')
  await assert.rejects(() => handlers.lock({ op: 'list', resource: 'src/auth', from: 'amber-fox' }), /未知 op/)
})
