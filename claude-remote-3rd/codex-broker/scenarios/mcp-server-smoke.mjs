/**
 * mcp-server-smoke — $0 smoke for the stdio server wiring (src/mcp/server.mjs).
 * No real codex, no real stdio client: asserts the registration + schema mapping
 * + the async-teardown-before-exit ordering (the acceptance-#5 reaper mechanism).
 *
 * Run: bun scenarios/mcp-server-smoke.mjs
 */
import { buildServer, paramsToZodShape } from "../src/mcp/server.mjs";
import { exitOnDisconnect } from "../src/mcp/_exit-on-disconnect.mjs";
import { z } from "zod";

let failures = 0;
function check(label, cond) {
  const ok = !!cond;
  console.log(`${ok ? "✓" : "✗"} ${label}`);
  if (!ok) failures++;
}

async function run() {
  // ---- buildServer registers the Phase-6 surface (11 ll_* + 6 high-level) ----
  const fakeManager = { teardown: async () => {} };
  const { server, toolNames } = buildServer(fakeManager);
  check("buildServer constructs a server", !!server && typeof server === "object");
  check("registers exactly the 17 Phase-6 tools", toolNames.slice().sort().join(",") === "ll_answer,ll_await,ll_interrupt,ll_list,ll_open,ll_poll,ll_recv_mode,ll_resume,ll_send,ll_status,ll_stop,poll,recv,resume,send,spawn,stop");

  // ---- paramsToZodShape: required / optional / enum mapping ----
  const sendShape = z.object(paramsToZodShape({ handle: { type: "string", required: true }, text: { type: "string", required: true } }));
  check("required fields reject a missing value", sendShape.safeParse({ handle: "h" }).success === false);
  check("all-required-present parses", sendShape.safeParse({ handle: "h", text: "hi" }).success === true);

  const startShape = z.object(paramsToZodShape({ cwd: { type: "string" }, sandbox: { type: "object" } }));
  check("optional fields parse when omitted", startShape.safeParse({}).success === true);
  check("object param accepts an object", startShape.safeParse({ sandbox: { type: "workspaceWrite" } }).success === true);

  const answerShape = z.object(paramsToZodShape({ decision: { type: "string", required: true, enum: ["approve", "decline"] } }));
  check("enum param accepts a valid value", answerShape.safeParse({ decision: "approve" }).success === true);
  check("enum param rejects an invalid value", answerShape.safeParse({ decision: "maybe" }).success === false);

  // ---- exitOnDisconnect awaits manager.teardown() BEFORE process.exit (#5) ----
  const order = [];
  const realExit = process.exit;
  process.exit = (code) => { order.push(`exit:${code ?? 0}`); }; // stub (do NOT actually exit)
  try {
    const manager = { teardown: async () => { await Promise.resolve(); order.push("teardown"); } };
    const transport = { onclose: null };
    exitOnDisconnect(transport, manager);
    transport.onclose(); // simulate client disconnect via the SDK transport
    await new Promise((r) => setTimeout(r, 10)); // let the async bye() drain
    check("teardown runs before exit (child reaped before we quit — acceptance #5)", order.join(",") === "teardown,exit:0");
  } finally {
    process.exit = realExit;
  }

  console.log(failures === 0 ? "\nSELF-CONSISTENCY: PASS (server wiring smoke)" : `\nFAIL: ${failures} check(s)`);
  if (failures > 0) process.exit(1);
}

run().catch((err) => {
  console.error("scenario crashed:", err);
  process.exit(1);
});
