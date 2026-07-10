import { test, expect } from "bun:test";
import { createManagedAgentsDriver } from "../src/driver/managed-agents.ts";
import { createClientToolRegistry } from "../src/driver/client-tools.ts";
import type { ResolvePermission } from "../src/driver/types.ts";
import { makeStubMa } from "./support/stub-ma.ts";

const noopResolve = (async () => ({
  behavior: "allow",
  updatedInput: {},
})) as unknown as ResolvePermission;

function customToolMa() {
  const inbound: any[] = [];
  const ma = makeStubMa((ev, emit) => {
    inbound.push(ev);
    if (ev.type === "user.message") {
      emit({ type: "agent.custom_tool_use", id: "sevt_c1", name: "get_thing", input: { q: 1 } });
      emit({
        type: "session.status_idle",
        stop_reason: { type: "requires_action", event_ids: ["sevt_c1"] },
      });
    } else if (ev.type === "user.custom_tool_result") {
      emit({ type: "agent.message", content: [{ type: "text", text: "ok" }] });
      emit({ type: "session.status_idle", stop_reason: { type: "end_turn" } });
    }
  });
  return { ma, inbound };
}

async function drain(driver: ReturnType<typeof createManagedAgentsDriver>) {
  const out: any[] = [];
  for await (const m of driver.runTurn({
    prompt: "go",
    cwd: "/tmp",
    sessionId: "acp-1",
    firstPrompt: true,
    sdkSessionId: undefined,
    resumeSessionAt: undefined,
    abort: new AbortController(),
    resolvePermission: noopResolve,
    onSessionId: () => {},
  }))
    out.push(m);
  return out;
}

test("agent.custom_tool_use -> registry.execute -> user.custom_tool_result -> resume", async () => {
  const { ma, inbound } = customToolMa();
  const registry = createClientToolRegistry();
  let calledWith: any;
  registry.register({ name: "get_thing" }, (input) => {
    calledWith = input;
    return { content: [{ type: "text", text: "THE-RESULT" }] };
  });
  const driver = createManagedAgentsDriver(
    { kind: "managed-agents", maBaseUrl: ma.base, apiKey: "sk" },
    { clientTools: registry },
  );

  try {
    const out = await drain(driver);
    expect(calledWith).toEqual({ q: 1 });
    const fulfilled = inbound.find((e) => e.type === "user.custom_tool_result");
    expect(fulfilled).toMatchObject({ custom_tool_use_id: "sevt_c1", is_error: false });
    expect(fulfilled.content[0].text).toBe("THE-RESULT");
    expect(out.find((m) => m.type === "result").stop_reason).toBe("end_turn");
  } finally {
    ma.stop();
  }
});

test("an unregistered custom tool returns an is_error result (no silent drop)", async () => {
  const { ma, inbound } = customToolMa();
  const driver = createManagedAgentsDriver(
    { kind: "managed-agents", maBaseUrl: ma.base, apiKey: "sk" },
    { clientTools: createClientToolRegistry() },
  );
  try {
    await drain(driver);
    const fulfilled = inbound.find((e) => e.type === "user.custom_tool_result");
    expect(fulfilled.is_error).toBe(true);
    expect(fulfilled.content[0].text).toMatch(/unknown tool/);
  } finally {
    ma.stop();
  }
});
