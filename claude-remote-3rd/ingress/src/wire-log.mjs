// src/wire-log.mjs — 观测层:把每一帧线缆事件原样追加到 findings/wire-log.jsonl(+ stderr 回显)。
//
// 学习要点:逆向一个未知协议时,**逐字节落盘**是命根子——你不知道 worker 会敲什么、卡哪,
// 唯有把每个进出帧原样留痕,才能事后比对、补最小响应。本 PoC 的全部 findings 都长在这条日志上。
//
// 契约(邻居 olive-hawk 的 e2e-joint.sh 依赖,**不可漂移**):
//   - 路径固定 = <findings>/wire-log.jsonl;
//   - 每条 http-in 落**一行** JSON,`body` 字段是**原样请求体字符串**;
//   - 下游证据提取 = 遍历每行 `JSON.parse(line).body` → `events[].payload`。
// 故本模块的行格式被 test-selfcheck 钉死。

import { appendFileSync, mkdirSync } from "node:fs";

// 仅用于人读日志;实验脚本不依赖其确定性(故未列入 Date 禁用面)。
function ts() {
  return new Date().toISOString();
}

// 造一个绑定到指定 findings 目录的 appendWire。每帧追加、互不覆盖。
// 返回 { appendWire, wireLogPath }。
export function createWireLog(findingsDir) {
  mkdirSync(findingsDir, { recursive: true });
  const wireLogPath = findingsDir + "wire-log.jsonl";
  function appendWire(obj) {
    const line = JSON.stringify({ t: ts(), ...obj });
    console.error("[ccr] " + line);
    try {
      appendFileSync(wireLogPath, line + "\n");
    } catch {}
  }
  return { appendWire, wireLogPath };
}
