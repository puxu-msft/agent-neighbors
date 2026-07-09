// lib/module-graph.mjs — 定位 .bun 内真 trailer + 解码 Bun StandaloneModuleGraph。
//
// 这是 Stage 0 闸门的收口：把 bun-binary.mjs 给出的 ELF `.bun` 字节窗口，解成
// 一组具名 blob（模块/资产）。下游 extract/assets/split/layout 只消费
// `parseModuleGraph(bin) → { trailerOffset, entryPointId, blobs }`，不再碰原始字节布局。
//
// 字节级布局权威见 tools/unbun/docs/FINDINGS-phase0.md（Task 0.2 已逆向确证、跨
// 195/201/205 三版核验）。此处只固化两个实证结构常量：sizeof(Offsets)=32、记录
// =52 字节。二者未来 Bun 版本可能变，故解码后 **fail-loud 自证**（名含 $bunfs +
// contents 头字节白名单 + 边界不变式），自证失败即显式 throw，绝不静默产坏切片。
import { readBinary } from './bun-binary.mjs'

const MAGIC = Buffer.from('---- Bun! ----') // 无换行 14 字节（真 trailer 是 "\n---- Bun! ----\n"）

// 实证结构常量（FINDINGS-phase0.md P0-a）——带自证，勿当作永恒真理。
const OFFSETS_SIZE = 32 // sizeof(Offsets)：trailer 前 32 字节头
const RECORD_SIZE = 52 // 每条模块记录 13×u32

// Bun `Loader` enum（byte[record+49]）。分类只用 byte[49]（FINDINGS 降级项 #3）。
const LOADER = {
  0: 'jsx', 1: 'js', 2: 'ts', 3: 'tsx', 4: 'css',
  5: 'file', 6: 'json', 7: 'toml', 8: 'wasm', 9: 'napi', 10: 'napi/node',
}

// contents 头字节白名单（latin1，取每个 blob 前 64 字节判存在）。
// cli.js/*.js 走 `@bun-cjs`（在首行注释里，非 byte0）；.node 是 `\x7fELF`（byte0）；
// mermaid 这类 file-loader 资产是 `"use strict"`；脚本资产可能是 `#!`。
// `// @bun` 是 bun `--compile` 通用 bundle banner——claude 的入口是**预打包 CJS**（含 `@bun-cjs`），
// 而一个直接 `bun build --compile` 的 ESM 入口（如自建 fixture）头是 `// @bun\n…`，无 `@bun-cjs`；
// 收录该 banner 使解析对任意 bun SFX 通用（版本/构建无关），不只认 claude 那种预打包形态。
const HEAD_MARKERS = ['// @bun', '@bun-cjs', '\x7fELF', '"use strict"', '#!']

// preRead（可选）：上游若已 readBinary(bin) 过，把 { buf, sections } 透传进来复用，避免隐藏重复读
// 整块二进制（活 claude 257MB）。未传则照旧自读（保持既有单参调用不变、向后兼容）。
export function parseModuleGraph(bin, preRead = null) {
  const { buf, sections } = preRead ?? readBinary(bin)
  const bun = sections['.bun']
  if (!bun) throw new Error('parseModuleGraph: no .bun section (not a Bun --compile SFX?)')
  const winEnd = bun.off + bun.size

  // 真 trailer = .bun 窗口内 magic 最后一次出现（排除 .rodata 引擎区的 HMR 常量副本）。
  const magicPos = buf.lastIndexOf(MAGIC, winEnd)
  if (magicPos < bun.off) throw new Error('parseModuleGraph: Bun trailer not found in .bun window')
  const trailerOffset = magicPos - 1 // 指向 trailer 前导 '\n'

  const { entryPointId, blobs } = decodeRecords(buf, trailerOffset, bun)
  return { trailerOffset, entryPointId, blobs }
}

// 按 FINDINGS-phase0.md 的实测记录布局逐条解码，返回 { entryPointId, blobs }。
// blob = { name, offset, length, loader, isEntry }：offset/length 是文件内绝对偏移与长度，
// buf.subarray(offset, offset+length) 即该 blob 原始字节。
function decodeRecords(buf, trailerOffset, bun) {
  const u32 = (o) => buf.readUInt32LE(o)
  const u64 = (o) => Number(buf.readBigUInt64LE(o))

  // ── Offsets 头（trailer 前 32 字节，小端）──────────────────────────────────
  //   [-32] byte_count      u64  graph 序列化区总字节数（graph_base..offsets_start）
  //   [-24] modules_ptr.off u32  记录数组相对 graph_base 的偏移
  //   [-20] modules_ptr.len u32  记录数组字节数（= N × 52）
  //   [-16] entry_point_id  u32  入口模块下标（从此读取，勿硬编码 0）
  //   [-12..] 尾部 12 字节语义未确证 → 不读取（FINDINGS 降级项 #1）
  const os = trailerOffset - OFFSETS_SIZE
  if (os < bun.off) throw new Error(`decodeRecords: Offsets header @${os} precedes .bun window @${bun.off}`)
  const byteCount = u64(os)
  const mpOff = u32(os + 8)
  const mpLen = u32(os + 12)
  const entryPointId = u32(os + 16)

  // graph_base = 所有 StringPointer 的绝对基址（权威推导，别靠 ".bun+8" 巧合）。
  const graphBase = os - byteCount
  if (graphBase < bun.off || graphBase >= os) {
    throw new Error(`decodeRecords: graph_base ${graphBase} outside .bun window [${bun.off}, ${os})`)
  }

  // 记录数 N = mpLen / 52（随版本变：205=6, 201/195=5；必须从 mpLen 算，绝不写死）。
  if (mpLen <= 0 || mpLen % RECORD_SIZE !== 0) {
    throw new Error(`decodeRecords: modules_ptr.length ${mpLen} not a positive multiple of record size ${RECORD_SIZE}`)
  }
  const n = mpLen / RECORD_SIZE
  const recordsArrayStart = graphBase + mpOff // 记录数组绝对起点
  // mpOff 是 readUInt32LE（无符号恒 ≥0），故 recordsArrayStart ≥ graphBase 恒成立——不做
  // `recordsArrayStart < graphBase` 的死检查（learn-by-analogy：与 nameOff<0 同类死守卫）；
  // 真正有风险的是上界越界。
  if (recordsArrayStart + mpLen > buf.length) {
    throw new Error(`decodeRecords: records array [${recordsArrayStart}, ${recordsArrayStart + mpLen}) out of bounds (file ${buf.length})`)
  }

  // entry_point_id 边界前置：n 已知即可校验，fail-fast at source（越界值别先进记录循环再暴露）。
  if (entryPointId >= n) {
    throw new Error(`decodeRecords: entry_point_id ${entryPointId} out of range (N=${n})`)
  }

  const blobs = []
  for (let i = 0; i < n; i++) {
    const r = recordsArrayStart + i * RECORD_SIZE
    // 记录字段（相对 graph_base）：[0]name.off [4]name.len [8]contents.off [12]contents.len
    const nameOff = u32(r)
    const nameLen = u32(r + 4)
    const cOff = u32(r + 8)
    const cLen = u32(r + 12)
    const loaderByte = buf[r + 49] // byte[49] = Loader enum

    const nameAbs = graphBase + nameOff
    const offset = graphBase + cOff // blob 字节的文件内绝对偏移
    // 边界：name 与 contents 都必须落在文件内。nameOff/cOff 是 readUInt32LE（无符号恒 ≥0），
    // 故不做 `< 0` 检查——真正的下界（nameAbs≥graphBase≥bun.off）已由 graphBase 校验传递覆盖。
    if (nameAbs + nameLen > buf.length) {
      throw new Error(`decodeRecords: record #${i} name [${nameAbs}, ${nameAbs + nameLen}) out of bounds`)
    }
    if (offset + cLen > buf.length) {
      throw new Error(`decodeRecords: record #${i} contents [${offset}, ${offset + cLen}) out of bounds`)
    }
    const name = buf.toString('latin1', nameAbs, nameAbs + nameLen)
    blobs.push({
      name,
      offset,
      length: cLen,
      loader: LOADER[loaderByte] ?? loaderByte,
      isEntry: i === entryPointId,
    })
  }

  // ── fail-loud 自证：结构常量若被未来 Bun 改动，坏切片会在此暴露、显式报错 ────────
  // (1) 每条：name 可打印且含 "$bunfs"；contents 头 64 字节含白名单 marker。
  for (const b of blobs) {
    if (!/^[\x20-\x7e]+$/.test(b.name) || !b.name.includes('$bunfs')) {
      throw new Error(`decodeRecords self-check: blob name not a printable $bunfs path: ${JSON.stringify(b.name.slice(0, 80))}`)
    }
    const head = buf.toString('latin1', b.offset, b.offset + Math.min(b.length, 64))
    if (!HEAD_MARKERS.some((m) => head.includes(m))) {
      throw new Error(`decodeRecords self-check: blob "${b.name}" head has no known marker (${JSON.stringify(head.slice(0, 48))})`)
    }
  }
  // (2) 边界不变式：按 offset 排序后相邻 blob 无重叠；全部 blob 位于记录数组之前
  //     （末 blob 结束贴到记录数组起点，205 实测差 1）。二者一起把 length 钉死。
  const sorted = [...blobs].sort((a, b) => a.offset - b.offset)
  for (let i = 1; i < sorted.length; i++) {
    const prevEnd = sorted[i - 1].offset + sorted[i - 1].length
    if (sorted[i].offset < prevEnd) {
      throw new Error(`decodeRecords self-check: blobs overlap — "${sorted[i - 1].name}" ends @${prevEnd} > next "${sorted[i].name}" @${sorted[i].offset}`)
    }
  }
  const lastEnd = sorted[sorted.length - 1].offset + sorted[sorted.length - 1].length
  if (lastEnd > recordsArrayStart) {
    throw new Error(`decodeRecords self-check: last blob ends @${lastEnd} past records array start @${recordsArrayStart}`)
  }

  return { entryPointId, blobs }
}
