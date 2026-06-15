// 候选对比 POC：mkdir 互斥（另一种被广泛保证的原子获取原语，比 O_EXCL 更跨 FS 健壮）。
import { mkdirSync, rmSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { join, dirname } from 'node:path'
const self = fileURLToPath(import.meta.url)
const spin = (at) => { while (Date.now() < at) {} }
if (process.argv[2] === '--mkdir') {
  const [, , , d, at] = process.argv; spin(Number(at))
  try { mkdirSync(d); process.stdout.write('WIN') }
  catch (e) { process.stdout.write(e.code === 'EEXIST' ? 'LOSE' : 'ERR:' + e.code) }
  process.exit(0)
}
const BOX = join(dirname(self), 'box3'); rmSync(BOX, { recursive: true, force: true }); mkdirSync(BOX, { recursive: true })
const N = 24, ITERS = 60, BARRIER_MS = 500
function spawnN(args) {
  const at = Date.now() + BARRIER_MS, ps = []
  for (let i = 0; i < N; i++) { const p = spawn(process.execPath, [self, ...args, String(at)], { stdio: ['ignore', 'pipe', 'ignore'] }); ps.push(new Promise((r) => { let o = ''; p.stdout.on('data', (d) => o += d); p.on('close', () => r(o.trim())) })) }
  return Promise.all(ps)
}
let viol = 0, errs = 0
for (let it = 0; it < ITERS; it++) {
  const d = join(BOX, 'm.lockdir'); rmSync(d, { recursive: true, force: true })
  const r = await spawnN(['--mkdir', d]); const wins = r.filter((x) => x === 'WIN').length
  errs += r.filter((x) => x.startsWith('ERR')).length
  if (wins !== 1) { viol++; console.log(`  iter${it}: wins=${wins} ✗`) }
}
console.log(`mkdir 互斥: ${ITERS}×${N} → 违例(胜者≠1)=${viol}, ERR=${errs}  ${viol === 0 ? '✅' : '❌'}`)
rmSync(BOX, { recursive: true, force: true })
