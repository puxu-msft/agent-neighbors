// lib/bun-binary.mjs — 纯 ELF 层：给出 .bun 字节窗口 + section 元数据，对 Bun 格式零知识。
import { readFileSync } from 'node:fs'
import { execSync } from 'node:child_process'

export function readBinary(path) {
  const buf = readFileSync(path)
  // ELF magic + ELFCLASS64 校验（never-swallow-errors）：非 ELF / ELF32 输入若不拦，下方
  // header 读会静默产垃圾 sections。放在任何 header 读**之前**——短文件也先在此得清晰错，
  // 而非 readBigUInt64LE(0x28) 的 RangeError。
  if (!(buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46)) {
    throw new Error(`readBinary: not an ELF file (bad magic) — ${path}`)
  }
  if (buf[4] !== 2) throw new Error(`readBinary: not ELF64 (EI_CLASS=${buf[4]}, expected 2) — ${path}`)
  // ELF64 header 关键字段
  const shoff = Number(buf.readBigUInt64LE(0x28))
  const shentsize = buf.readUInt16LE(0x3a)
  const shnum = buf.readUInt16LE(0x3c)
  const shstrndx = buf.readUInt16LE(0x3e)
  // section 名字表
  const strOff = Number(buf.readBigUInt64LE(shoff + shstrndx * shentsize + 0x18))
  const sections = {}
  for (let i = 0; i < shnum; i++) {
    const e = shoff + i * shentsize
    const nameIdx = buf.readUInt32LE(e)
    let end = strOff + nameIdx
    // 名字扫描须有越界守卫（never-swallow-errors）：损坏/无终止的 strtab 会让 buf[end]===undefined、
    // undefined!==0 恒真 → 越过 buffer 末尾**死循环 hang**。越界即 fail-fast throw，别 hang、别静默截断。
    while (end < buf.length && buf[end] !== 0) end++
    if (end >= buf.length) {
      throw new Error(`readBinary: unterminated section name at strtab offset ${strOff + nameIdx} (corrupt .shstrtab?)`)
    }
    const name = buf.toString('latin1', strOff + nameIdx, end)
    sections[name] = { off: Number(buf.readBigUInt64LE(e + 0x18)), size: Number(buf.readBigUInt64LE(e + 0x20)) }
  }
  return { buf, sections, elf: { shoff, shentsize, shnum } }
}

export function defaultBinary() {
  const p = execSync('readlink -f "$(command -v claude)"', { encoding: 'utf8' }).trim()
  if (!p) throw new Error('could not locate claude binary; pass it explicitly')
  return p
}
