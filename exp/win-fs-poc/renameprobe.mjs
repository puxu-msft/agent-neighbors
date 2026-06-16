// renameprobe.mjs — 坐实 Win32 rename 异象的机制，并刻画投递关键路径（moveMessage 风格 claim race）
import { writeFileSync, renameSync, mkdirSync, rmSync, readdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { spawn } from 'node:child_process'

const SELF = process.argv[1], NODE = process.execPath
const arg = (n) => { const i = process.argv.indexOf(n); return i >= 0 ? process.argv[i + 1] : undefined }

// claim worker：把 from/<id>.json 原子搬到 cur/<id>.json（固定目标名，等价 store.moveMessage）
if (process.argv[2] === 'claim') {
  const from = arg('--from'), to = arg('--to'), at = Number(arg('--at'))
  while (Date.now() < at) { /* barrier */ }
  let res
  try { renameSync(from, to); res = 'OK' } catch (e) { res = 'ERR:' + (e.code || e.message) }
  process.stdout.write(JSON.stringify({ pid: process.pid, res }) + '\n'); process.exit(0)
}

const dir = process.argv[3]
rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true })

// ── A. 确定性：rename 不存在的源 → POSIX 抛 ENOENT；Win32 行为？（机制烟枪）──────────
const ghost = join(dir, 'does-not-exist.json'), ghostDest = join(dir, 'ghost-dest.json')
let detA
try { renameSync(ghost, ghostDest); detA = `OK(no-throw)  destCreated=${existsSync(ghostDest)}` }
catch (e) { detA = 'THROW:' + (e.code || e.message) }
console.log(`A. rename(不存在的源):  ${detA}`)

// ── B. claim race（固定目标名，N 进程抢搬同一 from→同一 to，等价消息 claim 单胜出）─────
const N = 8
const fromDir = join(dir, 'new'), curDir = join(dir, 'cur')
mkdirSync(fromDir, { recursive: true }); mkdirSync(curDir, { recursive: true })
const id = 'MSG01', from = join(fromDir, id + '.json'), to = join(curDir, id + '.json')
writeFileSync(from, JSON.stringify({ id }))
const at = Date.now() + 1500
const kids = []
for (let i = 0; i < N; i++) {
  kids.push(new Promise((resolve) => {
    let out = ''
    const p = spawn(NODE, [SELF, 'claim', '--from', from, '--to', to, '--at', String(at)], { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'] })
    p.stdout.on('data', (d) => { out += d })
    p.on('close', () => { try { resolve(JSON.parse(out.trim().split('\n').pop())) } catch { resolve({ res: 'NO-OUTPUT' }) } })
  }))
}
const rows = await Promise.all(kids)
const okCount = rows.filter((r) => r.res === 'OK').length
const landed = existsSync(to) ? 1 : 0
console.log(`B. claim race:  报告 OK 的进程数=${okCount}  (期望=1)  cur 实际落地消息=${landed}`)
console.log(`   → 若 OK>1 而 landed=1：多个会话都"以为"领到同一条消息 → 重复投递/重复处理`)
for (const r of rows) console.log('   ', JSON.stringify(r))
