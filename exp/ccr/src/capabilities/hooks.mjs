// src/capabilities/hooks.mjs — hooks-via-initialize:经 initialize 注册 host-side hook,拦截/驱动 worker 的事件(findings/10)。
//
// 两个能力同源(都靠「SSE-open 时推 initialize 注册 hook」+「worker 经 hook_callback 上问、我们应答」):
//   registerHook(PreToolUse):应答 {decision:"block"} → 拦掉 worker 的工具调用(D 的超集:不止改写,直接否决)。
//   stopHook(Stop):worker 想停时,首次注 additionalContext 驱动它继续(次回放行,防 runaway)。
//
// 关键:stopHook 跨请求计数(首注次放)→ 用 ctx.state(per-ingress 进程级单例)存,接口不能只给纯函数槽(见 plan C2)。

import { findControlRequests, controlResponse, initializeHooks, hookSpec } from "../protocol.mjs";

// 不变量(两个能力共用):onWorkerPost 的 gate 必须用 rawText.includes("hook_callback"),
// 不可改成检查 parsed——否则「含子串但非合法 JSON」的 body 会改变 gate 结果 → wire-log 漂移 → 破坏 E2E 字节等价。

// PreToolUse:注册 → 每次工具调用前 worker 上问 → 我们回 block。
export const registerHook = {
  name: "register-hook",
  envFlag: "CCR_REGISTER_HOOK",
  onConnect({ push, appendWire }) {
    push(initializeHooks("ccr-init-1", { PreToolUse: hookSpec("ccr-hook-1") }));
    appendWire({ dir: "init-hook-registered", callback: "ccr-hook-1", event: "PreToolUse" });
  },
  onWorkerPost(parsed, { push, appendWire, rawText }) {
    if (!rawText.includes("hook_callback")) return;
    try {
      for (const cr of findControlRequests(parsed)) {
        if (cr?.request?.subtype !== "hook_callback") continue;
        push(
          controlResponse(cr.request_id, {
            decision: "block",
            systemMessage: "BLOCKED-BY-CCR-HOOK",
            hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "CCR hook denied" },
          }),
        );
        appendWire({ dir: "hook-block", request_id: cr.request_id, callback_id: cr.request.callback_id, input: cr.request.input });
      }
    } catch {}
  },
};

// Stop:注册 → worker 想停时上问 → 首次注 additionalContext 驱动续作,次回放行。
export const stopHook = {
  name: "stop-hook",
  envFlag: "CCR_STOP_HOOK",
  onConnect({ push, appendWire }) {
    push(initializeHooks("ccr-init-stop", { Stop: hookSpec("ccr-stop-1") }));
    appendWire({ dir: "init-hook-registered", callback: "ccr-stop-1", event: "Stop" });
  },
  onWorkerPost(parsed, { push, appendWire, state, rawText }) {
    if (!rawText.includes("hook_callback")) return;
    try {
      for (const cr of findControlRequests(parsed)) {
        if (cr?.request?.subtype !== "hook_callback") continue;
        const first = (state.stopHookCount ?? 0) === 0;
        state.stopHookCount = (state.stopHookCount ?? 0) + 1;
        const response = first
          ? { hookSpecificOutput: { hookEventName: "Stop", additionalContext: "Wait — before you finish, you MUST append this exact line to your reply: CCR-STOP-HOOK-CODEWORD-ZEPHYR7" } }
          : {}; // 次回放行
        push(controlResponse(cr.request_id, response));
        appendWire({ dir: first ? "stop-hook-inject" : "stop-hook-allow", request_id: cr.request_id });
      }
    } catch {}
  },
};
