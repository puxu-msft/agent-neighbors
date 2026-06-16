// exp/win-fs-poc/poc.mjs
// ─────────────────────────────────────────────────────────────────────────────
// Windows/NTFS 文件系统原语 POC —— 验证 neighbors 存储抽象（common/lib/storage/fs/*）
// 所依赖的 POSIX 原子语义在 Win32（libuv）下是否仍成立。
//
// 同一份脚本在三种执行面跑：
//   - ext4   : WSL 原生 node（POSIX 基线/对照）
//   - ntfs   : Windows 原生 node.exe（process.platform==='win32'，真 NTFS via libuv）—— 真正目标
//   - drvfs  : WSL node 操作 /mnt/c（9p 翻译层，文档明令禁区）
//
// 设计要点：
//   * 真·多进程竞争 —— 自旋 spawn 自身（process.execPath）拉起 worker 子进程，
//     而非单进程内 async，才能复现"多个独立 OS 会话竞争同一文件"的真实场景。
//   * 屏障对齐 —— worker 忙等到同一墙钟时刻 (--at) 再触发临界操作，最大化 race 重叠。
//   * 握手就绪 —— "持有者打开文件并保持句柄"类测试用 .ready 哨兵文件协调时序。
//   * 纯 node: 内建、零依赖、单文件，便于拷到任意 Windows 机直接 `node poc.mjs run <dir>`。
//
// 用法：
//   node poc.mjs run <scratchDir> [label]      # 编排：跑全部 T1..T7，输出 JSON+人读摘要
//   node poc.mjs <worker-mode> ...args         # 内部：被 run 自旋拉起的 worker，勿手动调
// ─────────────────────────────────────────────────────────────────────────────
import {
  writeFileSync, readFileSync, renameSync, unlinkSync, mkdirSync, rmSync,
  openSync, closeSync, existsSync, readdirSync,
} from 'node:fs'
import { join } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'

const SELF = process.argv[1]
const NODE = process.execPath
const mode = process.argv[2]

// ── 小工具 ───────────────────────────────────────────────────────────────────
const arg = (name) => { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : undefined }
const errCode = (e) => (e && e.code) || (e && e.message) || String(e)
function busyWaitUntil(epochMs) { while (Date.now() < epochMs) { /* spin */ } }
function emit(obj) { process.stdout.write(JSON.stringify(obj) + '\n') } // worker 单行 JSON 协议
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)) }

// 拉起 N 个 worker，收集各自单行 JSON 结果。cwd 给 Windows 真实目录以避开 UNC cwd 告警。
function spawnWorkers(n, args, cwd) {
  const kids = []
  for (let i = 0; i < n; i++) {
    kids.push(new Promise((resolve) => {
      let out = ''
      const p = spawn(NODE, [SELF, ...args, '--idx', String(i)], { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
      p.stdout.on('data', (d) => { out += d })
      p.on('close', () => { try { resolve(JSON.parse(out.trim().split('\n').pop())) } catch { resolve({ ok: false, err: 'no-output', raw: out }) } })
    }))
  }
  return Promise.all(kids)
}

// ── worker 模式 ──────────────────────────────────────────────────────────────
// w-excl: 屏障后尝试 O_EXCL 独占建文件
if (mode === 'w-excl') {
  const path = arg('--path'); busyWaitUntil(Number(arg('--at')))
  try { writeFileSync(path, String(process.pid), { flag: 'wx' }); emit({ ok: true, pid: process.pid }) }
  catch (e) { emit({ ok: false, err: errCode(e) }) }
  process.exit(0)
}
// w-rename: 屏障后把 src 原子搬到唯一 cap 名（capture-rename，源独占）
else if (mode === 'w-rename') {
  const src = arg('--src'), capdir = arg('--capdir'); busyWaitUntil(Number(arg('--at')))
  const cap = join(capdir, `cap.${process.pid}.${arg('--idx')}`)
  try { renameSync(src, cap); emit({ ok: true, pid: process.pid }); try { unlinkSync(cap) } catch {} }
  catch (e) { emit({ ok: false, err: errCode(e) }) }
  process.exit(0)
}
// w-hold-read: 打开 dest 读取并保持句柄 holdMs（模拟 readJson 期间另一进程改写/删除）。
// 就绪后写 .ready 哨兵，便于 mutator 等到"句柄确已打开"再动手。
else if (mode === 'w-hold-read') {
  const path = arg('--path'), holdMs = Number(arg('--hold'))
  let fd
  try {
    fd = openSync(path, 'r')
    const buf = readFileSync(fd) // 先读一次（持 fd）
    writeFileSync(path + '.ready', '1')
    const t0 = Date.now()
    while (Date.now() - t0 < holdMs) { /* 保持句柄打开 */ }
    let after = null
    try { after = readFileSync(fd).toString() } catch (e) { after = 'READ_AFTER_ERR:' + errCode(e) }
    closeSync(fd)
    emit({ ok: true, firstLen: buf.length, after })
  } catch (e) { try { closeSync(fd) } catch {}; emit({ ok: false, err: errCode(e) }) }
  process.exit(0)
}
// w-sleep: 仅存活 ms 后退出（供 kill(pid,0) 验活）
else if (mode === 'w-sleep') {
  setTimeout(() => process.exit(0), Number(arg('--ms')))
}
// w-read-loop: 在 durMs 内疯狂读 dest，统计 撕裂/空/解析失败/各值计数
else if (mode === 'w-read-loop') {
  const path = arg('--path'), dur = Number(arg('--dur'))
  const t0 = Date.now()
  let reads = 0, torn = 0, empty = 0, enoent = 0
  const seen = new Set()
  while (Date.now() - t0 < dur) {
    reads++
    try {
      const s = readFileSync(path, 'utf8')
      if (s.length === 0) { empty++; continue }
      try { const o = JSON.parse(s); seen.add(o.v) } catch { torn++ }
    } catch (e) { if (errCode(e) === 'ENOENT') enoent++; else torn++ }
  }
  emit({ ok: true, reads, torn, empty, enoent, seen: [...seen].sort((a, b) => a - b) })
  process.exit(0)
}
// w-claim: 屏障后把 from 原子搬到固定目标名 to（等价 store.moveMessage 的消息 claim 单胜出）
else if (mode === 'w-claim') {
  const from = arg('--from'), to = arg('--to'); busyWaitUntil(Number(arg('--at')))
  try { renameSync(from, to); emit({ ok: true, pid: process.pid }) }
  catch (e) { emit({ ok: false, err: errCode(e) }) }
  process.exit(0)
}

// ── 编排器 ───────────────────────────────────────────────────────────────────
else if (mode === 'run') {
  const dir = arg2(process.argv[3])
  const label = process.argv[4] || 'unknown'
  await runAll(dir, label)
} else {
  console.error('用法: node poc.mjs run <scratchDir> [label]')
  process.exit(2)
}

function arg2(v) { if (!v) { console.error('缺少 scratchDir'); process.exit(2) } return v }

async function runAll(dir, label) {
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  const meta = { label, platform: process.platform, node: process.version, dir, ts: new Date().toISOString() }
  const results = {}
  results.T1_oexcl_race = await t1(dir)
  results.T2_capture_rename_race = await t2(dir)
  results.T3_overwrite_rename = await t3(dir)
  results.T4_rename_over_open_reader = await t4(dir)
  results.T5_read_during_replace = await t5(dir)
  results.T6_kill_pid0 = await t6(dir)
  results.T7_unlink_open_reader = await t7(dir)
  results.T8_claim_race_fixed_dest = await t8(dir)

  const report = { meta, results }
  // 原始 JSON 落盘 results/
  const outDir = join(dir, 'results'); mkdirSync(outDir, { recursive: true })
  const outFile = join(outDir, `result.${label}.json`)
  writeFileSync(outFile, JSON.stringify(report, null, 2))
  printHuman(report, outFile)
}

// T1：N 进程 O_EXCL 抢建同一文件 → 恰好 1 胜
async function t1(dir) {
  const N = 8, path = join(dir, 't1.lock')
  const at = Date.now() + 400
  const res = await spawnWorkers(N, ['w-excl', '--path', path, '--at', String(at)], dir)
  const winners = res.filter((r) => r.ok).length
  const losers = res.filter((r) => !r.ok)
  const allEexist = losers.every((r) => /EEXIST/.test(r.err || ''))
  return { N, winners, losers: losers.length, allLosersEEXIST: allEexist,
    pass: winners === 1 && allEexist, sampleErr: losers[0]?.err ?? null }
}

// T2：先建文件，N 进程 capture-rename 抢搬 → 恰好 1 胜，余者 ENOENT
async function t2(dir) {
  const N = 8, src = join(dir, 't2.lock'), capdir = join(dir, 't2cap')
  mkdirSync(capdir, { recursive: true }); writeFileSync(src, 'x')
  const at = Date.now() + 400
  const res = await spawnWorkers(N, ['w-rename', '--src', src, '--capdir', capdir, '--at', String(at)], dir)
  const winners = res.filter((r) => r.ok).length
  const losers = res.filter((r) => !r.ok)
  const allEnoent = losers.every((r) => /ENOENT/.test(r.err || ''))
  return { N, winners, losers: losers.length, allLosersENOENT: allEnoent,
    pass: winners === 1 && allEnoent, sampleErr: losers[0]?.err ?? null }
}

// T3：rename 覆盖已存在目标（atomicWriteJson 语义），无并发读者
async function t3(dir) {
  const dest = join(dir, 't3.json'), tmp = dest + '.tmp.' + process.pid
  writeFileSync(dest, JSON.stringify({ v: 0 }))
  writeFileSync(tmp, JSON.stringify({ v: 1 }))
  try {
    renameSync(tmp, dest)
    const v = JSON.parse(readFileSync(dest, 'utf8')).v
    return { pass: v === 1, replacedValue: v }
  } catch (e) { return { pass: false, err: errCode(e) } }
}

// T4（高危）：读者进程打开 dest 并保持句柄；此时 mutator rename 覆盖 dest。
// POSIX：rename 成功（读者旧句柄继续看旧 inode）。Win32：可能 EPERM/EACCES 共享冲突。
async function t4(dir) {
  const dest = join(dir, 't4.json'), ready = dest + '.ready'
  writeFileSync(dest, JSON.stringify({ v: 0 }))
  try { unlinkSync(ready) } catch {}
  const holder = spawn(NODE, [SELF, 'w-hold-read', '--path', dest, '--hold', '1200'], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] })
  let hout = ''; holder.stdout.on('data', (d) => { hout += d })
  // 等读者句柄确已打开
  const t0 = Date.now(); while (!existsSync(ready) && Date.now() - t0 < 3000) { await sleep(10) }
  const openedInTime = existsSync(ready)
  // mutator：在读者持句柄窗口内 rename 覆盖
  const tmp = dest + '.tmp'; writeFileSync(tmp, JSON.stringify({ v: 99 }))
  let mut
  try { renameSync(tmp, dest); mut = { ok: true } }
  catch (e) { mut = { ok: false, err: errCode(e) }; try { unlinkSync(tmp) } catch {} }
  await new Promise((r) => holder.on('close', r))
  let holderRes = null; try { holderRes = JSON.parse(hout.trim().split('\n').pop()) } catch {}
  const finalV = (() => { try { return JSON.parse(readFileSync(dest, 'utf8')).v } catch { return 'ERR' } })()
  return { openedInTime, renameOverOpen: mut, holder: holderRes, finalValue: finalV,
    pass: mut.ok === true && finalV === 99, note: 'Win32 若 mut.ok=false 即共享冲突暴露' }
}

// T5（高危）：writer 连续 rename-replace M 次；reader 进程并发疯读 → 不得撕裂/空/解析失败
async function t5(dir) {
  const dest = join(dir, 't5.json'), dur = 1500
  writeFileSync(dest, JSON.stringify({ v: 0 }))
  const readerP = spawnWorkers(1, ['w-read-loop', '--path', dest, '--dur', String(dur)], dir)
  // writer 循环
  const t0 = Date.now(); let i = 0; let writeErr = null
  while (Date.now() - t0 < dur - 100) {
    i++
    const tmp = dest + '.tmp.' + (i % 3)
    try { writeFileSync(tmp, JSON.stringify({ v: i })); renameSync(tmp, dest) }
    catch (e) { writeErr = errCode(e); try { unlinkSync(tmp) } catch {} ; break }
  }
  const [reader] = await readerP
  return { writes: i, writeErr, reader,
    pass: !!reader && reader.torn === 0 && reader.empty === 0 && reader.enoent === 0 && writeErr === null,
    note: 'torn/empty/enoent>0 即读者看到撕裂/中间态' }
}

// T6：process.kill(pid,0) 验活 —— 活进程→true；死进程/虚构 pid→ESRCH
async function t6(dir) {
  const kid = spawn(NODE, [SELF, 'w-sleep', '--ms', '2000'], { cwd: dir, stdio: 'ignore' })
  await sleep(300)
  let aliveOk = false, deadOk = false, ghostOk = false
  try { process.kill(kid.pid, 0); aliveOk = true } catch {}
  kid.kill('SIGKILL'); await new Promise((r) => kid.on('close', r)); await sleep(100)
  try { process.kill(kid.pid, 0); deadOk = false } catch (e) { deadOk = errCode(e) === 'ESRCH' }
  try { process.kill(2 ** 30, 0); ghostOk = false } catch (e) { ghostOk = errCode(e) === 'ESRCH' || errCode(e) === 'EPERM' }
  return { aliveDetected: aliveOk, deadIsESRCH: deadOk, ghostRejected: ghostOk,
    pass: aliveOk && deadOk && ghostOk }
}

// T7（高危）：读者持 dest 句柄；mutator unlink dest。POSIX：成功且立即消失（句柄仍可读）。
// Win32：可能 EPERM/EBUSY，或 POSIX-delete（标记删除、句柄关后才消失）。
async function t7(dir) {
  const dest = join(dir, 't7.json'), ready = dest + '.ready'
  writeFileSync(dest, JSON.stringify({ v: 0 }))
  try { unlinkSync(ready) } catch {}
  const holder = spawn(NODE, [SELF, 'w-hold-read', '--path', dest, '--hold', '1200'], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] })
  let hout = ''; holder.stdout.on('data', (d) => { hout += d })
  const t0 = Date.now(); while (!existsSync(ready) && Date.now() - t0 < 3000) { await sleep(10) }
  let mut, goneImmediately = null
  try { unlinkSync(dest); mut = { ok: true }; goneImmediately = !existsSync(dest) }
  catch (e) { mut = { ok: false, err: errCode(e) } }
  await new Promise((r) => holder.on('close', r))
  let holderRes = null; try { holderRes = JSON.parse(hout.trim().split('\n').pop()) } catch {}
  return { unlinkOverOpen: mut, goneImmediately, holder: holderRes,
    pass: mut.ok === true, note: 'Win32 若 ok=false 即删除被开句柄阻塞；goneImmediately=false 为 POSIX-delete 延迟' }
}

// T8（高危·投递关键）：N 进程把 from/<id> 抢搬到固定 cur/<id>（moveMessage 单胜出语义）。
// POSIX：恰好 1 OK，余 ENOENT。Win32：rename 非可靠单胜出仲裁 —— 多进程同报 OK 但仅 1 条落地 → 重复投递。
async function t8(dir) {
  const N = 8
  const fromDir = join(dir, 't8new'), curDir = join(dir, 't8cur')
  mkdirSync(fromDir, { recursive: true }); mkdirSync(curDir, { recursive: true })
  const id = 'MSG01', from = join(fromDir, id + '.json'), to = join(curDir, id + '.json')
  writeFileSync(from, JSON.stringify({ id }))
  const at = Date.now() + 400
  const res = await spawnWorkers(N, ['w-claim', '--from', from, '--to', to, '--at', String(at)], dir)
  const okCount = res.filter((r) => r.ok).length
  const landed = existsSync(to) ? 1 : 0
  return { N, reportedOk: okCount, landedInCur: landed,
    pass: okCount === 1 && landed === 1,
    note: 'reportedOk>1 而 landed=1 即 rename 非可靠单胜出 → 消息重复投递' }
}

// ── 人读摘要 ─────────────────────────────────────────────────────────────────
function printHuman(report, outFile) {
  const { meta, results } = report
  console.log(`\n══ Windows FS POC ══ [${meta.label}]  platform=${meta.platform} node=${meta.node}`)
  console.log(`   scratch=${meta.dir}`)
  let allPass = true
  for (const [k, v] of Object.entries(results)) {
    const ok = v.pass === true
    allPass = allPass && ok
    console.log(`   ${ok ? '✅' : '❌'} ${k.padEnd(28)} ${ok ? 'PASS' : 'FAIL'}  ${oneLine(v)}`)
  }
  console.log(`   ─────`)
  console.log(`   ${allPass ? '✅ 全部通过' : '❌ 有失败项'} → 原始结果 ${outFile}\n`)
}
function oneLine(v) {
  const o = { ...v }; delete o.pass; delete o.note
  const s = JSON.stringify(o)
  return s.length > 160 ? s.slice(0, 157) + '…' : s
}
