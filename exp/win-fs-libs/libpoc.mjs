// exp/win-fs-libs/libpoc.mjs
// ─────────────────────────────────────────────────────────────────────────────
// 验证「成熟跨平台库」是否满足 neighbors 在 Windows/NTFS 上的两个真实需求：
//   R1 单胜出仲裁（claim/lock）—— proper-lockfile(mkdir) / lockfile(wx)
//   R2 atomicWrite 抗并发读者（堵 EPERM）—— write-file-atomic / +graceful-fs / fast-write-atomic
// 同一脚本在 ext4(POSIX 基线) 与 ntfs-win32(真机) 跑；多进程真竞争 + 屏障 + 握手，沿用 poc.mjs 方法。
// CJS 库经 createRequire 从 .mjs 加载。
// 用法： node libpoc.mjs run <scratchDir> <label>
// ─────────────────────────────────────────────────────────────────────────────
import { writeFileSync, readFileSync, openSync, closeSync, existsSync, mkdirSync, rmSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)

const SELF = process.argv[1], NODE = process.execPath
const mode = process.argv[2]
const arg = (n) => { const i = process.argv.indexOf(n); return i >= 0 ? process.argv[i + 1] : undefined }
const errCode = (e) => (e && e.code) || (e && e.message) || String(e)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const busyUntil = (t) => { while (Date.now() < t) { /* spin */ } }
const emit = (o) => process.stdout.write(JSON.stringify(o) + '\n')

// ── R1 worker：用指定库尝试获取锁（retries:0），抢到则 HOLD 住一段窗口再退（否则会在退出时自动释放，
//    导致错峰串行获取被误计为多胜）。报告 是否抢到。──
if (mode === 'acq') {
  const lib = arg('--lib'), res = arg('--res'), hold = Number(arg('--hold') || 1000); busyUntil(Number(arg('--at')))
  try {
    if (lib === 'proper-lockfile') {
      const lockfile = require('proper-lockfile')
      await lockfile.lock(res, { realpath: false, retries: 0 }) // mkdir 原子；被占→ELOCKED
    } else if (lib === 'lockfile') {
      const lf = require('lockfile')
      await new Promise((resolve, reject) => lf.lock(res, {}, (e) => e ? reject(e) : resolve())) // wx；被占→EEXIST
    }
    const t0 = Date.now(); while (Date.now() - t0 < hold) { /* 持锁穿过测量窗口 */ }
    emit({ ok: true, pid: process.pid })
  } catch (e) { emit({ ok: false, err: errCode(e) }) }
  process.exit(0)
}
// ── R2 reader：打开 dest 持句柄 holdMs（制造 EPERM 窗口），就绪写 .ready ──
else if (mode === 'hold') {
  const path = arg('--path'), hold = Number(arg('--hold'))
  let fd
  try {
    fd = openSync(path, 'r'); readFileSync(fd)
    writeFileSync(path + '.ready', '1')
    const t0 = Date.now(); while (Date.now() - t0 < hold) { /* 持句柄 */ }
    closeSync(fd); emit({ ok: true })
  } catch (e) { try { closeSync(fd) } catch {} ; emit({ ok: false, err: errCode(e) }) }
  process.exit(0)
}
else if (mode === 'run') { await runAll(arg2(process.argv[3]), process.argv[4] || 'unknown') }
else { console.error('用法: node libpoc.mjs run <scratchDir> <label>'); process.exit(2) }
function arg2(v) { if (!v) { console.error('缺少 scratchDir'); process.exit(2) } return v }

function spawnN(n, args, cwd) {
  return Promise.all(Array.from({ length: n }, (_, i) => new Promise((resolve) => {
    let out = ''
    const p = spawn(NODE, [SELF, ...args, '--idx', String(i)], { cwd, stdio: ['ignore', 'pipe', 'ignore'] })
    p.stdout.on('data', (d) => { out += d })
    p.on('close', () => { try { resolve(JSON.parse(out.trim().split('\n').pop())) } catch { resolve({ ok: false, err: 'no-output', raw: out.slice(0, 80) }) } })
  })))
}

async function runAll(dir, label) {
  rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true })
  const meta = { label, platform: process.platform, node: process.version }
  const results = {}
  // R1 单胜出
  results['R1a_proper-lockfile_single-winner'] = await r1(dir, 'proper-lockfile')
  results['R1b_lockfile_single-winner'] = await r1(dir, 'lockfile')
  // R2 atomicWrite 抗并发读者
  results['R2a_write-file-atomic_plain'] = await r2(dir, 'wfa')
  results['R2b_write-file-atomic_gracefulfs'] = await r2(dir, 'wfa-graceful')
  results['R2c_graceful-fs_rename_direct'] = await r2(dir, 'graceful-rename')
  results['R2d_write-file-atomic_SYNC'] = await r2(dir, 'wfa-sync')
  results['R2e_fast-write-atomic'] = await r2(dir, 'fwa')
  // 对照：内联自定义重试（无条件重试 EPERM，不抄 graceful-fs 的 dest-ENOENT 守卫）——这是唯一能过 replace-existing 的写法
  results['R2f_inline_custom_retry'] = await r2(dir, 'custom-retry')

  const report = { meta, results }
  const outDir = join(dir, 'results'); mkdirSync(outDir, { recursive: true })
  const outFile = join(outDir, `libresult.${label}.json`)
  writeFileSync(outFile, JSON.stringify(report, null, 2))
  printHuman(report, outFile)
}

// R1：N 进程抢同一锁（retries:0）→ 期望恰好 1 胜
async function r1(dir, lib) {
  const N = 8
  // proper-lockfile：锁 res，自动建 res+'.lock'（mkdir）——需 res 存在且同目录可写。
  // lockfile：把目标路径本身当 wx 锁文件——须传一个「不存在」的锁路径，勿预建。
  let res
  if (lib === 'proper-lockfile') { res = join(dir, 'r1.pl.res'); writeFileSync(res, 'x') }
  else { res = join(dir, 'r1.lf.lock') } // lockfile：不预建
  const at = Date.now() + 2500 // 大屏障吸收 CJS-load 冷启动，确保真同时（否则错峰串行+退出自动释放→误计多胜）
  const rows = await spawnN(N, ['acq', '--lib', lib, '--res', res, '--at', String(at), '--hold', '1200'], dir)
  const winners = rows.filter((r) => r.ok).length
  const losers = rows.filter((r) => !r.ok)
  return { lib, N, winners, losers: losers.length, pass: winners === 1,
    sampleErr: losers[0]?.err ?? null }
}

// R2：reader 持 dest 句柄时，writer 用库写 → 是否避开 EPERM
async function r2(dir, variant) {
  const dest = join(dir, `r2.${variant}.json`), ready = dest + '.ready'
  writeFileSync(dest, JSON.stringify({ v: 0 }))
  try { rmSync(ready) } catch {}
  const holder = spawn(NODE, [SELF, 'hold', '--path', dest, '--hold', '1200'], { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'] })
  const holderClosed = new Promise((r) => holder.on('close', r)) // 在写之前就挂监听，避免 close 早于挂载（R2f 重试耗时≈hold 时触发）
  const t0 = Date.now(); while (!existsSync(ready) && Date.now() - t0 < 3000) { await sleep(10) }
  const openedInTime = existsSync(ready)
  let write
  try {
    const payload = JSON.stringify({ v: 99 })
    if (variant === 'wfa') {
      const wfa = require('write-file-atomic')
      await wfa(dest, payload)
    } else if (variant === 'wfa-graceful') {
      const gfs = require('graceful-fs'); gfs.gracefulify(require('fs')) // 打补丁全局 fs.rename
      const wfa = require('write-file-atomic')
      await wfa(dest, payload)
    } else if (variant === 'graceful-rename') {
      const gfs = require('graceful-fs')
      const tmp = dest + '.tmp'; writeFileSync(tmp, payload)
      await new Promise((res, rej) => gfs.rename(tmp, dest, (e) => e ? rej(e) : res())) // 补丁版 rename（重试 EPERM）
    } else if (variant === 'wfa-sync') {
      const wfa = require('write-file-atomic')
      wfa.sync(dest, payload) // 同步：renameSync 不被 graceful-fs 重试
    } else if (variant === 'fwa') {
      const fwa = require('fast-write-atomic')
      await new Promise((res, rej) => fwa(dest, Buffer.from(payload), (e) => e ? rej(e) : res()))
    } else if (variant === 'custom-retry') {
      // 写 tmp 后无条件重试 EPERM/EACCES/EBUSY（关键：不像 graceful-fs 那样要求 dest ENOENT——
      // 我们是 replace-existing，dest 恒在，graceful-fs 会立即放弃）。读者句柄释放后即成功。
      const tmp = dest + '.tmp'; writeFileSync(tmp, payload)
      const deadline = Date.now() + 5000
      for (let backoff = 5; ; backoff = Math.min(Math.floor(backoff * 1.6), 100)) {
        try { renameSync(tmp, dest); break }
        catch (e) {
          if (!['EPERM', 'EACCES', 'EBUSY'].includes(e.code) || Date.now() >= deadline) throw e
          await sleep(backoff)
        }
      }
    }
    write = { ok: true }
  } catch (e) { write = { ok: false, err: errCode(e) } }
  await holderClosed
  const finalV = (() => { try { return JSON.parse(readFileSync(dest, 'utf8')).v } catch { return 'ERR' } })()
  return { variant, openedInTime, write, finalValue: finalV, pass: write.ok === true && finalV === 99 }
}

function printHuman(report, outFile) {
  const { meta, results } = report
  console.log(`\n══ Lib POC ══ [${meta.label}]  platform=${meta.platform} node=${meta.node}`)
  let all = true
  for (const [k, v] of Object.entries(results)) {
    const ok = v.pass === true; all = all && ok
    const o = { ...v }; delete o.pass; delete o.lib; delete o.variant
    const s = JSON.stringify(o); const line = s.length > 150 ? s.slice(0, 147) + '…' : s
    console.log(`   ${ok ? '✅' : '❌'} ${k.padEnd(36)} ${ok ? 'PASS' : 'FAIL'}  ${line}`)
  }
  console.log(`   ─────  ${all ? '✅ 全通过' : '❌ 有失败'} → ${outFile}\n`)
}
