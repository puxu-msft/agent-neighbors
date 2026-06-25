#!/usr/bin/env bun
// scenarios/hooks-block.mjs — hooks-via-initialize:PreToolUse 拦截(findings/10)。
//
// SSE-open 时我们经 initialize 注册一个 PreToolUse host-side hook。worker 每次想用工具,
// 先经 hook_callback 上问我们 → 我们回 {decision:"block"} 拦掉它。agent 的工具调用被我们否决。
//
//   bun scenarios/hooks-block.mjs
// 观测点:worker 想跑 Bash 却被 "BLOCKED-BY-CCR-HOOK" 挡下,回合里反映工具被拒。

import { Driver } from "../src/driver.mjs";
import { ALL } from "../src/capabilities/index.mjs";
import { checkHosts, printResult } from "./_lib.mjs";

if (!checkHosts()) process.exit(2);

const d = new Driver({ capabilities: [ALL.registerHook] }); // onConnect 注册 PreToolUse + onWorkerPost 回 block
await d.start();
console.error("[hook] ingress 起(PreToolUse 拦截);spawn worker…");
await d.spawn({ prompt: "Use the Bash tool to run exactly: echo HELLO > /tmp/ccr-hook-test.txt. Run it now." });
console.error("[hook] 已注入,等回合(工具应被 hook 拦掉)…");
try {
  const result = await d.awaitResult();
  printResult("hooks 拦截(PreToolUse block)", d, result);
  console.log("\n判读:回合里若反映 Bash 被拒/未执行 = host-side hook 拦截生效。");
} finally {
  await d.stop();
}
