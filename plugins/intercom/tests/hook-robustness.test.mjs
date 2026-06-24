import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'

// 四个投递/注入钩子的**统一健壮性契约**：任何内部错误（含 stdin 非法 JSON）→ 优雅 exit 0、不崩、不污染 stdout。
// 钩子是后台投递机制，正确降级是「优雅退出 + 漏投（下次活动钩子必补、不丢）」，绝非「崩 exit 1 + stderr 噪声」。
// execFileSync 在子进程 exit≠0 时**抛**——故「不抛 + 空 stdout」即证明该钩子主体 try/catch 兜底了 exit 0。
// 非法 JSON 在每个钩子第一行 `JSON.parse((await readStdin())||'{}')` 即抛，早于 backend/redis，故本套件无需 redis。
//
// 注：ensure-deps.mjs **不在**此契约内——它的非零退出是**有意语义**（告知 bootstrap 装失败、触发冷启自愈链）。
// UserPromptSubmit 另在 hook-user-prompt-submit.test 有专门的 I7「非法输入不抹 prompt」语境用例；此处统一再测一致性。
function runHook(script, input) {
  return execFileSync(process.execPath, [join(process.cwd(), 'scripts', script)], { input, encoding: 'utf8' })
}

const DELIVERY_HOOKS = ['on-session-start.mjs', 'on-post-tool-use.mjs', 'on-stop.mjs', 'on-user-prompt-submit.mjs']

for (const script of DELIVERY_HOOKS) {
  test(`${script}：stdin 非法 JSON → 优雅 exit 0、不崩、空 stdout`, () => {
    assert.equal(runHook(script, 'this is not valid json{').trim(), '')
  })
}
