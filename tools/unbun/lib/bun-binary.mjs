// lib/bun-binary.mjs — 纯 ELF 层：给出**统一 reader 接口** + section 元数据，对 Bun 格式零知识。
//
// 读取策略（P4 → 现）：曾用 readFileSync 把整块二进制（活 claude ~257MB）常驻，各命令只用其中几十
// MB（layout ~0、assets ~5MB、extract/split ~18MB 入口 blob），222MB 引擎+字节码从不触碰。P4 改为
// **定点 pread**（openSync 一个 fd，只 pread 真正要的字节，常驻降到几十 MB）。现进一步用 **mmap 主
// 路径**：`Bun.mmap(path)` 惰性分页映射整个文件，只有被触碰的页才常驻。
// **内存与 pread 持平**（都 on-demand：非全读、只常驻触碰的字节；实测 layout mmap ~86MB vs pread ~88MB，
// 差在噪声内；相对原始全读 293MB 的大头收益 P4 的 pread 已同样拿到，mmap 不带来进一步省内存）。mmap
// 相对 pread 的真实价值是**代码更简**：所有 Buffer 方法直接可用（零拷贝 subarray 视图），无短读 syscall
// 循环、无每次 slice 的 allocUnsafe 双缓冲。
//
// **mmap 主 + pread 回落**：`Bun.mmap` 映射不了**运行中的可执行文件**（内核 ETXTBSY——活 claude 正被
// 执行时映射会失败；空文件 EINVAL、权限等亦然）。故 mmap 获取失败即**回落到 pread reader**（openSync
// O_RDONLY 不受 ETXTBSY 限制），回落是**预期的正常路径、不报错**。两个 reader 实现**同一接口**
// （slice/u8/u16/u32/u64/toString/lastIndexOf/sections/elf/size/close），下游 module-graph/extract/
// layout/assets 零改动。never-swallow-errors：pread 越界/短读、以及 mmap 成功后的 ELF 解析错（坏 magic/
// 截断/坏 strtab）仍**硬 throw**；唯一被当作「预期非致命」的是 **mmap 获取失败 → 回落 pread**。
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

// PreadReader：fd + pread 后端（**回落路径**，用于运行中/不可 mmap 的二进制）。所有取字节都过 slice
// （含越界守卫），小字段/字符串/搜索是其薄封装。blobs/记录/名字/自证头都按需读；**从不**整块读入。
class PreadReader {
  constructor(fd, size, path) {
    this.fd = fd
    this.size = size
    this._path = path
    this.sections = null // parseElfSections 填入
    this.elf = null // parseElfSections 填入
  }

  // pread [off, off+len) → Buffer。越界/负值即 throw（fail-loud，绝不静默产垃圾切片）。
  slice(off, len) {
    if (this.fd == null) throw new Error(`reader used after close() — ${this._path}`) // 与 BufferBackedReader 统一清晰消息（否则 readSync(null,…) 抛 ERR_INVALID_ARG_TYPE，信息不一致）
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

// BufferBackedReader：内存 Buffer 后端，暴露与 PreadReader 同样的接口。**两用**：
//   (1) **mmap 主路径** —— buf 是 `Buffer.from(mmap.buffer, ...)`（零拷贝映射整文件；惰性分页）；
//   (2) runAssets 的 **DI seam** —— buf 是测试注入的合成字节源（跳过读真二进制，直跑写盘逻辑）。
// 所有 slice/数值/字符串/搜索都委托给底层 Buffer（subarray/readUIntLE/toString/lastIndexOf），无 syscall。
// slice 的越界守卫与 PreadReader **逐字对齐**（同 fail-loud 契约），保证两 reader 对同一文件行为一致。
//
// close()：Bun.mmap **无显式 munmap**——映射靠 GC 回收（丢引用即可）。故 close() 把 `_buf` 置 null 丢弃
// 引用（映射页可被 GC 回收）；close 后再 slice 抛「used after close」（fail-loud 防悬垂使用）。
class BufferBackedReader {
  constructor(buf, path) {
    this._buf = buf
    this.size = buf.length
    this._path = path
    this.sections = null // parseElfSections 填入（DI seam 保持 null）
    this.elf = null
  }

  _view() {
    if (this._buf == null) throw new Error(`reader used after close() — ${this._path ?? 'buffer'}`)
    return this._buf
  }

  slice(off, len) {
    const buf = this._view()
    if (off < 0 || len < 0 || off + len > buf.length) {
      throw new Error(`reader.slice out of bounds [${off}, ${off + len}) (size ${buf.length}) — ${this._path ?? 'buffer'}`)
    }
    if (len === 0) return Buffer.alloc(0)
    return buf.subarray(off, off + len) // 零拷贝视图（mmap 页按需 fault-in）
  }

  u8(o) { return this.slice(o, 1)[0] }
  u16(o) { return this.slice(o, 2).readUInt16LE(0) }
  u32(o) { return this.slice(o, 4).readUInt32LE(0) }
  u64(o) { return Number(this.slice(o, 8).readBigUInt64LE(0)) }

  toString(enc, start, end) { return this.slice(start, end - start).toString(enc) }

  lastIndexOf(needle, from, to) {
    const win = this._view().subarray(from, to)
    const i = win.lastIndexOf(needle)
    return i < 0 ? -1 : from + i
  }

  close() {
    this._buf = null // 丢弃对 mmap 映射（或注入 buf）的引用 → GC 回收映射（Bun.mmap 无显式 munmap）
  }
}

// bufferReader：内存 Buffer 后端（DI seam）。用于 runAssets 测试注入合成 buf + blobs 直跑写盘逻辑，
// 不读真二进制，让写盘循环对「真 reader / 注入 buf」走同一码路。sections/elf 保持 null（不解 ELF）。
export function bufferReader(buf) {
  return new BufferBackedReader(buf ?? Buffer.alloc(0), null)
}

// parseElfSections(reader, path)：从**任一 reader**（mmap 或 pread 后端）读 ELF64 header + 段头表 +
// .shstrtab，填入 reader.sections / reader.elf。两后端共用（reader.slice 返回的都是 Buffer，方法一致）。
// ELF magic + ELFCLASS64 + strtab 终止守卫全部 fail-loud（never-swallow-errors）。
function parseElfSections(reader, path) {
  const size = reader.size

  // ELF magic + ELFCLASS64 校验：非 ELF / ELF32 输入若不拦，下方 header 读会静默产垃圾 sections。
  // 放在任何 header 字段读**之前**——短文件也先在此得清晰错。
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

  // 段头表：读整张表（shnum×shentsize 字节，通常几 KB，紧贴 EOF）一次。
  const shTable = reader.slice(shoff, shnum * shentsize)
  // .shstrtab 段（section 名字表）：先从段头表取 shstrndx 段的 off/size，再读该段一次。strSize 可能是
  // 损坏值（合成/坏 ELF）→ 把段末 clamp 到文件末，别让越界读抢在名字扫描守卫前抛「out of bounds」误导；
  // clamp 后损坏的无终止 strtab 仍由下方 null 扫描守卫 fail-loud（对齐旧行为）。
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
}

// readBinaryPread(path)：**回落路径**——openSync 一个 fd + pread 建 sections/elf（不全读）。运行中的
// 二进制（mmap ETXTBSY）走这里。调用方用完须 reader.close() 关 fd。
function readBinaryPread(path) {
  const fd = openSync(path, 'r')
  try {
    const size = fstatSync(fd).size
    const reader = new PreadReader(fd, size, path)
    parseElfSections(reader, path)
    return reader
  } catch (err) {
    closeSync(fd) // 解析途中任何 throw：关 fd 再传播，绝不泄漏（fail-loud）
    throw err
  }
}

// readBinary(path) → reader（统一接口）。
//   主路径：Bun.mmap 惰性映射整文件（零拷贝，常驻仅触碰的页）。
//   回落：mmap **获取**失败（运行中二进制 ETXTBSY / 空文件 EINVAL / 权限等，均为**预期非致命**）→ 回落
//         pread reader（openSync 不受 ETXTBSY 限制）。回落是正常路径、不 throw。
// mmap **成功后**的 ELF 解析错（坏 magic/截断/坏 strtab）是**输入本身**的错、非 mmap 失败，直接 fail-loud
// 传播（绝不因此回落 pread 去对同一坏输入再抛一遍）。
export function readBinary(path) {
  let buf
  try {
    const m = Bun.mmap(path) // Uint8Array，映射整文件；惰性分页，触碰才常驻
    buf = Buffer.from(m.buffer, m.byteOffset, m.length) // 共享底层、零拷贝：所有 Buffer 方法直接可用
  } catch (err) {
    // mmap **获取**失败（预期非致命）→ 回落 pread。ETXTBSY=运行中二进制（活 claude 正被执行）；
    // EINVAL=空文件；EACCES=权限。pread（O_RDONLY）不受这些限制。
    if (process.env.UNBUN_DEBUG) {
      console.error(`[readBinary] mmap failed (${err.code ?? err.message}), falling back to pread — ${path}`)
    }
    return readBinaryPread(path)
  }
  // mmap 成功：ELF 解析（错则 fail-loud 传播，不回落）。
  const reader = new BufferBackedReader(buf, path)
  parseElfSections(reader, path)
  return reader
}

export function defaultBinary() {
  const p = execSync('readlink -f "$(command -v claude)"', { encoding: 'utf8' }).trim()
  if (!p) throw new Error('could not locate claude binary; pass it explicitly')
  return p
}
