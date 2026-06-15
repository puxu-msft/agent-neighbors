// 修正版 steal POC：steal = rename(共享陈旧锁 → 唯一捕获名)，源只能被移走一次 → 天然独占。
// 用法：node poc2.mjs / node poc2.mjs --capture <staleLock> <capBase> <lock> <atMs>
import { writeFileSync, mkdirSync, rmSync, renameSync, readFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { join, dirname } from 'node:path'

const self = fileURLToPath(import.meta.url)
const spin = (at) => { while (Date.now() < at) {} }

if (process.argv[2] === '--capture') {
  const [, , , stale, capBase, lock, at] = process.argv
  spin(Number(at))
  try {
    renameSync(stale, `${capBase}.${process.pid}`)   // 捕获：源只能被移走一次
  } catch (e) { process.stdout.write(e.code === 'ENOENT' ? 'LOSE' : 'ERR:' + e.code); process.exit(0) }
  // 捕获成功 → 独占 → wx 建新锁（应必成功）
  try { writeFileSync(lock, String(process.pid), { flag: 'wx' }); process.stdout.write('WIN') }
  catch (e) { process.stdout.write('CAPTURED-BUT-WX-FAIL:' + e.code) }
  process.exit(0)
}

const BOX = join(dirname(self), 'box2')
rmSync(BOX, { recursive: true, force: true }); mkdirSync(BOX, { recursive: true })
const N = 24, ITERS = 60, BARRIER_MS = 500

function spawnN(args) {
  const at = Date.now() + BARRIER_MS, ps = []
  for (let i = 0; i < N; i++) {
    const p = spawn(process.execPath, [self, ...args, String(at)], { stdio: ['ignore', 'pipe', 'ignore'] })
    ps.push(new Promise((res) => { let o = ''; p.stdout.on('data', (d) => o += d); p.on('close', () => res(o.trim())) }))
  }
  return Promise.all(ps)
}

let viol = 0, errs = 0, capWxFail = 0
for (let it = 0; it < ITERS; it++) {
  const stale = join(BOX, 'stale.lock'), lock = join(BOX, 'real.lock')
  writeFileSync(stale, 'DEAD-HOLDER'); rmSync(lock, { force: true })
  const r = await spawnN(['--capture', stale, join(BOX, 'cap'), lock])
  const wins = r.filter((x) => x === 'WIN').length
  errs += r.filter((x) => x.startsWith('ERR')).length
  capWxFail += r.filter((x) => x.startsWith('CAPTURED-BUT-WX')).length
  if (wins !== 1) { viol++; console.log(`  iter${it}: wins=${wins} ✗ (${r.filter(x=>x!=='LOSE').join(',')})`) }
}
console.log(`修正版 steal (capture-rename + wx): ${ITERS}×${N} → 违例(胜者≠1)=${viol}, ERR=${errs}, 捕获后wx失败=${capWxFail}  ${viol === 0 && capWxFail === 0 ? '✅ 独占成立' : '❌'}`)
rmSync(BOX, { recursive: true, force: true })
