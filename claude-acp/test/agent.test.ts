import { describe, expect, it } from "bun:test";
import type { RequestPermissionResponse, SessionNotification } from "@agentclientprotocol/sdk";
import { createAgent } from "../src/agent.ts";
import type { TurnConnection } from "../src/turn.ts";

// Unit tests of the forked agent's non-prompt methods with a mock connection.
// The prompt path drives the live SDK `query()` (it spawns claude) and is
// validated end-to-end by the stdio smoke test, not here.

const mockConnection: TurnConnection = {
  async sessionUpdate(_params: SessionNotification) {},
  async requestPermission(): Promise<RequestPermissionResponse> {
    return { outcome: { outcome: "cancelled" } } as RequestPermissionResponse;
  },
  async notify(_method: string, _params: Record<string, unknown>) {},
};

describe("createAgent", () => {
  it("initialize advertises protocol version 1 and the _meta.claudeCode.enhanced block (flags off)", () => {
    const agent = createAgent(mockConnection);
    const res = agent.initialize({
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: false },
    });
    expect(res).toMatchObject({
      protocolVersion: 1,
      agentInfo: { name: "claude-acp" },
    });
    const caps = (
      res as { agentCapabilities?: { _meta?: { claudeCode?: { enhanced?: { usage?: boolean } } } } }
    ).agentCapabilities;
    expect(caps?._meta?.claudeCode?.enhanced?.usage).toBe(true);
  });

  it("newSession returns a distinct session id each call", async () => {
    const agent = createAgent(mockConnection);
    const a = await agent.newSession({ cwd: "/tmp", mcpServers: [] });
    const b = await agent.newSession({ cwd: "/tmp", mcpServers: [] });
    expect(typeof a.sessionId).toBe("string");
    expect(a.sessionId).not.toBe(b.sessionId);
  });

  it("authenticate is a no-op and cancel on an unknown session is safe", async () => {
    const agent = createAgent(mockConnection);
    expect(agent.authenticate({ methodId: "none" })).toBeUndefined();
    await expect(agent.cancel!({ sessionId: "does-not-exist" })).resolves.toBeUndefined();
  });
});
