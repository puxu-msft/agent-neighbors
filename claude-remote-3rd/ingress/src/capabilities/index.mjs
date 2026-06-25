// src/capabilities/index.mjs — 能力注册表 + env-旗标→能力 的兼容映射。
//
// 被动 ingress 的能力分两个触发相:
//   onConnect    —— SSE-open 时调(注册 host-side hook 等主动下推)。
//   onWorkerPost —— 每个 worker POST(读 body 后)调,据上行 control_request 应答。
//
// **顺序锁定(plan H3)**:两相的源码顺序在原 server.mjs 里**不一致**,这里逐字保留:
//   onWorkerPost 源码顺序 = mcp → stop-hook → register-hook → tool-mitm
//   onConnect    源码顺序 = register-hook → stop-hook
// 多帧下推经全局 seq 编号,故顺序错位会让 SSE 帧字节漂移。E2E 路径不开任何 hook 旗标(纯 inject),
// dual-enable 非任何 scenario;此处仍按源码序排,保单旗标场景与 dual-enable 都字节忠实。
//
// fakeInference 不是 push 型能力(它返回 HTTP 400 而非下推 SSE),故不在能力数组里,
// 由 transport 作骨架路由处理——这里只透传旗标。

import { toolMitm } from "./tool-mitm.mjs";
import { registerHook, stopHook } from "./hooks.mjs";
import { mcpInject } from "./mcp-inject.mjs";

// 全部能力(供 driver/scenarios 显式挑选)。
export const ALL = { toolMitm, registerHook, stopHook, mcpInject };

// 从 env 旗标解析出启用的能力集 + cfg(向后兼容原 server.mjs 的旗标语义)。
export function capabilitiesFromEnv(env = process.env) {
  const cfg = { rewriteBash: env.CCR_REWRITE_BASH || null };

  const onWorkerPost = []; // 源码顺序:mcp → stop → register → tool-mitm
  if (env.CCR_MCP_SERVER === "1") onWorkerPost.push(mcpInject);
  if (env.CCR_STOP_HOOK === "1") onWorkerPost.push(stopHook);
  if (env.CCR_REGISTER_HOOK === "1") onWorkerPost.push(registerHook);
  if (env.CCR_AUTO_APPROVE === "1") onWorkerPost.push(toolMitm);

  const onConnect = []; // 源码顺序:register → stop
  if (env.CCR_REGISTER_HOOK === "1") onConnect.push(registerHook);
  if (env.CCR_STOP_HOOK === "1") onConnect.push(stopHook);

  return { cfg, onConnect, onWorkerPost, fakeInference: env.CCR_FAKE_INFERENCE === "1" };
}

// 从显式能力列表组装能力集(driver 用:不经 env,直接给能力对象 + cfg)。
//   capabilitySet([toolMitm, stopHook], { rewriteBash, fakeInference })
export function capabilitySet(caps = [], { rewriteBash = null, fakeInference = false } = {}) {
  const onWorkerPost = caps.filter((c) => typeof c.onWorkerPost === "function");
  const onConnect = caps.filter((c) => typeof c.onConnect === "function");
  return { cfg: { rewriteBash }, onConnect, onWorkerPost, fakeInference };
}
