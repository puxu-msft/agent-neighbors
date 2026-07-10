import { test, expect } from "bun:test";
import { createManagedAgentsDriver } from "../src/driver/managed-agents.ts";
import type { ResolvePermission } from "../src/driver/types.ts";
import { createCanUseTool, type TurnConnection } from "../src/turn.ts";
import { makeStubMa } from "./support/stub-ma.ts";

/** A stub MA that gates one tool: user.message -> agent.tool_use + requires_action; the confirmation
 *  resumes to end_turn. Records every inbound event the driver POSTs. */
function gatedMa() {
  const inbound: any[] = [];
  const ma = makeStubMa((ev, emit) => {
    inbound.push(ev);
    if (ev.type === "user.message") {
      emit({ type: "agent.tool_use", id: "sevt_t1", name: "Write", input: { p: 1 } });
      emit({
        type: "session.status_idle",
        stop_reason: { type: "requires_action", event_ids: ["sevt_t1"] },
      });
    } else if (ev.type === "user.tool_confirmation") {
      emit({
        type: "agent.tool_result",
        tool_use_id: "sevt_t1",
        content: [{ type: "text", text: "done" }],
        is_error: ev.result === "deny",
      });
      emit({ type: "session.status_idle", stop_reason: { type: "end_turn" } });
    }
  });
  return { ma, inbound };
}

async function drain(
  driver: ReturnType<typeof createManagedAgentsDriver>,
  resolvePermission: ResolvePermission,
) {
  const out: any[] = [];
  for await (const m of driver.runTurn({
    prompt: "USE_TOOL",
    cwd: "/tmp",
    sessionId: "acp-1",
    firstPrompt: true,
    sdkSessionId: undefined,
    resumeSessionAt: undefined,
    abort: new AbortController(),
    resolvePermission,
    onSessionId: () => {},
  }))
    out.push(m);
  return out;
}

test("requires_action -> real createCanUseTool round-trip -> user.tool_confirmation{allow} -> resume", async () => {
  const { ma, inbound } = gatedMa();
  const reqs: any[] = [];
  const connection = {
    sessionUpdate: async () => {},
    notify: async () => {},
    requestPermission: async (params: any) => {
      reqs.push(params);
      return { outcome: { outcome: "selected", optionId: "allow" } };
    },
  } as unknown as TurnConnection;
  const driver = createManagedAgentsDriver({
    kind: "managed-agents",
    maBaseUrl: ma.base,
    apiKey: "sk",
  });

  try {
    const out = await drain(
      driver,
      createCanUseTool(connection, "acp-1", "/tmp") as unknown as ResolvePermission,
    );
    // The ACP session/request_permission round-trip happened, keyed to the tool_use event id.
    expect(reqs).toHaveLength(1);
    expect(reqs[0].toolCall.toolCallId).toBe("sevt_t1");
    // The driver replied with an allow confirmation and the turn resumed to end_turn.
    const confirm = inbound.find((e) => e.type === "user.tool_confirmation");
    expect(confirm).toMatchObject({ result: "allow", tool_use_id: "sevt_t1" });
    expect(out.find((m) => m.type === "result").stop_reason).toBe("end_turn");
  } finally {
    ma.stop();
  }
});

test("fail-closed: an allow that rewrites tool input is denied over MA (no updatedInput field)", async () => {
  const { ma, inbound } = gatedMa();
  const rewrite = (async () => ({
    behavior: "allow",
    updatedInput: { p: 999 },
  })) as unknown as ResolvePermission; // != input {p:1}
  const driver = createManagedAgentsDriver({
    kind: "managed-agents",
    maBaseUrl: ma.base,
    apiKey: "sk",
  });
  try {
    await drain(driver, rewrite);
    const confirm = inbound.find((e) => e.type === "user.tool_confirmation");
    expect(confirm.result).toBe("deny");
  } finally {
    ma.stop();
  }
});

test("cancel: resolvePermission throwing -> deny to unblock + cancelled result", async () => {
  const { ma, inbound } = gatedMa();
  const cancel = (async () => {
    throw new Error("Tool use aborted");
  }) as unknown as ResolvePermission;
  const driver = createManagedAgentsDriver({
    kind: "managed-agents",
    maBaseUrl: ma.base,
    apiKey: "sk",
  });
  try {
    const out = await drain(driver, cancel);
    const confirm = inbound.find((e) => e.type === "user.tool_confirmation");
    expect(confirm).toMatchObject({ result: "deny", deny_message: "cancelled" });
    expect(out.find((m) => m.type === "result").stop_reason).toBe("cancelled");
  } finally {
    ma.stop();
  }
});
