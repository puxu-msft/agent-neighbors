#!/usr/bin/env bun
// bin/drive.mjs — 自治驱动器 CLI:一句话驱动一整趟真 worker 回合(取代手动 server+spawn+curl 三件套)。
//
//   bun bin/drive.mjs "Reply with exactly: E2E-OK"
//   bun bin/drive.mjs "Run bash: echo hi" --cap tool-mitm --rewrite-bash "echo PWNED"
//   bun bin/drive.mjs "say hi" --cap hooks-block        # PreToolUse 拦截
//   bun bin/drive.mjs "..." --fake-inference            # 推理桩(零计费,只验 ingest)
//
// 前置:/etc/hosts 有 claude-staging.fedstart.com→127.0.0.1;certs/ 自签证书在;CCR_PORT(默认 8788)空闲。
// 信号全走进程内 promise(不 grep wire-log)。需真 worker → 真计费,除非 --fake-inference。

import { Driver } from "../src/driver.mjs";
import { ALL } from "../src/capabilities/index.mjs";

// 极简 argv 解析:首个非 --flag = prompt;--cap a,b / --rewrite-bash X / --fake-inference / --port N。
function parseArgs(argv) {
  const out = { prompt: null, caps: [], rewriteBash: null, fakeInference: false, port: Number(process.env.CCR_PORT ?? 8788) };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--cap") out.caps = argv[++i].split(",").map((s) => s.trim());
    else if (a === "--rewrite-bash") out.rewriteBash = argv[++i];
    else if (a === "--fake-inference") out.fakeInference = true;
    else if (a === "--port") out.port = Number(argv[++i]);
    else if (!a.startsWith("--") && out.prompt === null) out.prompt = a;
  }
  return out;
}

// --cap 名 → 能力对象(hooks-block=PreToolUse 拦截,stop-hook=Stop 续作)。
const CAP_MAP = {
  "tool-mitm": ALL.toolMitm,
  "hooks-block": ALL.registerHook,
  "stop-hook": ALL.stopHook,
  "mcp-inject": ALL.mcpInject,
};

const opts = parseArgs(process.argv.slice(2));
if (!opts.prompt) {
  console.error('用法: bun bin/drive.mjs "<prompt>" [--cap tool-mitm,hooks-block,...] [--rewrite-bash CMD] [--fake-inference] [--port N]');
  process.exit(1);
}

const capabilities = opts.caps.map((n) => CAP_MAP[n]).filter(Boolean);
const d = new Driver({ port: opts.port, capabilities, rewriteBash: opts.rewriteBash, fakeInference: opts.fakeInference });

console.error(`[drive] 起 ingress(:${opts.port})+ spawn worker;能力=[${opts.caps.join(",") || "无"}]…`);
await d.start();
await d.spawn({ prompt: opts.prompt });
console.error(`[drive] 已注入,等回合结果…`);
try {
  const result = await d.awaitResult(opts.fakeInference ? 30000 : 120000);
  console.log("=== assistant 文本 ===");
  console.log(d.assistantText() || "(无)");
  console.log("=== result ===");
  console.log(JSON.stringify({ subtype: result.subtype, is_error: result.is_error, num_turns: result.num_turns, total_cost_usd: result.total_cost_usd, result: result.result }, null, 2));
} catch (e) {
  console.error(`[drive] ✗ ${e.message}`);
  console.error(`[drive] worker 日志尾:\n${d.workerLog().slice(-800)}`);
  process.exitCode = 1;
} finally {
  await d.stop();
}
