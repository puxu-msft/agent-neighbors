// POC: channel 推送去重 Tier2 —— 前提「channels 总是可用，推送必落地」(用户已 patch CC)。
//
// 证明的命题：
//   golden-puma 的 de-dup Step1+2 已经正确——on-stop 在存活标记内容为 'channel' 时会
//   抑制「channel 已推送」的消息(只 commit、不重新 block/注入)。当前默认 DELIVERY_MODE=auto
//   下标记内容是 'auto'，去重被关 → 重复显示。
//   既然推送必落地，"effective 投递模式" = 'channel'。因此 Tier2 的产品改动**不在** on-stop，
//   而在 channel-server：当落地可保证时，应往存活标记写 'channel'-effective(而非原样回显 config)。
//   本 POC 用**真实的** on-stop.mjs 子进程，仅改变写入标记的 mode，证明:
//     A) mark='auto'    → 重复(复现用户所见)
//     B) mark='channel' → 无重复且不丢消息(Tier2 目标态)
//     C) 无标记(channel 关) → 全显示、不丢(降级安全，未 patch 用户的兜底)
//
// 运行: node exp/channel-dedup-poc/poc.mjs
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'

const ROOT = realpathSync(join(import.meta.dirname, '../..'))
const ON_STOP = join(ROOT, 'plugins/neighbors/scripts/on-stop.mjs')

// 每个场景用全新 temp neighbors 目录 + 全新 NEIGHBORS_PROJECT_DIR，
// 并通过子进程 env 把 lib 的路径解析钉到该目录(与 tests/hook-stop.test.mjs 同套手法)。
async function scenario(name, { mark, chan, msgPushed }) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'nb-dedup-poc-')))
  const env = { ...process.env, NEIGHBORS_PROJECT_DIR: dir, CLAUDE_PROJECT_DIR: dir, NEIGHBORS_DIR: '' }
  // 用一个 helper 子进程在目标 dir 内 seed(避免本进程 path 缓存串味)。
  const seed = `
    import { ensureDirs, ensureInbox, inboxNew, inboxTmp, broadcastDir, broadcastTmpDir, neighborsDir } from '${ROOT}/common/lib/paths.mjs'
    import { writeMessage } from '${ROOT}/common/lib/store.mjs'
    import { writeSelf } from '${ROOT}/common/lib/identity.mjs'
    import { writeCursor } from '${ROOT}/common/lib/cursor.mjs'
    import { writeChannelLive } from '${ROOT}/common/lib/channelmark.mjs'
    import { writeChanCursor } from '${ROOT}/common/lib/chancursor.mjs'
    ensureDirs(); writeSelf('sidA','amber-fox'); ensureInbox('amber-fox'); await writeCursor('sidA',{broadcast:null})
    // 一条广播 01B(channel 启动后到达)，Base=01A 之前 → Base<id≤cursor 即「已推送」
    writeMessage(broadcastDir(), broadcastTmpDir(), { id:'01B', ts:'t', from:'jade-owl', to:'broadcast', body:'DUP-CANARY', reply_to:null })
    ${mark ? `writeChannelLive('sidA', ${JSON.stringify(mark)})` : '/* 无标记: channel 关 */'}
    ${chan ? `await writeChanCursor('sidA', ${JSON.stringify(chan)})` : ''}
    console.error('seeded', neighborsDir())
  `
  execFileSync('node', ['--input-type=module', '-e', seed], { env, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })

  // 跑真实 on-stop.mjs
  const out = execFileSync('node', [ON_STOP], {
    input: JSON.stringify({ session_id: 'sidA', stop_hook_active: false }), env, encoding: 'utf8',
  }).trim()

  // on-stop 跑完后看 new/ 是否清空(= 是否 commit)
  const checkCommit = `
    import { inboxNew, broadcastDir } from '${ROOT}/common/lib/paths.mjs'
    import { listMessages } from '${ROOT}/common/lib/store.mjs'
    import { readCursor } from '${ROOT}/common/lib/cursor.mjs'
    const cur = await readCursor('sidA')
    console.log(JSON.stringify({ broadcastCursor: cur.broadcast ?? null }))
  `
  const commitInfo = JSON.parse(execFileSync('node', ['--input-type=module', '-e', checkCommit], { env, encoding: 'utf8' }).trim())

  const blocked = out !== ''
  const reason = blocked ? JSON.parse(out).reason : ''
  const reDisplayed = blocked && /DUP-CANARY/.test(reason)
  const committed = commitInfo.broadcastCursor === '01B' // 投递游标推进到该广播 = 已 commit(读状态前进)
  rmSync(dir, { recursive: true, force: true })
  return { name, blocked, reDisplayed, committed }
}

const scenarios = [
  // A: 复现用户所见的重复。channel 已推 01B(Base=01A < 01B = cursor)，但 mark='auto' → on-stop 不去重 → 重显
  ['A 复现(mark=auto)', { mark: 'auto', chan: { broadcast: '01B', inbox: null, broadcastBase: '01A', inboxBase: null } }],
  // B: Tier2 目标态。同样已推 01B，但 mark='channel'(effective，因落地可保证) → on-stop 去重 → 不重显但仍 commit
  ['B Tier2(mark=channel)', { mark: 'channel', chan: { broadcast: '01B', inbox: null, broadcastBase: '01A', inboxBase: null } }],
  // C: 安全降级。channel 关(无标记) → 全显示、不丢(未 patch 用户兜底)
  ['C 安全(channel 关)', { mark: null, chan: null }],
]

console.log('前提: channels 总是可用，推送必落地。证明 Tier2 = channel-server 写 effective="channel" 标记即可，on-stop 无需改。\n')
const results = []
for (const [name, cfg] of scenarios) results.push(await scenario(name, cfg))

const expect = {
  'A 复现(mark=auto)': { reDisplayed: true, committed: true },     // 重显(= dup) + 已 commit
  'B Tier2(mark=channel)': { reDisplayed: false, committed: true }, // 不重显(无 dup) + 仍 commit(不丢读状态)
  'C 安全(channel 关)': { reDisplayed: true, committed: true },     // 全显示(无 channel，hook 全权) + commit
}
let allPass = true
for (const r of results) {
  const e = expect[r.name]
  const pass = r.reDisplayed === e.reDisplayed && r.committed === e.committed
  allPass &&= pass
  console.log(`${pass ? '✅' : '❌'} ${r.name.padEnd(26)} blocked=${r.blocked} reDisplayed=${r.reDisplayed} committed=${r.committed}  (期望 reDisplayed=${e.reDisplayed} committed=${e.committed})`)
}
console.log(`\n${allPass ? '✅ POC PASS' : '❌ POC FAIL'} — A 有重复 / B 重复消除且不丢 / C 降级安全`)
console.log('\n结论: Tier2 产品改动 = channel-server 在「落地可保证」时往标记写 effective="channel"(而非原样回显 config)。')
console.log('      golden-puma 的 on-stop 去重逻辑无需改动。未 patch 用户: 落地不保证 → 标记保持 "auto" → C 路降级，不丢消息。')
process.exit(allPass ? 0 : 1)
