// lib/bun-binary.mjs — 纯 ELF 层：给出 .bun 字节窗口 + section 元数据，对 Bun 格式零知识。
import { readFileSync } from 'node:fs'
import { execSync } from 'node:child_process'

export function readBinary(path) {
  const buf = readFileSync(path)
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
    while (buf[end] !== 0) end++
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
