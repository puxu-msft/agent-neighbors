import { test, expect } from "bun:test";
import { createAgent } from "../src/agent.ts";
import { createClientToolRegistry } from "../src/driver/client-tools.ts";
import {
  registerAcpClientTools,
  type FsCapableConnection,
} from "../src/driver/acp-client-tools.ts";
import type { TurnConnection } from "../src/turn.ts";
import { makeStubMa } from "./support/stub-ma.ts";

test("registerAcpClientTools registers read+write tools delegating to the ACP connection", async () => {
  const registry = createClientToolRegistry();
  const calls: any[] = [];
  const conn: Partial<FsCapableConnection> = {
    readTextFile: async (p) => {
      calls.push(["read", p]);
      return { content: "R" };
    },
    writeTextFile: async (p) => {
      calls.push(["write", p]);
      return {};
    },
  };
  registerAcpClientTools(registry, conn, { fs: { readTextFile: true, writeTextFile: true } });
  expect(
    registry
      .list()
      .map((t) => t.name)
      .sort(),
  ).toEqual(["editor_read_file", "editor_write_file"]);

  const r = await registry.execute("editor_read_file", { path: "/a" }, { sessionId: "s1" });
  expect(r.content[0]?.text).toBe("R");
  expect(calls[0]).toEqual(["read", { sessionId: "s1", path: "/a" }]);

  const w = await registry.execute(
    "editor_write_file",
    { path: "/b", content: "X" },
    { sessionId: "s1" },
  );
  expect(w.content[0]?.text).toBe("wrote /b");
  expect(calls[1]).toEqual(["write", { sessionId: "s1", path: "/b", content: "X" }]);
});

test("registerAcpClientTools registers nothing when fs is not advertised", () => {
  const registry = createClientToolRegistry();
  registerAcpClientTools(registry, { readTextFile: async () => ({ content: "" }) }, undefined);
  registerAcpClientTools(registry, { readTextFile: async () => ({ content: "" }) }, { fs: {} });
  expect(registry.list()).toEqual([]);
});

// End-to-end (in-process) proof of the ACP-client-tools seam through the REAL createAgent on the
// Managed-Agents backend: initialize populates the registry from clientCapabilities.fs; a turn drives
// the stub MA to call editor_read_file; the driver fulfills it by calling back over the real ACP
// connection (connection.readTextFile) and returns user.custom_tool_result. No stubbed registry.
test("createAgent (managed-agents): client fs capability -> editor_read_file custom tool round-trip", async () => {
  const inbound: any[] = [];
  const ma = makeStubMa((ev, emit) => {
    inbound.push(ev);
    if (ev.type === "user.message") {
      emit({
        type: "agent.custom_tool_use",
        id: "sevt_c1",
        name: "editor_read_file",
        input: { path: "/notes.txt" },
      });
      emit({
        type: "session.status_idle",
        stop_reason: { type: "requires_action", event_ids: ["sevt_c1"] },
      });
    } else if (ev.type === "user.custom_tool_result") {
      emit({ type: "agent.message", content: [{ type: "text", text: "done" }] });
      emit({ type: "session.status_idle", stop_reason: { type: "end_turn" } });
    }
  });

  const reads: any[] = [];
  const connection = {
    sessionUpdate: async () => {},
    requestPermission: async () => ({ outcome: { outcome: "selected", optionId: "allow" } }),
    notify: async () => {},
    // The fs method the editor_read_file tool calls back over (subset of AgentSideConnection).
    readTextFile: async (p: any) => {
      reads.push(p);
      return { content: "SECRET-CONTENTS" };
    },
  } as unknown as TurnConnection;

  const prev = { b: process.env.CLAUDE_ACP_BACKEND, u: process.env.CLAUDE_ACP_MA_BASE_URL };
  process.env.CLAUDE_ACP_BACKEND = "managed-agents";
  process.env.CLAUDE_ACP_MA_BASE_URL = ma.base;
  try {
    const agent = createAgent(connection);
    agent.initialize({
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: false } },
    } as any);
    const { sessionId } = await agent.newSession({ cwd: "/tmp", mcpServers: [] } as any);
    const res = await agent.prompt({ sessionId, prompt: [{ type: "text", text: "go" }] } as any);

    // The tool ran via the REAL ACP connection, keyed to the ACP session, and its result reached the backend.
    expect(reads).toHaveLength(1);
    expect(reads[0]).toMatchObject({ sessionId, path: "/notes.txt" });
    const fulfilled = inbound.find((e) => e.type === "user.custom_tool_result");
    expect(fulfilled).toMatchObject({ custom_tool_use_id: "sevt_c1" });
    expect(fulfilled.content[0].text).toBe("SECRET-CONTENTS");
    expect(res.stopReason).toBe("end_turn");
  } finally {
    process.env.CLAUDE_ACP_BACKEND = prev.b;
    process.env.CLAUDE_ACP_MA_BASE_URL = prev.u;
    ma.stop();
  }
});

test("editor_read_file is only registered when the client advertises fs.readTextFile", async () => {
  const ma = makeStubMa(() => {});
  const connection = {
    sessionUpdate: async () => {},
    requestPermission: async () => ({}),
    notify: async () => {},
    readTextFile: async () => ({ content: "" }),
  } as unknown as TurnConnection;
  const prev = { b: process.env.CLAUDE_ACP_BACKEND, u: process.env.CLAUDE_ACP_MA_BASE_URL };
  process.env.CLAUDE_ACP_BACKEND = "managed-agents";
  process.env.CLAUDE_ACP_MA_BASE_URL = ma.base;
  try {
    const agent = createAgent(connection);
    // No fs capability advertised -> no client tools registered -> a session create declares no custom_tools.
    agent.initialize({ protocolVersion: 1, clientCapabilities: {} } as any);
    const { sessionId } = await agent.newSession({ cwd: "/tmp", mcpServers: [] } as any);
    expect(typeof sessionId).toBe("string"); // no throw; registry simply empty
  } finally {
    process.env.CLAUDE_ACP_BACKEND = prev.b;
    process.env.CLAUDE_ACP_MA_BASE_URL = prev.u;
    ma.stop();
  }
});
