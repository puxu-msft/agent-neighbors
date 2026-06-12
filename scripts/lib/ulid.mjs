import { randomBytes } from 'node:crypto'
const ENC = '0123456789ABCDEFGHJKMNPQRSTVWXYZ' // Crockford base32

let lastTime = -1
let lastRand = null // Array(16) of 0..31

function freshRand() {
  const rb = randomBytes(16)
  return Array.from(rb, (b) => b % 32)
}
// 同毫秒内对随机分量做 base32 自增，保证单调递增（标准 ULID 单调性）。
function incRand(r) {
  const out = r.slice()
  for (let i = 15; i >= 0; i--) {
    if (out[i] === 31) { out[i] = 0 } else { out[i] += 1; break }
  }
  return out
}
// 26 字符 ULID：10 时间(48bit ms) + 16 随机；同进程内单调（同毫秒自增随机分量），跨毫秒按时间前缀字典序可比。
export function ulid(now = Date.now()) {
  const t = Math.floor(now)
  let rand
  if (t === lastTime && lastRand) rand = incRand(lastRand)
  else rand = freshRand()
  lastTime = t
  lastRand = rand
  let tt = t
  const time = new Array(10)
  for (let i = 9; i >= 0; i--) { time[i] = ENC[tt % 32]; tt = Math.floor(tt / 32) }
  return time.join('') + rand.map((x) => ENC[x]).join('')
}
