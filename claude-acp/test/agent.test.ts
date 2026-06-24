import { describe, expect, it } from "bun:test";
import { createNoopAgent } from "../src/agent.ts";

// Direct, in-process unit tests of the no-op agent's per-method behavior. These
// run in the test process (unlike the stdio smoke test's subprocess), so they
// are what in-process coverage actually sees.

describe("createNoopAgent", () => {
  it("initialize advertises protocol version 1 and agent identity", () => {
    const agent = createNoopAgent();
    const res = agent.initialize({
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: false },
    });
    expect(res).toMatchObject({
      protocolVersion: 1,
      agentInfo: { name: "claude-acp", version: expect.any(String) },
      agentCapabilities: {},
    });
  });

  it("initialize does NOT advertise _meta.claudeCode yet (Stage 1 adds it)", () => {
    const agent = createNoopAgent();
    const res = agent.initialize({
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: false },
    });
    expect((res as { _meta?: unknown })._meta).toBeUndefined();
  });

  it("newSession returns a distinct session id each call", async () => {
    const agent = createNoopAgent();
    const a = await agent.newSession({ cwd: "/tmp", mcpServers: [] });
    const b = await agent.newSession({ cwd: "/tmp", mcpServers: [] });
    expect(typeof a.sessionId).toBe("string");
    expect(a.sessionId).not.toBe(b.sessionId);
  });

  it("prompt ends the turn immediately (no model driven in Stage 0)", () => {
    const agent = createNoopAgent();
    const res = agent.prompt({ sessionId: "s1", prompt: [{ type: "text", text: "hi" }] });
    expect(res).toEqual({ stopReason: "end_turn" });
  });

  it("authenticate and cancel are no-ops", () => {
    const agent = createNoopAgent();
    expect(agent.authenticate({ methodId: "none" })).toBeUndefined();
    expect(agent.cancel({ sessionId: "s1" })).toBeUndefined();
  });
});
