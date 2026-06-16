import { writeFileSync, renameSync, readFileSync, readdirSync, mkdirSync, unlinkSync } from 'node:fs'
import { join, dirname } from 'node:path'

const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])
// Win32/NTFS：rename(tmp→dest) 在有读者持有 dest 时瞬时抛 EPERM/EACCES/EBUSY；短退避重试（同步）。
// POSIX：rename 原子覆盖，永不进重试分支（零成本）。详见 spec「Windows 注意事项」。
export function renameWithRetry(from, to, deadlineMs = 2000) {
  const end = Date.now() + deadlineMs
  for (;;) {
    try { renameSync(from, to); return }
    catch (e) {
      // 无条件重试到 deadline（去 graceful-fs 的 dest-ENOENT 守卫——我们是 replace-existing，dest 恒在，graceful-fs 会一 stat 就放弃）。
      if (!RENAME_RETRY_CODES.has(e.code) || Date.now() >= end) throw e
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20) // 同步退避 20ms，读者释放句柄即成
    }
  }
}

export function writeMessage(dir, tmpDir, obj) {
  mkdirSync(tmpDir, { recursive: true })
  mkdirSync(dir, { recursive: true })
  const name = `${obj.id}.json`
  const tmp = join(tmpDir, name)
  writeFileSync(tmp, JSON.stringify(obj))
  try { renameSync(tmp, join(dir, name)) }
  catch (e) { try { unlinkSync(tmp) } catch { /* noop */ } throw e } // 抛错清 tmp，防泄漏
}
export function listMessages(dir) {
  let names
  try { names = readdirSync(dir) } catch { return [] }
  const out = []
  for (const n of names.filter((x) => x.endsWith('.json')).sort()) {
    try { out.push(JSON.parse(readFileSync(join(dir, n), 'utf8'))) } catch { /* 跳过坏文件 */ }
  }
  return out
}
export function moveMessage(fromDir, toDir, id) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(id)) return false // 防 id 含路径穿越字符
  const name = `${id}.json`
  try { mkdirSync(toDir, { recursive: true }); renameSync(join(fromDir, name), join(toDir, name)); return true } catch { return false }
}
export function atomicWriteJson(file, obj) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.tmp.${process.pid}`
  writeFileSync(tmp, JSON.stringify(obj))
  try { renameWithRetry(tmp, file) }
  catch (e) { try { unlinkSync(tmp) } catch { /* noop */ } throw e } // 抛错清 tmp，防泄漏（jade-vole）
}
// O_EXCL 原子建（锁获取用）：存在即返回 false 不覆盖；区别于 atomicWriteJson（覆盖语义）。POC 实测原子独占。
export function createJsonExclusive(file, obj) {
  mkdirSync(dirname(file), { recursive: true })
  try { writeFileSync(file, JSON.stringify(obj), { flag: 'wx' }); return true }
  catch (e) { if (e.code === 'EEXIST') return false; throw e }
}
export function readJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return null }
}
export function maxId(dir) {
  let names
  try { names = readdirSync(dir) } catch { return null }
  let m = null
  for (const n of names) {
    if (!n.endsWith('.json')) continue
    const id = n.slice(0, -5)
    if (m === null || id > m) m = id
  }
  return m
}
// 消息短引用：取 ULID 末 6 位作为人类可引用的编号（线程化用）。短 id 原样；空→''。
export function shortRef(id) {
  return typeof id === 'string' && id.length > 6 ? id.slice(-6) : (id ?? '')
}
