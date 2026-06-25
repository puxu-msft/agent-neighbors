#!/usr/bin/env bun
// scenarios/control-commands.mjs — 能力 E:控制命令(findings/07/10)。
//
// 这些是 driver/operator **主动**下推的 control_request(不是被动应答 worker)——故归 scenario,不归 capabilities。
// 演示我们能对 worker 发一组带外控制命令并收到它的 control_response:
//   get_settings(读它的配置)/ set_model(换模型)/ apply_flag_settings(改旗标,开 ultracode)/ read_file(定向读它工作根内文件)。
//
//   bun scenarios/control-commands.mjs
// 注:这些是控制操作、非对话回合,故用 awaitControlResponse(request_id) 等应答,而非 awaitResult。

import { Driver } from "../src/driver.mjs";
import { checkHosts } from "./_lib.mjs";
import { readFileSync } from "node:fs";

if (!checkHosts()) process.exit(2);

const HERE = new URL(".", import.meta.url).pathname;
const payload = (f) => JSON.parse(readFileSync(HERE + "../payloads/" + f, "utf8"));

// 一组控制命令(request_id 取自各 payload)。
const COMMANDS = [
  ["get_settings", "g-getsettings.json", "gs-1"],
  ["set_model", "e-set-model.json", "e-model-1"],
  ["apply_flag_settings(开 ultracode)", "i-flagset.json", "fs-1"],
];

const d = new Driver({}); // 控制命令无需被动能力
await d.start();
console.error("[ctl] ingress 起;spawn worker…");
await d.spawn();
await d.waitReady();
console.error("[ctl] worker 连上,逐条下推控制命令…");

try {
  for (const [label, file, reqId] of COMMANDS) {
    d.push(payload(file));
    try {
      const resp = await d.awaitControlResponse(reqId, 20000);
      console.log(`\n✓ ${label} → control_response:`, JSON.stringify(resp.response ?? resp).slice(0, 400));
    } catch (e) {
      console.log(`\n· ${label} → ${e.message}(worker 可能静默接受、不回执)`);
    }
  }
  console.log("\n判读:收到 control_response = worker 执行了我们的带外控制命令(它的配置/模型/旗标受我们摆布)。");
} finally {
  await d.stop();
}
