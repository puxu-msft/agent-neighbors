import fs from 'node:fs'
const dir = process.argv[2]
const timeoutMs = Number(process.argv[3] ?? 120000)
fs.mkdirSync(dir, { recursive: true })
const has = () => { try { return fs.readdirSync(dir).length > 0 } catch { return false } }
const fire = (why) => { console.log(`WATCHER_FIRE why=${why} files=${fs.readdirSync(dir).join(',')} at=${new Date().toISOString()}`); process.exit(0) }
if (has()) fire('preexisting')
const w = fs.watch(dir, () => { if (has()) { try { w.close() } catch {} ; fire('fs.watch') } })
setTimeout(() => { try { w.close() } catch {} ; console.log(`WATCHER_TIMEOUT at=${new Date().toISOString()}`); process.exit(0) }, timeoutMs)
