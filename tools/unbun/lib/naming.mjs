// lib/naming.mjs — 4 个 CLI 命令（extract / split / assets / layout）共享的默认 outdir 目录名。
//
// 统一规则：`claude-code-<version || basename(bin)>` —— 优先按解析出的 claude version 命名，无
// version 锚（通用 SFX / 直接读已提取的 app.js）时回落到二进制路径的 basename。历史上 4 命令各行其是
// （extract 用 version||basename、split 回落字面 'app'、assets/layout 只用 basename、从不解析 version），
// 活二进制恰好落在 `versions/<x.y.z>/` 下、basename 等于 version 而**巧合一致**；但任意 SFX / 换名副本下
// basename≠version 时会分裂成两个目录名（同一二进制 extract 产物落 `claude-code-<version>/`、assets 落
// `claude-code-<basename>/`）——下游 rebuild / diff 找不到配套目录。抽此单一真相源消除分歧（E3 = A4）。
import { basename } from 'node:path'

// outdirName(bin, version) → `claude-code-<version || basename(bin)>`（仅目录名段，不含 refs/ 前缀）。
// version 为空串 / null / undefined 时回落 basename(bin)。调用方 join(repoRoot(), 'refs', outdirName(...))。
export function outdirName(bin, version) {
  return `claude-code-${version || basename(bin)}`
}
