#!/usr/bin/env bun
// scenarios/l2-drive-turn.mjs — L2:注入一条 user 消息,驱动真 Claude 回合(findings/03)。
//
// 最基础的一趟:起 ingress → spawn 真 worker → 等它连上 → 注入任务 → 观测真回合结果。
// 这是 E2E 闭环的数据面那半(olive-hawk 的控制面 poll→spawn 在前面)。
//
//   bun scenarios/l2-drive-turn.mjs
// 需真 worker → 真计费。前置:/etc/hosts + certs/ + 8788 空闲。

import { Driver } from "../src/driver.mjs";
import { checkHosts, printResult } from "./_lib.mjs";

if (!checkHosts()) process.exit(2);

const d = new Driver({}); // 无能力:纯驱动
await d.start();
console.error("[l2] ingress 起;spawn worker…");
await d.spawn({ prompt: "Reply with exactly: E2E-OK" });
console.error("[l2] 已注入,等真回合…");
try {
  const result = await d.awaitResult();
  printResult("L2 注入驱动回合", d, result);
} finally {
  await d.stop();
}
