// t2probe.mjs — 隔离复现 T2 capture-rename 竞争，逐 worker 打点诊断"8 winners"异象
import { writeFileSync, renameSync, unlinkSync, mkdirSync, existsSync, rmSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { spawn } from 'node:child_process'

const SELF = process.argv[1], NODE = process.execPath
const arg = (n) => { const i = process.argv.indexOf(n); return i >= 0 ? process.argv[i + 1] : undefined }

if (process.argv[2] === 'w') {
  const src = arg('--src'), capdir = arg('--capdir'), at = Number(arg('--at')), idx = arg('--idx')
  const startedAt = Date.now()
  const existedBefore = existsSync(src)
  while (Date.now() < at) { /* spin barrier */ }
  const firedAt = Date.now()
  const cap = join(capdir, `cap.${process.pid}.${idx}`)
  let res
  try { renameSync(src, cap); res = 'OK' } // 不 unlink，留证供编排器清点
  catch (e) { res = 'ERR:' + (e.code || e.message) }
  process.stdout.write(JSON.stringify({ idx, pid: process.pid, existedBefore, lateBy: firedAt - at, spawnLag: startedAt - at, res }) + '\n')
  process.exit(0)
}

// orchestrator
const dir = process.argv[3]
rmSync(dir, { recursive: true, force: true }); mkdirSync(join(dir, 'cap'), { recursive: true })
const src = join(dir, 'src.lock'), capdir = join(dir, 'cap')
writeFileSync(src, 'x')
const N = 8, at = Date.now() + 1500 // 更大屏障，吸收 Volta 冷启动
const kids = []
for (let i = 0; i < N; i++) {
  kids.push(new Promise((resolve) => {
    let out = ''
    const p = spawn(NODE, [SELF, 'w', '--src', src, '--capdir', capdir, '--at', String(at), '--idx', String(i)],
      { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'] })
    p.stdout.on('data', (d) => { out += d })
    p.on('close', () => { try { resolve(JSON.parse(out.trim().split('\n').pop())) } catch { resolve({ idx: i, res: 'NO-OUTPUT', raw: out.slice(0, 80) }) } })
  }))
}
const rows = await Promise.all(kids)
rows.sort((a, b) => Number(a.idx) - Number(b.idx))
console.log('src 最终是否还在:', existsSync(src))
for (const r of rows) console.log(JSON.stringify(r))
const wins = rows.filter((r) => r.res === 'OK').length
const caps = readdirSync(capdir)
console.log(`winners(报告 OK)=${wins}  (期望=1)`)
console.log(`cap 目录实际文件数=${caps.length}  (真实搬运了几个)  → ${JSON.stringify(caps)}`)
