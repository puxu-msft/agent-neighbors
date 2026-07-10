import { test, expect } from "bun:test";
import { createManagedAgentsDriver } from "../src/driver/managed-agents.ts";
import type { ResolvePermission } from "../src/driver/types.ts";
import { makeStubMa } from "./support/stub-ma.ts";

const noopResolve = (async () => ({
  behavior: "allow",
  updatedInput: {},
})) as unknown as ResolvePermission;

// A plain turn must surface as system/init -> assistant -> result, with the MA session id captured.
test("ManagedAgentsDriver drives a plain turn: system/init -> assistant -> result", async () => {
  const ma = makeStubMa((ev, emit) => {
    if (ev.type === "user.message") {
      emit({ type: "session.status_running" });
      emit({ type: "agent.message", content: [{ type: "text", text: "echo:hi" }] });
      emit({ type: "session.status_idle", stop_reason: { type: "end_turn" } });
    }
  });
  const driver = createManagedAgentsDriver({
    kind: "managed-agents",
    maBaseUrl: ma.base,
    apiKey: "sk",
  });

  try {
    let captured: string | undefined;
    const out: any[] = [];
    for await (const m of driver.runTurn({
      prompt: "hi",
      cwd: "/tmp",
      sessionId: "acp-1",
      firstPrompt: true,
      sdkSessionId: undefined,
      resumeSessionAt: undefined,
      abort: new AbortController(),
      resolvePermission: noopResolve,
      onSessionId: (id) => {
        captured = id;
      },
    }))
      out.push(m);

    expect(out[0]).toMatchObject({ type: "system", subtype: "init" });
    expect(out.find((m) => m.type === "assistant").message.content[0].text).toBe("echo:hi");
    expect(out.find((m) => m.type === "result").stop_reason).toBe("end_turn");
    expect(captured).toMatch(/^session_/);
  } finally {
    ma.stop();
  }
});

test("session/cancel mid-turn posts user.interrupt and ends as cancelled", async () => {
  const inbound: any[] = [];
  const ma = makeStubMa((ev, emit) => {
    inbound.push(ev);
    if (ev.type === "user.message") {
      emit({ type: "session.status_running" });
      emit({ type: "agent.message", content: [{ type: "text", text: "thinking" }] });
      // deliberately do NOT end — the turn hangs until interrupted
    } else if (ev.type === "user.interrupt") {
      emit({ type: "session.status_idle", stop_reason: { type: "end_turn" } });
    }
  });
  const abort = new AbortController();
  const driver = createManagedAgentsDriver({
    kind: "managed-agents",
    maBaseUrl: ma.base,
    apiKey: "sk",
  });
  try {
    const out: any[] = [];
    for await (const m of driver.runTurn({
      prompt: "hi",
      cwd: "/tmp",
      sessionId: "acp-1",
      firstPrompt: true,
      sdkSessionId: undefined,
      resumeSessionAt: undefined,
      abort,
      resolvePermission: noopResolve,
      onSessionId: () => {},
    })) {
      out.push(m);
      if (m.type === "assistant") abort.abort(); // user hit cancel mid-stream
    }
    expect(inbound.some((e) => e.type === "user.interrupt")).toBe(true);
    expect(out.find((m) => m.type === "result")?.stop_reason).toBe("cancelled");
  } finally {
    ma.stop();
  }
});

test("retries_exhausted idle -> result with stop_reason max_turn_requests", async () => {
  const ma = makeStubMa((ev, emit) => {
    if (ev.type === "user.message")
      emit({ type: "session.status_idle", stop_reason: { type: "retries_exhausted" } });
  });
  const driver = createManagedAgentsDriver({
    kind: "managed-agents",
    maBaseUrl: ma.base,
    apiKey: "sk",
  });
  try {
    const out: any[] = [];
    for await (const m of driver.runTurn({
      prompt: "hi",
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
    expect(out.find((m) => m.type === "result").stop_reason).toBe("max_turn_requests");
  } finally {
    ma.stop();
  }
});
