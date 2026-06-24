#!/usr/bin/env node
// extract.mjs — pull embedded JS source regions out of the Claude Code bun-compiled binary.
//
// Claude Code 2.x ships as a Bun single-file executable (`bun build --compile`). The bundled
// JS is embedded as CJS modules ((function(exports,require,module,__filename,__dirname){...}))
// interleaved with bun bytecode and embedded assets. The JS text itself is plain UTF-8, so we
// recover it by scanning for long runs of printable bytes that look like JS, and concatenating
// them with provenance markers (the source byte offset of each region).
//
// This is lossy at region *boundaries* (a stray non-printable byte splits a run) but faithful
// within a run. Output is minified-but-readable; run format.mjs afterwards for newlines/indent.
//
// Usage: node extract.mjs [/path/to/binary] [outdir]
//   defaults: binary = $(realpath $(which claude)), outdir = ./

import { readFileSync, writeFileSync } from 'node:fs'
import { execSync } from 'node:child_process'

const MIN_RUN = 160 // min printable-run length to consider (shorter runs are mostly noise/strings)
const JS_HINT = /=>|\bfunction\b|\brequire\(|\bclass \b|\bconst |\bawait |\byield |module\.exports/

function defaultBinary() {
  try {
    const p = execSync('readlink -f "$(command -v claude)"', { encoding: 'utf8' }).trim()
    if (p) return p
  } catch {}
  throw new Error('could not locate claude binary; pass it as argv[2]')
}

const binPath = process.argv[2] || defaultBinary()
const outDir = (process.argv[3] || '.').replace(/\/$/, '')

console.error(`[extract] reading ${binPath} ...`)
const buf = readFileSync(binPath)
console.error(`[extract] ${(buf.length / 1e6).toFixed(1)} MB`)

// printable = 0x09 (tab), 0x0A (lf), 0x0D (cr), 0x20..0x7E
function isPrintable(b) {
  return b === 9 || b === 10 || b === 13 || (b >= 0x20 && b <= 0x7e)
}

const jsRegions = [] // { offset, text }
const allRuns = [] // every long printable run (superset, for the searchable corpus)

let start = -1
for (let i = 0; i <= buf.length; i++) {
  const printable = i < buf.length && isPrintable(buf[i])
  if (printable) {
    if (start === -1) start = i
  } else if (start !== -1) {
    const len = i - start
    if (len >= MIN_RUN) {
      const text = buf.toString('latin1', start, i)
      allRuns.push({ offset: start, text })
      if (JS_HINT.test(text)) jsRegions.push({ offset: start, text })
    }
    start = -1
  }
}

const sep = (r) => `\n/* ===== region @byte ${r.offset} (len ${r.text.length}) ===== */\n`

const jsOut = jsRegions.map((r) => sep(r) + r.text).join('\n')
const allOut = allRuns.map((r) => sep(r) + r.text).join('\n')

writeFileSync(`${outDir}/bundle.js`, jsOut)
writeFileSync(`${outDir}/printable-runs.txt`, allOut)

const jsBytes = jsRegions.reduce((a, r) => a + r.text.length, 0)
const allBytes = allRuns.reduce((a, r) => a + r.text.length, 0)
console.error(`[extract] JS-looking regions:  ${jsRegions.length}  (${(jsBytes / 1e6).toFixed(1)} MB) -> bundle.js`)
console.error(`[extract] all printable runs:  ${allRuns.length}  (${(allBytes / 1e6).toFixed(1)} MB) -> printable-runs.txt`)
