#!/usr/bin/env node
// Deterministic fake of `claude` stream-json mode that exercises the permission control wire.
//
// On a user.message containing "USE_TOOL" it declares a tool (assistant tool_use block) and asks
// permission (control_request{can_use_tool}), then BLOCKS until it receives the matching
// control_response(s) on stdin before emitting the tool_result(s) + result. "USE_TWO" declares two
// tools (two pending gates). The tool_result echoes the received behavior ("confirmed:allow"/deny)
// so a test can observe what control_response the Session wrote. Any other prompt is a plain echo.
import { createInterface } from "node:readline";

const W = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const rl = createInterface({ input: process.stdin });

// request_id -> { toolUseId, input } awaiting a control_response
const awaiting = new Map();

function declareTool(toolUseId, requestId, input) {
  W({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: toolUseId, name: "Write", input }], stop_reason: null, type: "message" } });
  W({ type: "control_request", request_id: requestId, request: { subtype: "can_use_tool", tool_name: "Write", input, tool_use_id: toolUseId } });
  awaiting.set(requestId, { toolUseId, input });
}

rl.on("line", (raw) => {
  if (!raw.trim()) return;
  let msg;
  try { msg = JSON.parse(raw); } catch { return; }

  // Ignore inbound control_requests (e.g. the host registering custom tools via mcp_set_servers) —
  // real claude handles these silently, not as a prompt.
  if (msg.type === "control_request") return;

  if (msg.type === "control_response") {
    // An mcp_response (custom-tool fulfillment) carries the tools/call result; a permission response carries behavior.
    const mcpResponse = msg?.response?.response?.mcp_response;
    if (mcpResponse !== undefined) {
      const text = mcpResponse?.result?.content?.map?.((b) => b.text ?? "").join("") ?? mcpResponse?.error?.message ?? "";
      W({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: `custom:${text}` }], stop_reason: null, type: "message" } });
      W({ type: "result", subtype: "success", is_error: false, result: `custom:${text}`, stop_reason: "end_turn" });
      return;
    }
    const requestId = msg?.response?.request_id;
    const behavior = msg?.response?.response?.behavior ?? "allow";
    const a = awaiting.get(requestId);
    if (!a) return;
    awaiting.delete(requestId);
    // Emit the tool_result for this tool, echoing the behavior so the test can observe allow vs deny.
    W({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: a.toolUseId, content: [{ type: "text", text: `confirmed:${behavior}` }], is_error: behavior === "deny" }] } });
    if (awaiting.size === 0) W({ type: "result", subtype: "success", is_error: false, result: "done", stop_reason: "end_turn" });
    return;
  }

  const c = msg?.message?.content;
  const text = typeof c === "string" ? c : Array.isArray(c) ? c.map((b) => b.text ?? "").join("") : "";
  if (text.includes("USE_CUSTOM")) {
    // Simulate claude calling a client-registered custom tool over the MCP control channel.
    W({ type: "control_request", request_id: "mcpc_1", request: { subtype: "mcp_message", server_name: "acp-custom", message: { jsonrpc: "2.0", id: "m1", method: "tools/call", params: { name: "get_thing", arguments: { q: "x" } } } } });
  } else if (text.includes("USE_TWO")) {
    declareTool("toolu_t1", "req_t1", { file_path: "/tmp/a", content: "1" });
    declareTool("toolu_t2", "req_t2", { file_path: "/tmp/b", content: "2" });
  } else if (text.includes("USE_TOOL")) {
    declareTool("toolu_t1", "req_t1", { file_path: "/tmp/a", content: "1" });
  } else {
    W({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: `echo:${text}` }], stop_reason: null, type: "message" } });
    W({ type: "result", subtype: "success", is_error: false, result: `echo:${text}`, stop_reason: "end_turn" });
  }
});
