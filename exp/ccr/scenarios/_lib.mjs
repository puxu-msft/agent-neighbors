// scenarios/_lib.mjs — scenario 公共小工具(只抽样板,Driver 编排逻辑留在各 scenario 里可见)。

import { execSync } from "node:child_process";
import { APPROVED_HOST } from "../src/spawn.mjs";

// 前置自检:approved-host 是否经 /etc/hosts 指向 127.0.0.1(spawn 真 worker 的硬前置)。
export function checkHosts() {
  try {
    const out = execSync(`getent hosts ${APPROVED_HOST}`, { encoding: "utf8" });
    if (out.trim().split(/\s+/)[0] === "127.0.0.1") return true;
  } catch {}
  console.error(`✗ 前置缺失:/etc/hosts 需有  127.0.0.1   ${APPROVED_HOST}`);
  console.error(`  (worker 的 --sdk-url host 必须 ∈ gHf 白名单 + 解析到本机)`);
  return false;
}

// 统一打印回合产物。
export function printResult(label, d, result) {
  console.log(`\n========== ${label} ==========`);
  console.log("assistant 文本:", JSON.stringify(d.assistantText() || "(无)"));
  if (result) {
    console.log("result:", JSON.stringify({
      subtype: result.subtype,
      is_error: result.is_error,
      num_turns: result.num_turns,
      total_cost_usd: result.total_cost_usd,
      result: result.result,
    }));
  }
}
