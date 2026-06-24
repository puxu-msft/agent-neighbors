import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "bun:test";
import {
  buildPermissionRequest,
  mapPermissionOutcome,
  type PermissionSuggestion,
} from "../src/reducer/permission.ts";
import { loadSdkMessages, loadStock } from "./golden.ts";

const FIXTURE_DIR = fileURLToPath(new URL("./fixtures/", import.meta.url));

interface CanUseTool {
  tool_name: string;
  input: Record<string, unknown>;
  tool_use_id: string;
  permission_suggestions?: PermissionSuggestion[];
}

/** Pull the can_use_tool control_request out of a wire capture (binary → SDK). */
function loadCanUseTool(name: string): CanUseTool {
  const lines = readFileSync(`${FIXTURE_DIR}${name}.wire.out.jsonl`, "utf8").trim().split("\n");
  for (const line of lines) {
    const msg = JSON.parse(line) as { type?: string; request?: { subtype?: string } & CanUseTool };
    if (msg.type === "control_request" && msg.request?.subtype === "can_use_tool") {
      return msg.request;
    }
  }
  throw new Error(`no can_use_tool in ${name}.wire.out.jsonl`);
}

function initCwd(name: string): string | undefined {
  for (const msg of loadSdkMessages(name)) {
    if (msg.type === "system" && msg.subtype === "init" && typeof msg.cwd === "string") {
      return msg.cwd;
    }
  }
  return undefined;
}

describe("permission round-trip — tool-turn", () => {
  it("buildPermissionRequest reproduces the stock session/request_permission", () => {
    const cut = loadCanUseTool("tool-turn");
    const stock = loadStock("tool-turn");
    const agentRequest = stock.agentRequests[0];
    expect(agentRequest?.method).toBe("session/request_permission");
    const stockParams = agentRequest!.params as {
      options: unknown;
      sessionId: string;
      toolCall: unknown;
    };

    const built = buildPermissionRequest({
      toolName: cut.tool_name,
      toolInput: cut.input,
      toolUseId: cut.tool_use_id,
      sessionId: stockParams.sessionId,
      suggestions: cut.permission_suggestions,
      cwd: initCwd("tool-turn"),
    });

    // Options (kinds, optionIds, and the suggestion-derived "Always Allow" label)
    // match the stock exactly.
    expect(built.options).toEqual(stockParams.options as never);
    // The tool-call preview matches the stock's structurally.
    expect(built.toolCall).toEqual(stockParams.toolCall as never);
  });

  it("maps the client's allow_once outcome to an SDK allow", () => {
    const cut = loadCanUseTool("tool-turn");
    const stock = loadStock("tool-turn");
    const outcome = (
      stock.agentRequests[0]!.response as { outcome: { outcome: "selected"; optionId: string } }
    ).outcome;
    const result = mapPermissionOutcome(
      outcome,
      cut.tool_name,
      cut.input,
      cut.permission_suggestions,
    );
    expect(result).toEqual({ behavior: "allow", updatedInput: cut.input });
  });

  it("throws on a cancelled outcome (turn cancels)", () => {
    expect(() => mapPermissionOutcome({ outcome: "cancelled" }, "Write", {})).toThrow(
      "Tool use aborted",
    );
  });

  it("denies on a reject outcome", () => {
    const result = mapPermissionOutcome({ outcome: "selected", optionId: "reject" }, "Write", {});
    expect(result).toEqual({ behavior: "deny", message: "User refused permission to run tool" });
  });
});
