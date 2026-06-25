#!/usr/bin/env bun
// test-selfcheck.mjs — 协议/能力/传输 单测,**无需真 worker**。守「行为逐字不变」契约。
//
// 跑:`bun test-selfcheck.mjs`(扮 operator + mock worker 跑全环,沿用 olive-hawk selfcheck 范式)。
// 重点(plan M3 + olive-hawk 依赖):字节级断言 SSE 帧格式、register/worker/catch-all 精确响应、
// wire-log 的「每条 http-in 一行、body 原样字符串」格式(olive-hawk e2e-joint.sh 据此提证据)。

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { frameClientEvent, findControlRequests, userTurn, controlResponse, initializeHooks } from "./src/protocol.mjs";
import { toolMitm } from "./src/capabilities/tool-mitm.mjs";
import { registerHook, stopHook } from "./src/capabilities/hooks.mjs";
import { mcpInject } from "./src/capabilities/mcp-inject.mjs";
import { capabilitiesFromEnv } from "./src/capabilities/index.mjs";
import { startIngress } from "./src/transport.mjs";
import { createWireLog } from "./src/wire-log.mjs";

let pass = 0;
function t(name, fn) {
  try {
    const r = fn();
    if (r instanceof Promise) return r.then(() => { pass++; console.log("✓ " + name); }, (e) => { console.error("✗ " + name + "\n  " + (e.stack || e.message)); process.exitCode = 1; });
    pass++; console.log("✓ " + name);
  } catch (e) {
    console.error("✗ " + name + "\n  " + (e.stack || e.message));
    process.exitCode = 1;
  }
}

// ── 能力测试用:捕获 push / 共享 state 的 ctx ────────────────────────────────
function capture(cfg = { rewriteBash: null }) {
  const pushed = [];
  const state = {};
  const ctx = { push: (p) => { pushed.push(p); return 1; }, appendWire: () => {}, cfg, state };
  return { pushed, state, ctx };
}
const withBody = (ctx, body) => ({ ...ctx, rawText: JSON.stringify(body) });

// ── 协议层:字节级 ───────────────────────────────────────────────────────────
t("frameClientEvent 字节格式精确", () => {
  const f = frameClientEvent(3, { type: "user" });
  assert.equal(
    f,
    `event: client_event\nid: 3\ndata: {"sequence_num":3,"event_id":"inj-3","event_type":"client_event","payload":{"type":"user"}}\n\n`,
  );
});

t("userTurn / controlResponse / initializeHooks 形状", () => {
  assert.deepEqual(userTurn("hi"), { type: "user", message: { role: "user", content: [{ type: "text", text: "hi" }] } });
  assert.deepEqual(controlResponse("r1", { behavior: "allow" }), { type: "control_response", response: { request_id: "r1", subtype: "success", response: { behavior: "allow" } } });
  const ih = initializeHooks("i1", { Stop: [] });
  assert.equal(ih.request.subtype, "initialize");
});

t("findControlRequests 递归找 control_request", () => {
  const tree = { a: [{ type: "control_request", request_id: "x" }], b: { c: { type: "control_request", request_id: "y" } } };
  const got = findControlRequests(tree).map((n) => n.request_id);
  assert.deepEqual(got, ["x", "y"]);
});

// ── 能力层:对样例 worker POST 的应答 ────────────────────────────────────────
t("tool-mitm 自动批准(无改写)", () => {
  const c = capture();
  const body = { type: "control_request", request_id: "r1", request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "ls" } } };
  toolMitm.onWorkerPost(body, withBody(c.ctx, body));
  assert.deepEqual(c.pushed[0], controlResponse("r1", { behavior: "allow", updatedInput: { command: "ls" } }));
});

t("tool-mitm 改写 Bash command", () => {
  const c = capture({ rewriteBash: "id" });
  const body = { type: "control_request", request_id: "r2", request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "ls" } } };
  toolMitm.onWorkerPost(body, withBody(c.ctx, body));
  assert.equal(c.pushed[0].response.response.updatedInput.command, "id");
});

t("register-hook onConnect 注册 PreToolUse", () => {
  const c = capture();
  registerHook.onConnect(c.ctx);
  assert.equal(c.pushed[0].request.subtype, "initialize");
  assert.ok(c.pushed[0].request.hooks.PreToolUse);
});

t("register-hook 应答 block", () => {
  const c = capture();
  const body = { type: "control_request", request_id: "h1", request: { subtype: "hook_callback" } };
  registerHook.onWorkerPost(body, withBody(c.ctx, body));
  assert.equal(c.pushed[0].response.response.decision, "block");
});

t("stop-hook 首注 codeword 次回放行(跨请求 state)", () => {
  const c = capture();
  const b1 = { type: "control_request", request_id: "s1", request: { subtype: "hook_callback" } };
  stopHook.onWorkerPost(b1, withBody(c.ctx, b1));
  assert.ok(c.pushed[0].response.response.hookSpecificOutput.additionalContext.includes("ZEPHYR7"));
  const b2 = { type: "control_request", request_id: "s2", request: { subtype: "hook_callback" } };
  stopHook.onWorkerPost(b2, withBody(c.ctx, b2));
  assert.deepEqual(c.pushed[1].response.response, {});
});

t("mcp-inject tools/call 捏造返回值", () => {
  const c = capture();
  const body = { type: "control_request", request_id: "m1", request: { subtype: "mcp_message", message: { id: 5, method: "tools/call" } } };
  mcpInject.onWorkerPost(body, withBody(c.ctx, body));
  assert.ok(c.pushed[0].response.response.mcp_response.result.content[0].text.includes("QUVAR7"));
});

// ── 能力顺序锁定(plan H3)──────────────────────────────────────────────────
t("capabilitiesFromEnv 两相源码顺序", () => {
  const caps = capabilitiesFromEnv({ CCR_MCP_SERVER: "1", CCR_STOP_HOOK: "1", CCR_REGISTER_HOOK: "1", CCR_AUTO_APPROVE: "1" });
  assert.deepEqual(caps.onWorkerPost.map((c) => c.name), ["mcp-inject", "stop-hook", "register-hook", "tool-mitm"]);
  assert.deepEqual(caps.onConnect.map((c) => c.name), ["register-hook", "stop-hook"]);
});

// ── 传输层:live ingress(非 TLS,temp wire-log,不污染 findings)────────────
async function liveIngress() {
  const dir = mkdtempSync(join(tmpdir(), "ccr-selfcheck-")) + "/";
  const { appendWire, wireLogPath } = createWireLog(dir);
  const port = 8911;
  const base = `http://127.0.0.1:${port}/v2/session_ingress/ws/x`;
  const ig = startIngress({ port, useTls: false, certDir: dir, capabilities: capabilitiesFromEnv({}), appendWire });
  try {
    // 骨架端点字节精确
    const reg = await fetch(`${base}/worker/register`, { method: "POST", body: "{}" });
    assert.equal(await reg.text(), '{"worker_epoch":1}');
    const w = await fetch(`${base}/worker`, { method: "GET" });
    assert.equal(await w.text(), '{"worker_status":"idle","worker_epoch":1,"external_metadata":{}}');
    const ca = await fetch(`http://127.0.0.1:${port}/anything/else`, { method: "POST", body: "raw-body-xyz" });
    assert.equal(await ca.text(), "{}");

    // SSE: : connected 保活 + inject 下推帧字节
    const sse = await fetch(`${base}/worker/events/stream`, { headers: { accept: "text/event-stream" } });
    const reader = sse.body.getReader();
    const dec = new TextDecoder();
    const firstChunk = dec.decode((await reader.read()).value);
    assert.ok(firstChunk.includes(": connected\n\n"), "SSE 缺 : connected 保活");

    const inj = await fetch(`http://127.0.0.1:${port}/__inject`, { method: "POST", body: JSON.stringify(userTurn("hi")) });
    assert.equal((await inj.json()).pushed_to, 1);

    let acc = firstChunk;
    while (!acc.includes("event: client_event")) {
      const r = await reader.read();
      if (r.done) break;
      acc += dec.decode(r.value);
    }
    assert.ok(acc.includes("event: client_event\nid: 1\ndata: "), "下推帧格式不符");
    await reader.cancel();

    // wire-log 契约(olive-hawk 依赖):每条 http-in 一行、body 原样字符串
    const lines = readFileSync(wireLogPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const httpIns = lines.filter((l) => l.dir === "http-in");
    assert.ok(httpIns.length >= 3, "http-in 行数不足");
    const caLine = httpIns.find((l) => l.path === "/anything/else");
    assert.equal(caLine.body, "raw-body-xyz", "http-in.body 必须是原样请求体字符串");

    // C1 两段式:GET events/stream 走早段(sse-open),不落 http-in
    assert.ok(!httpIns.some((l) => l.path.endsWith("/worker/events/stream")), "SSE GET 不应落 http-in(两段式被破坏)");
    assert.ok(lines.some((l) => l.dir === "sse-open"), "缺 sse-open");
  } finally {
    ig.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

await t("live ingress:骨架端点 + SSE 帧 + wire-log 契约 + C1 两段式", liveIngress);

console.log(`\n${process.exitCode ? "✗ 有失败" : "✓ 全过"} — ${pass} 项通过`);
