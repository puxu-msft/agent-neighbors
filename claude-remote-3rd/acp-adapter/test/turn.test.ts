import { describe, expect, it } from "bun:test";
import type { SessionNotification } from "@agentclientprotocol/sdk";
import {
  createCanUseTool,
  driveTurn,
  extractPromptText,
  type TurnConnection,
} from "../src/turn.ts";
import { createInitialState } from "../src/reducer/state.ts";
import type { SdkMessage } from "../src/reducer/types.ts";
import { loadSdkMessages, loadStock, project } from "./golden.ts";

async function* fromArray<T>(items: T[]): AsyncIterable<T> {
  for (const item of items) {
    yield item;
  }
}

function recordingConnection(): {
  conn: TurnConnection;
  frames: Record<string, unknown>[];
  notifications: { method: string; params: Record<string, unknown> }[];
  permissionCalls: unknown[];
  permissionOutcome: { outcome: unknown };
} {
  const frames: Record<string, unknown>[] = [];
  const notifications: { method: string; params: Record<string, unknown> }[] = [];
  const permissionCalls: unknown[] = [];
  const permissionOutcome = { outcome: { outcome: "selected", optionId: "allow" } };
  return {
    frames,
    notifications,
    permissionCalls,
    permissionOutcome,
    conn: {
      async sessionUpdate(params: SessionNotification) {
        frames.push(params.update as unknown as Record<string, unknown>);
      },
      async requestPermission(params) {
        permissionCalls.push(params);
        return permissionOutcome as never;
      },
      async notify(method: string, params: Record<string, unknown>) {
        notifications.push({ method, params });
      },
    },
  };
}

describe("extractPromptText", () => {
  it("joins text blocks and ignores non-text", () => {
    expect(
      extractPromptText([
        { type: "text", text: "a" },
        { type: "image" },
        { type: "text", text: "b" },
      ]),
    ).toBe("ab");
  });
});

describe("driveTurn", () => {
  it("sends the reducer frames over the connection and returns the settle", async () => {
    const { conn, frames } = recordingConnection();
    const state = createInitialState();
    const settle = await driveTurn(fromArray(loadSdkMessages("simple-turn")), state, "s1", conn);
    const stock = loadStock("simple-turn");
    expect(settle).toEqual({
      stopReason: stock.response.stopReason,
      usage: stock.response.usage as never,
      costUsd: 0.021598,
      model: "claude-opus-4-8",
      numTurns: 1,
    });
    // The connection saw the same frames the golden reducer produces.
    expect(frames.map(project)).toEqual(
      stock.updates
        .filter((u) => u.sessionUpdate !== "available_commands_update")
        .map((u) => project(u.params)),
    );
  });

  it("falls back to end_turn when the stream yields no result", async () => {
    const { conn } = recordingConnection();
    const settle = await driveTurn(fromArray<SdkMessage>([]), createInitialState(), "s1", conn);
    expect(settle.stopReason).toBe("end_turn");
    expect(settle.usage.totalTokens).toBe(0);
  });

  it("sends Tier-3 events as `_claude/event` notifications (off the session/update stream)", async () => {
    const { conn, frames, notifications } = recordingConnection();
    const hookStarted = {
      type: "system",
      subtype: "hook_started",
      uuid: "u",
      session_id: "s",
      name: "PostToolUse",
    } as unknown as SdkMessage;
    await driveTurn(fromArray<SdkMessage>([hookStarted]), createInitialState(), "s1", conn);
    expect(frames).toEqual([]); // nothing on the session/update stream
    expect(notifications).toEqual([
      {
        method: "_claude/event",
        params: { sessionId: "s1", event: { kind: "hook_started", data: { name: "PostToolUse" } } },
      },
    ]);
  });
});

describe("createCanUseTool", () => {
  it("maps a tool request to request_permission and back to an SDK allow", async () => {
    const { conn, permissionCalls } = recordingConnection();
    const canUseTool = createCanUseTool(conn, "s1", "/work");
    const result = await canUseTool(
      "Write",
      { file_path: "/x", content: "y" },
      { toolUseID: "tu1" },
    );
    expect(permissionCalls).toHaveLength(1);
    const sent = permissionCalls[0] as {
      options: Array<{ optionId: string }>;
      toolCall: { toolCallId: string };
    };
    expect(sent.options.map((o) => o.optionId)).toEqual(["allow_always", "allow", "reject"]);
    expect(sent.toolCall.toolCallId).toBe("tu1");
    expect(result).toEqual({ behavior: "allow", updatedInput: { file_path: "/x", content: "y" } });
  });
});
