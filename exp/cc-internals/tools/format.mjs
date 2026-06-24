#!/usr/bin/env node
// format.mjs — cosmetic beautifier for the minified JS recovered by extract.mjs.
//
// The recovered bundle is valid-ish minified JS on very long lines. This pass inserts newlines
// and brace-depth indentation so the structure is greppable/readable. It is a STRING-AWARE
// state machine: it never edits inside '...' / "..." / `...` strings, // line comments, or
// /* */ block comments, and makes a best-effort attempt to skip /regex/ literals.
//
// It is purely cosmetic — identifiers stay minified (single-char). It does NOT guarantee the
// output re-parses (regex disambiguation in JS is undecidable without a real parser); it's for
// human reading and grep, not re-execution. Region markers from extract.mjs are preserved.
//
// Usage: node format.mjs [in=bundle.js] [out=bundle.pretty.js]

import { readFileSync, writeFileSync } from 'node:fs'

const inPath = process.argv[2] || 'bundle.js'
const outPath = process.argv[3] || 'bundle.pretty.js'
const src = readFileSync(inPath, 'utf8')

const INDENT = '  '
const parts = [] // accumulate chunks; join once at end (array-push beats `out+=` cons-string thrash)
let out = '' // current line tail since last '\n' (cheap; lets us know if we're at line start)
let depth = 0
let i = 0
const n = src.length

function push(s) {
  parts.push(s)
  const nl = s.lastIndexOf('\n')
  if (nl === -1) out += s
  else out = s.slice(nl + 1)
}

// previous significant (non-space) char — used to guess regex-vs-divide
let prevSig = ''

function atLineStart() {
  return out.length === 0
}
function newline() {
  push('\n' + INDENT.repeat(Math.max(0, depth)))
}

// regex can begin when prev significant token suggests an expression position
function regexAllowed() {
  return prevSig === '' || '(,=:[!&|?{};+-*%<>~^'.includes(prevSig) || /[\n]/.test(prevSig)
}

while (i < n) {
  const c = src[i]
  const c2 = src[i + 1]

  // line comment
  if (c === '/' && c2 === '/') {
    let j = i
    while (j < n && src[j] !== '\n') j++
    push(src.slice(i, j))
    i = j
    continue
  }
  // block comment (region markers are block comments — keep them on their own lines)
  if (c === '/' && c2 === '*') {
    let j = i + 2
    while (j < n && !(src[j] === '*' && src[j + 1] === '/')) j++
    j += 2
    const text = src.slice(i, j)
    if (text.includes('region @byte')) depth = 0 // reset indent drift at each extracted region
    if (!atLineStart()) push('\n' + INDENT.repeat(Math.max(0, depth)))
    push(text)
    newline()
    i = j
    prevSig = '/'
    continue
  }
  // strings (bounded: an orphaned quote at a lossy region boundary must not scan to EOF)
  if (c === '"' || c === "'" || c === '`') {
    const quote = c
    const limit = Math.min(n, i + 200000)
    let j = i + 1
    let closed = false
    while (j < limit) {
      if (src[j] === '\\') { j += 2; continue }
      if (src[j] === quote) { j++; closed = true; break }
      if (src[j] === '\n' && quote !== '`') { break } // non-template strings don't span lines
      j++
    }
    if (closed) {
      push(src.slice(i, j))
      prevSig = quote
      i = j
      continue
    }
    // fall through: treat the quote as a literal char
  }
  // regex literal (best effort). Bounded scan: real regex literals are short. On minified
  // single-line code a misidentified `/` would otherwise scan megabytes (no newline to stop it),
  // turning the pass O(n^2). Cap the lookahead; if unclosed within the window, treat `/` as divide.
  const REGEX_MAX = 400
  if (c === '/' && regexAllowed()) {
    let j = i + 1
    let inClass = false
    let ok = false
    const limit = Math.min(n, i + REGEX_MAX)
    while (j < limit) {
      const d = src[j]
      if (d === '\\') { j += 2; continue }
      if (d === '\n') { ok = false; break }
      if (d === '[') inClass = true
      else if (d === ']') inClass = false
      else if (d === '/' && !inClass) { j++; ok = true; break }
      j++
    }
    if (ok) {
      while (j < n && /[a-z]/.test(src[j])) j++ // flags
      push(src.slice(i, j))
      prevSig = '/'
      i = j
      continue
    }
  }

  // structural punctuation -> layout
  if (c === '{') {
    push('{')
    depth++
    newline()
    prevSig = '{'
    i++
    continue
  }
  if (c === '}') {
    depth = Math.max(0, depth - 1)
    if (!atLineStart()) newline()
    push('}')
    // keep `},` `})` tight; break after a bare `}`
    const nx = src[i + 1]
    if (nx !== ',' && nx !== ')' && nx !== ';' && nx !== '}' && nx !== '(') newline()
    prevSig = '}'
    i++
    continue
  }
  if (c === ';') {
    push(';')
    // don't break inside for(;;) — cheap heuristic: break unless next is ')'
    if (src[i + 1] !== ')') newline()
    prevSig = ';'
    i++
    continue
  }

  push(c)
  if (c.trim() !== '') prevSig = c
  i++
}

const result = parts.join('')
writeFileSync(outPath, result)
console.error(`[format] ${inPath} (${(src.length / 1e6).toFixed(1)} MB) -> ${outPath} (${(result.length / 1e6).toFixed(1)} MB)`)
