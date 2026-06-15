// 锁承重原语 POC：在真实 FS 上压测 wx 互斥 / rename+读回校验 steal / fs.watch-unlink。
// 用法：node poc.mjs            （编排器，跑三个测试）
//       node poc.mjs --wx <lock> <atMs>            （子进程：屏障到 atMs 后 wx 抢建）
//       node poc.mjs --steal <lock> <tmpbase> <atMs>（子进程：屏障后 rename+读回校验偷锁）
import { writeFileSync, mkdirSync, rmSync, readFileSync, renameSync, watch, existsSync } from 'node:fs'
import { spawn, execSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { join, dirname } from 'node:path'

const self = fileURLToPath(import.meta.url)
const mode = process.argv[2]
const spin = (at) => { while (Date.now() < at) { /* busy barrier 求最大并发 */ } }

if (mode === '--wx') {
  const [, , , lock, at] = process.argv
  spin(Number(at))
  try { writeFileSync(lock, String(process.pid), { flag: 'wx' }); process.stdout.write('WIN') }
  catch (e) { process.stdout.write(e.code === 'EEXIST' ? 'LOSE' : 'ERR:' + e.code) }
  process.exit(0)
}
if (mode === '--steal') {
  const [, , , lock, tmpbase, at] = process.argv
  const tmp = `${tmpbase}.${process.pid}`
  spin(Number(at))
  try {
    writeFileSync(tmp, String(process.pid))
    renameSync(tmp, lock)                       // 原子替换
    const back = readFileSync(lock, 'utf8')      // 读回校验
    process.stdout.write(back === String(process.pid) ? 'WIN' : 'LOSE')
  } catch (e) { process.stdout.write('ERR:' + e.code) }
  process.exit(0)
}

// ===== 编排器 =====
const BOX = join(dirname(self), 'box')
rmSync(BOX, { recursive: true, force: true }); mkdirSync(BOX, { recursive: true })
const N = 24, ITERS = 40, BARRIER_MS = 500

function spawnN(args) {
  const at = Date.now() + BARRIER_MS
  const ps = []
  for (let i = 0; i < N; i++) {
    const p = spawn(process.execPath, [self, ...args, String(at)], { stdio: ['ignore', 'pipe', 'ignore'] })
    ps.push(new Promise((res) => { let o = ''; p.stdout.on('data', (d) => o += d); p.on('close', () => res(o.trim())) }))
  }
  return Promise.all(ps)
}

console.log('== FS 类型 ==')
try { console.log('  ' + execSync(`stat -f -c '%T' "${BOX}"`).toString().trim() + '  @ ' + BOX) } catch { console.log('  (stat -f 不可用)') }

// Test 1: wx 互斥
let v1 = 0, errs1 = 0
for (let it = 0; it < ITERS; it++) {
  const lock = join(BOX, 'wx.lock'); rmSync(lock, { force: true })
  const r = await spawnN(['--wx', lock])
  const wins = r.filter((x) => x === 'WIN').length
  errs1 += r.filter((x) => x.startsWith('ERR')).length
  if (wins !== 1) { v1++; console.log(`  [wx] iter${it}: wins=${wins} ✗`) }
}
console.log(`Test1 wx 互斥: ${ITERS}×${N} → 违例(胜者≠1)=${v1}, ERR=${errs1}  ${v1 === 0 ? '✅' : '❌'}`)

// Test 2: rename+读回校验 steal（预置"死锁"，N 偷）
let v2 = 0, errs2 = 0
for (let it = 0; it < ITERS; it++) {
  const lock = join(BOX, 'steal.lock')
  writeFileSync(lock, 'DEAD-HOLDER')                 // 预置陈旧持有者
  const r = await spawnN(['--steal', lock, join(BOX, 'steal.tmp')])
  const wins = r.filter((x) => x === 'WIN').length
  errs2 += r.filter((x) => x.startsWith('ERR')).length
  if (wins !== 1) { v2++; console.log(`  [steal] iter${it}: wins=${wins} ✗`) }
}
console.log(`Test2 rename+读回 steal: ${ITERS}×${N} → 违例(胜者≠1)=${v2}, ERR=${errs2}  ${v2 === 0 ? '✅' : '❌'}`)

// Test 3: fs.watch 对 unlink 的可靠性 + 延迟
let fired = 0, missed = 0, totMs = 0
for (let it = 0; it < 20; it++) {
  const f = join(BOX, `w${it}.lock`); writeFileSync(f, 'x')
  const t0 = Date.now()
  const got = await new Promise((res) => {
    const w = watch(BOX, () => { if (!existsSync(f)) { w.close(); res(true) } })
    setTimeout(() => spawn(process.execPath, ['-e', `require('fs').unlinkSync(${JSON.stringify(f)})`]), 30)
    setTimeout(() => { try { w.close() } catch {} ; res(false) }, 2000)
  })
  if (got) { fired++; totMs += Date.now() - t0 } else missed++
}
console.log(`Test3 fs.watch-unlink: 触发=${fired}/20, 漏=${missed}, 均延迟=${fired ? Math.round(totMs / fired) : '-'}ms  ${missed === 0 ? '✅' : '⚠️'}`)

rmSync(BOX, { recursive: true, force: true })
console.log('\n结论：三项全 ✅ 则锁承重原语在本 FS 上成立，可放心建全特性；任一 ❌ 须改设计或按 §9 拒绝该 FS。')
