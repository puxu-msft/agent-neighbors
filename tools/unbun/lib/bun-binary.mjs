// lib/bun-binary.mjs — 纯 ELF 层：给出**按需 pread 的 reader** + section 元数据，对 Bun 格式零知识。
//
// P4：以前 readFileSync 把整块二进制（活 claude ~257MB）常驻内存，各命令只用其中几十 MB
// （layout ~0、assets ~5MB、extract/split ~18MB 的入口 blob），222MB 引擎+字节码从不触碰。
// 现改为**定点读（pread）**：openSync 一个 fd，先 pread ELF header(64B) + 段头表(尾部) + shstrtab
// 建 sections/elf，返回一个 **BinaryReader**（而非全量 buf）。下游按需 `reader.slice(off,len)` 只 pread
// 真正要的字节，常驻内存从 ~260MB 级降到几十 MB。fd 由命令持有、用完 `reader.close()`（try/finally）。
import { openSync, readSync, fstatSync, closeSync } from 'node:fs'
import { execSync } from 'node:child_process'

// pread `length` 字节 @ `position`，循环兜住短读（readSync 可能一次读不满），EOF/越界即显式 throw
// （never-swallow-errors：短读绝不静默返回半截 buffer）。
function preadInto(fd, length, position, path) {
  const out = Buffer.allocUnsafe(length)
  let got = 0
  while (got < length) {
    const n = readSync(fd, out, got, length - got, position + got)
    if (n === 0) {
      throw new Error(
        `readBinary: short read (wanted ${length} @ ${position}, got ${got}) — out of bounds or truncated? ${path}`,
      )
    }
    got += n
  }
  return out
}

// BinaryReader：fd + pread 后端。所有取字节都过 slice（含越界守卫），小字段/字符串/搜索是其薄封装。
// blobs/记录/名字/自证头都用它按需读；**从不**把整块二进制读进内存。
class BinaryReader {
  constructor(fd, size, path) {
    this.fd = fd
    this.size = size
    this._path = path
    this.sections = null // readBinary 填入
    this.elf = null // readBinary 填入
  }

  // pread [off, off+len) → Buffer。越界/负值即 throw（fail-loud，绝不静默产垃圾切片）。
  slice(off, len) {
    if (off < 0 || len < 0 || off + len > this.size) {
      throw new Error(`reader.slice out of bounds [${off}, ${off + len}) (size ${this.size}) — ${this._path}`)
    }
    if (len === 0) return Buffer.alloc(0)
    return preadInto(this.fd, len, off, this._path)
  }

  u8(o) { return this.slice(o, 1)[0] }
  u16(o) { return this.slice(o, 2).readUInt16LE(0) }
  u32(o) { return this.slice(o, 4).readUInt32LE(0) }
  u64(o) { return Number(this.slice(o, 8).readBigUInt64LE(0)) }

  // 镜像 Buffer.toString(enc, start, end)：pread [start,end) 再解码。
  toString(enc, start, end) { return this.slice(start, end - start).toString(enc) }

  // pread [from,to) 窗口后在窗内找 needle 最后一次出现，返回**绝对偏移**或 -1。
  // 调用方（module-graph）负责给一个宽裕的尾窗（trailer 恒在 .bun 尾），避免把整块 .bun 读进来。
  lastIndexOf(needle, from, to) {
    const win = this.slice(from, to - from)
    const i = win.lastIndexOf(needle)
    return i < 0 ? -1 : from + i
  }

  close() {
    if (this.fd != null) {
      closeSync(this.fd)
      this.fd = null
    }
  }
}

// bufferReader：内存 Buffer 后端，暴露与 BinaryReader 同样的 slice/close 接口。用于 runAssets 的 DI seam
// （测试注入合成 buf + blobs 直跑写盘逻辑，不读真二进制），让写盘循环对「真 reader / 注入 buf」走同一码路。
export function bufferReader(buf) {
  const b = buf ?? Buffer.alloc(0)
  return {
    size: b.length,
    sections: null,
    elf: null,
    slice(off, len) {
      if (off < 0 || len < 0 || off + len > b.length) {
        throw new Error(`bufferReader.slice out of bounds [${off}, ${off + len}) (size ${b.length})`)
      }
      return b.subarray(off, off + len)
    },
    u8(o) { return b[o] },
    u16(o) { return b.readUInt16LE(o) },
    u32(o) { return b.readUInt32LE(o) },
    u64(o) { return Number(b.readBigUInt64LE(o)) },
    toString(enc, start, end) { return b.toString(enc, start, end) },
    lastIndexOf(needle, from, to) {
      const i = b.subarray(from, to).lastIndexOf(needle)
      return i < 0 ? -1 : from + i
    },
    close() { /* 内存后端无 fd 可关 */ },
  }
}

// readBinary(path) → BinaryReader（openSync + pread 建 sections/elf，不全读）。
// 调用方用完须 reader.close()（try/finally）关 fd，别泄漏。
export function readBinary(path) {
  const fd = openSync(path, 'r')
  try {
    const size = fstatSync(fd).size
    const reader = new BinaryReader(fd, size, path)

    // ELF magic + ELFCLASS64 校验（never-swallow-errors）：非 ELF / ELF32 输入若不拦，下方 header
    // 读会静默产垃圾 sections。放在任何 header 字段读**之前**——短文件也先在此得清晰错。
    const nHead = Math.min(size, 64)
    const head = reader.slice(0, nHead)
    if (nHead < 4 || !(head[0] === 0x7f && head[1] === 0x45 && head[2] === 0x4c && head[3] === 0x46)) {
      throw new Error(`readBinary: not an ELF file (bad magic) — ${path}`)
    }
    if (head[4] !== 2) throw new Error(`readBinary: not ELF64 (EI_CLASS=${head[4]}, expected 2) — ${path}`)
    if (size < 64) throw new Error(`readBinary: ELF64 header truncated (${size} bytes) — ${path}`)

    // ELF64 header 关键字段（都在前 64 字节内）。
    const shoff = Number(head.readBigUInt64LE(0x28))
    const shentsize = head.readUInt16LE(0x3a)
    const shnum = head.readUInt16LE(0x3c)
    const shstrndx = head.readUInt16LE(0x3e)

    // 段头表：pread 整张表（shnum×shentsize 字节，通常几 KB，紧贴 EOF）一次。
    const shTable = reader.slice(shoff, shnum * shentsize)
    // .shstrtab 段（section 名字表）：先从段头表取 shstrndx 段的 off/size，再 pread 该段一次。
    // strSize 可能是损坏值（合成/坏 ELF）→ 把段末 clamp 到文件末，别让越界 pread 抢在名字扫描守卫前
    // 抛「out of bounds」误导；clamp 后损坏的无终止 strtab 仍由下方 null 扫描守卫 fail-loud（对齐旧行为）。
    const strOff = Number(shTable.readBigUInt64LE(shstrndx * shentsize + 0x18))
    const strSize = Number(shTable.readBigUInt64LE(shstrndx * shentsize + 0x20))
    const strEnd = Math.min(strOff + strSize, size)
    const strtab = reader.slice(strOff, Math.max(0, strEnd - strOff)) // 名字全在此段内，扫描以段长为界

    const sections = {}
    for (let i = 0; i < shnum; i++) {
      const e = i * shentsize
      const nameIdx = shTable.readUInt32LE(e)
      // 名字扫描须有越界守卫（never-swallow-errors）：损坏/无终止的 strtab 会让扫描越过段末**死循环
      // hang**。以 strtab 段长为界，越界即 fail-fast throw，别 hang、别静默截断。
      let end = nameIdx
      while (end < strtab.length && strtab[end] !== 0) end++
      if (end >= strtab.length) {
        throw new Error(`readBinary: unterminated section name at strtab offset ${strOff + nameIdx} (corrupt .shstrtab?)`)
      }
      const name = strtab.toString('latin1', nameIdx, end)
      sections[name] = {
        off: Number(shTable.readBigUInt64LE(e + 0x18)),
        size: Number(shTable.readBigUInt64LE(e + 0x20)),
      }
    }

    reader.sections = sections
    reader.elf = { shoff, shentsize, shnum }
    return reader
  } catch (err) {
    closeSync(fd) // 解析途中任何 throw：关 fd 再传播，绝不泄漏（fail-loud）
    throw err
  }
}

export function defaultBinary() {
  const p = execSync('readlink -f "$(command -v claude)"', { encoding: 'utf8' }).trim()
  if (!p) throw new Error('could not locate claude binary; pass it explicitly')
  return p
}
