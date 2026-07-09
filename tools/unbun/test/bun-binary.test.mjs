// test/bun-binary.test.mjs
import { test, expect } from 'bun:test'
import { execSync } from 'node:child_process'
import { readBinary } from '../lib/bun-binary.mjs'

const LIVE = execSync('readlink -f "$(command -v claude)"', { encoding: 'utf8' }).trim()

test('reads ELF sections incl .bun and locates section header table at EOF', () => {
  const { buf, sections, elf } = readBinary(LIVE)
  expect(sections['.bun']).toBeDefined()
  expect(sections['.bun'].size).toBeGreaterThan(50_000_000) // .bun 是体积大头
  expect(sections['.shstrtab']).toBeDefined()
  // ELF 不变量：section header 表尾正好铺到文件末（feasibility 评审实测 B1）
  expect(elf.shoff + elf.shentsize * elf.shnum).toBe(buf.length)
})
