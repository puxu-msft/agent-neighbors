#!/usr/bin/env node
// Deterministic fake of `claude` stream-json mode for the LOCAL Agent-SDK `query()` spawn shape —
// the free oracle that lets the primary path (spawn `src/index.ts` over real ACP stdio + default
// Local-SDK backend + a full turn) run end-to-end WITHOUT real claude or credits. Point the adapter
// at it with `CLAUDE_CODE_EXECUTABLE=<this>` (src/driver/local-sdk.ts threads it into
// pathToClaudeCodeExecutable). Complements test/support/fake-claude.mjs (which is a below-SDK
// out-frame REPLAYER for the shim tap); THIS one speaks the SDK's ABOVE-wire control protocol.
//
// Why interactive (not a wire.out.jsonl replay): the SDK sends `control_request{subtype:initialize}`
// with a freshly-generated `request_id` and BLOCKS in `initializationResult()` until it sees a
// `control_response` whose request_id MATCHES. A blind replay's recorded id never matches → hang.
// Same for the permission round-trip (`can_use_tool` → the host writes a `control_response` we must
// read). Protocol shapes verified against test/fixtures/simple-turn.wire.{in,out}.jsonl.
//
// Prompt directives (the driving test picks behavior by prompt text):
//   "USE_TOOL"  → declare one Write tool_use + ask permission; on the control_response, emit the
//                 tool_result (echoing allow/deny) then result end_turn.
//   "HANG"      → stream one assistant chunk then STAY OPEN (never self-settle) — a deterministic
//                 in-flight window whose ONLY exit is an interrupt. Lets a test drive a real
//                 mid-turn cancel over the wire without racing a permission gate (absorbs
//                 dc-smoke's cancel deterministically).
//   anything    → plain assistant text (default "READY") + result end_turn.
// An inbound `control_request{subtype:interrupt}` → result stop_reason "cancelled" PLUS a trailing
// `system:session_state_changed{state:idle}` — the real SDK emits both after an interrupt, and the
// consumer settles the cancelled turn at that idle (else it waits out the 30s force-cancel backstop).
//
// Env knobs (optional, for assertions): FAKE_QUERY_TEXT (assistant text, default "READY"),
// FAKE_QUERY_MODEL (default "claude-opus-4-8").
import { createInterface } from "node:readline";

const W = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const TEXT = process.env.FAKE_QUERY_TEXT ?? "READY";
const MODEL = process.env.FAKE_QUERY_MODEL ?? "claude-opus-4-8";
const rl = createInterface({ input: process.stdin });

// request_id → { toolUseId } awaiting a permission control_response
const awaiting = new Map();

function assistantText(uuid, text) {
  W({
    type: "assistant",
    parent_tool_use_id: null,
    uuid: "a_" + uuid,
    message: {
      id: "msg_" + uuid,
      role: "assistant",
      model: MODEL,
      content: [{ type: "text", text }],
    },
  });
}
function settle(uuid, result) {
  W({
    type: "result",
    subtype: "success",
    is_error: false,
    uuid: "r_" + uuid,
    result,
    stop_reason: "end_turn",
    usage: { input_tokens: 3, output_tokens: 2 },
    total_cost_usd: 0.001,
  });
}

rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }

  if (msg.type === "control_request" && msg.request?.subtype === "initialize") {
    // Unblock initializationResult() — request_id MUST match the one the SDK sent.
    W({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: msg.request_id,
        response: { commands: [], output_style: "default", models: [] },
      },
    });
    W({
      type: "system",
      subtype: "init",
      session_id: "fake-query-sess",
      cwd: process.cwd(),
      tools: [],
      claude_code_version: "9.9.9",
    });
    return;
  }

  if (msg.type === "control_request" && msg.request?.subtype === "interrupt") {
    W({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "interrupted",
      stop_reason: "cancelled",
      usage: {},
    });
    // The real SDK emits a trailing idle after the interrupt's terminal result; the consumer
    // settles the cancelled turn AT that idle (its own result is dropped at the settle gate).
    // Without it a HANG turn would settle only via the 30s force-cancel backstop.
    W({
      type: "system",
      subtype: "session_state_changed",
      state: "idle",
      session_id: "fake-query-sess",
    });
    return;
  }

  // The host's answer to a can_use_tool gate: emit the tool_result (echoing the decision), then settle.
  if (msg.type === "control_response") {
    const requestId = msg?.response?.request_id;
    const a = awaiting.get(requestId);
    if (!a) return;
    awaiting.delete(requestId);
    const behavior = msg?.response?.response?.behavior ?? "allow";
    W({
      type: "user",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: a.toolUseId,
            content: [{ type: "text", text: `confirmed:${behavior}` }],
            is_error: behavior === "deny",
          },
        ],
      },
    });
    settle(a.uuid, `tool:${behavior}`);
    return;
  }

  if (msg.type === "user") {
    const uuid = msg.uuid ?? "u";
    // Echo the replay-user-message the SDK correlates the turn by (extraArgs replay-user-messages).
    W({ type: "user", message: msg.message, parent_tool_use_id: null, uuid, isReplay: true });
    const text = extractText(msg.message);

    if (text.includes("USE_TOOL")) {
      const toolUseId = "tool_" + uuid;
      const requestId = "req_" + uuid;
      const input = { file_path: "/tmp/fake.txt", content: "ok" };
      W({
        type: "assistant",
        parent_tool_use_id: null,
        uuid: "a_" + uuid,
        message: {
          id: "msg_" + uuid,
          role: "assistant",
          model: MODEL,
          content: [{ type: "tool_use", id: toolUseId, name: "Write", input }],
        },
      });
      W({
        type: "control_request",
        request_id: requestId,
        request: { subtype: "can_use_tool", tool_name: "Write", input, tool_use_id: toolUseId },
      });
      awaiting.set(requestId, { toolUseId, uuid }); // block until the host answers
      return;
    }

    if (text.includes("HANG")) {
      // Stream one assistant chunk so the turn is visibly in-flight, then STAY OPEN — no
      // settle. The only exit is the interrupt branch above, which is what makes a cancel
      // over the wire a non-vacuous, deterministic proof (a HANG turn NEVER self-settles).
      assistantText(uuid, TEXT);
      return;
    }

    assistantText(uuid, TEXT);
    settle(uuid, TEXT);
  }
});

function extractText(message) {
  const c = message?.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c))
    return c.map((b) => (typeof b === "string" ? b : (b?.text ?? ""))).join(" ");
  return "";
}
