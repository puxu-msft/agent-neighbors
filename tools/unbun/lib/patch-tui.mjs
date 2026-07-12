// lib/patch-tui.mjs — `cc patch` 的目标选择策略（纯决策）+ 交互式 TUI（@clack/prompts）。
//
// 设计（重新思考，非照搬 Python 的手搓菜单）：把「选哪些二进制」拆成两层——
//   1) resolveSelectionPlan(...)：**纯函数**决策，只看输入（explicit/flags/tty/op 类型/候选数），
//      产出一个 plan：{ mode, targets?, reason? }。mode ∈ direct | interactive | refuse | batch。
//      纯逻辑便于单测，不碰 stdin/stdout、不需要真 TTY。
//   2) runInteractiveSelect(...)：只有 mode==='interactive' 时才调，用 @clack/prompts 的 multiselect
//      （逐个只读探测出 version/status/.bak 作标签）+ 破坏性写的 confirm 二次确认。
//
// 关键取舍：
//   - `--check` 是只读安全操作 → 永远 batch（全部探测），不弹菜单（用户明确要求）。
//   - 破坏性写（patch/revert）+ 多候选 + TTY + 未 --all/未显式 bin → interactive（multiselect + confirm）。
//   - 破坏性写 + 多候选 + **非 TTY** + 未 --all → refuse（CI/管道下不能静默批量，也无法交互）。
//   - `--all` → direct 全部（可脚本化的显式批量，跳过菜单；写操作仍受 --yes 控制 confirm）。
//   - 显式 `<bin>` / 单候选 → direct。

import { isCancel, multiselect, confirm, cancel, note } from '@clack/prompts'
import { quickProbe } from './patch-binary.mjs'

// resolveSelectionPlan — 纯决策，无副作用。
//   入参：{ explicit?, candidates: string[], isWrite: boolean, isTTY: boolean, all: boolean }
//   返回：{ mode, targets?, reason? }
//     - direct      : 直接对 targets 操作（无需交互）
//     - interactive : 需要弹 multiselect（candidates 交给 TUI 层）
//     - batch        : 只读全量探测（--check 多候选）
//     - refuse      : 拒绝（附 reason：无候选 / 非交互破坏性多候选）
export function resolveSelectionPlan({ explicit, candidates, isWrite, isTTY, all }) {
  if (explicit) return { mode: 'direct', targets: [explicit] }
  if (!candidates.length) return { mode: 'refuse', reason: 'no-binary' }
  if (candidates.length === 1) return { mode: 'direct', targets: candidates }
  if (all) return { mode: 'direct', targets: candidates }
  // 多候选、未 --all、未显式：
  if (!isWrite) return { mode: 'batch', targets: candidates } // --check 只读 → 全量探测
  if (isTTY) return { mode: 'interactive' } // 破坏性写 + 可交互 → 菜单多选
  return { mode: 'refuse', reason: 'non-interactive-write' } // 破坏性写 + 非交互 → 拒绝
}

// probeLabel — 逐个只读快速探测（quickProbe：mmap 尾窗），产出菜单标签。探测失败不致命，标 error。
function probeLabel(bin, feature) {
  try {
    const { status, version } = quickProbe(bin, feature)
    return { status, version }
  } catch (err) {
    return { status: 'error', version: null, err: err?.message }
  }
}

// runInteractiveSelect — TTY 下弹 @clack multiselect 选子集，破坏性写再 confirm 二次确认。
//   返回选中的 bin 列表；用户取消（Esc/Ctrl-C）→ 返回 null（调用方据此优雅退出，不改任何文件）。
//   opts.assumeYes 跳过 confirm（-y/--yes，用于半自动脚本仍想看菜单的场景）。
export async function runInteractiveSelect({ candidates, feature, op, assumeYes = false } = {}) {
  const actionZh = op === 'revert' ? '还原' : '打补丁'
  const options = candidates.map((bin) => {
    const { status, version } = probeLabel(bin, feature)
    return { value: bin, label: `${version || '?'}  [${status}]`, hint: bin }
  })
  const picked = await multiselect({
    message: `选择要${actionZh}的 claude 二进制（空格勾选，回车确认）：`,
    options,
    required: false,
  })
  if (isCancel(picked)) { cancel('已取消，未改动任何文件。'); return null }
  if (!picked.length) { note('未选择任何二进制。', '跳过'); return [] }

  if (!assumeYes) {
    const ok = await confirm({
      message: `将就地${actionZh} ${picked.length} 个 live 二进制（channels 会先建/刷新 .bak）。继续？`,
      initialValue: false,
    })
    if (isCancel(ok) || !ok) { cancel('已取消，未改动任何文件。'); return null }
  }
  return picked
}
