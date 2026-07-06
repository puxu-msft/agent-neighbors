import type {
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionNotification,
} from "@agentclientprotocol/sdk";
import type { SessionState } from "./reducer/state.ts";
import { reduce } from "./reducer/reduce.ts";
import { toResponseUsage } from "./reducer/usage.ts";
import type { ReduceResult, SdkMessage, TurnSettle } from "./reducer/types.ts";
import {
  buildPermissionRequest,
  mapPermissionOutcome,
  type CanUseToolResult,
  type PermissionOutcome,
  type PermissionSuggestion,
} from "./reducer/permission.ts";

/** The subset of the ACP client connection the turn driver needs. */
export interface TurnConnection {
  sessionUpdate(params: SessionNotification): Promise<void>;
  requestPermission(params: RequestPermissionRequest): Promise<RequestPermissionResponse>;
  /** Send a custom (extension) notification, e.g. `_claude/event` for Tier-3 events. */
  notify(method: string, params: Record<string, unknown>): Promise<void>;
}

/**
 * Send one reduced message's ACP output over the connection: the `session/update`
 * frames plus any Tier-3 `_claude/event` notifications. Shared by the per-prompt
 * `driveTurn` (below) and the long-lived consumer (src/consumer.ts) so both use one
 * I/O mapping. The reducer holds all mapping logic; this is just the I/O.
 */
export async function applyReduceResult(
  connection: TurnConnection,
  sessionId: string,
  result: ReduceResult,
): Promise<void> {
  for (const frame of result.frames) {
    await connection.sessionUpdate({ sessionId, update: frame });
  }
  for (const event of result.events ?? []) {
    await connection.notify("_claude/event", { sessionId, event });
  }
}

/**
 * Drive one prompt turn: fold each SDK message through the reducer and send the
 * resulting ACP frames over the connection (plus Tier-3 `_claude/event`
 * notifications), returning the settle (stopReason + neutral usage). The reducer
 * holds all mapping logic; this is just the I/O loop.
 */
export async function driveTurn(
  messages: AsyncIterable<SdkMessage>,
  state: SessionState,
  sessionId: string,
  connection: TurnConnection,
): Promise<TurnSettle> {
  let settle: TurnSettle | undefined;
  for await (const msg of messages) {
    const result = reduce(state, msg);
    await applyReduceResult(connection, sessionId, result);
    if (result.settle) {
      settle = result.settle;
    }
  }
  return settle ?? { stopReason: "end_turn", usage: toResponseUsage(state.accumulated) };
}

/** Flatten an ACP prompt (content blocks) to the plain text the SDK expects. */
export function extractPromptText(blocks: ReadonlyArray<{ type?: string; text?: string }>): string {
  return blocks
    .filter((b) => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("");
}

interface CanUseToolOptions {
  signal?: AbortSignal;
  suggestions?: PermissionSuggestion[];
  toolUseID: string;
}

/**
 * Build the SDK `canUseTool` callback: map can_use_tool → an ACP
 * session/request_permission, then map the client's outcome back to the SDK
 * permission result (allow / allow+rules / deny / throw-on-cancel).
 */
export function createCanUseTool(
  connection: TurnConnection,
  sessionId: string,
  cwd: string | undefined,
): (
  toolName: string,
  input: Record<string, unknown>,
  options: CanUseToolOptions,
) => Promise<CanUseToolResult> {
  return async (toolName, input, options) => {
    const request = buildPermissionRequest({
      toolName,
      toolInput: input,
      toolUseId: options.toolUseID,
      sessionId,
      suggestions: options.suggestions,
      cwd,
    });
    const response = await connection.requestPermission(
      request as unknown as RequestPermissionRequest,
    );
    const outcome = (response as { outcome?: PermissionOutcome }).outcome;
    return mapPermissionOutcome(outcome, toolName, input, options.suggestions);
  };
}
