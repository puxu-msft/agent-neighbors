import type { SdkMessage } from "../reducer/types.ts";

/**
 * Map one Managed-Agents SSE event to the internal `SdkMessage` the reducer consumes — the inverse of
 * the cloud-driver's `claudeToMa`. Returns null for events with no SdkMessage projection (lifecycle
 * status_*, session.error, and `requires_action`, which the driver loop handles out-of-band). Pure.
 */
export function maEventToSdk(ev: { type: string; data: any }): SdkMessage | null {
  const d = ev.data ?? {};
  switch (ev.type) {
    case "agent.message":
      return {
        type: "assistant",
        message: { role: "assistant", content: [{ type: "text", text: textOf(d.content) }] },
      };
    case "agent.thinking":
      return {
        type: "assistant",
        message: { role: "assistant", content: [{ type: "thinking", thinking: d.thinking ?? "" }] },
      };
    case "agent.tool_use":
      return {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: d.id, name: d.name, input: d.input ?? {} }],
        },
      };
    case "agent.tool_result":
      return {
        type: "user",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: d.tool_use_id,
              content: d.content,
              is_error: !!d.is_error,
            },
          ],
        },
      };
    default:
      return null;
  }
}

/** Synthesize the turn-final `result` from a Managed-Agents `session.status_idle.stop_reason`. The
 *  reducer passes `result.stop_reason` straight through to the ACP PromptResponse.stopReason, so we
 *  emit ACP-valid values. The local MA backend carries no span usage (R9) → zero usage by design. */
export function synthResult(stopReason: { type?: string } | undefined): SdkMessage {
  if (stopReason?.type === "retries_exhausted") {
    return {
      type: "result",
      subtype: "error_max_turns",
      stop_reason: "max_turn_requests",
      usage: {},
    };
  }
  return { type: "result", subtype: "success", stop_reason: "end_turn", usage: {} };
}

/** Synthesize an error result (session.error) — a turn-ending failure surfaced as an ACP error stop. */
export function synthErrorResult(message: string): SdkMessage {
  // Preserve the backend's error cause on the result (the reducer keys off stop_reason, but the
  // message is no longer silently dropped and a _meta consumer can surface it).
  return {
    type: "result",
    subtype: "error_during_execution",
    is_error: true,
    stop_reason: "refusal",
    usage: {},
    result: message,
  } as SdkMessage;
}

/** Synthesize a cancelled result (B2 permission-cancel) — ACP `cancelled` stop. */
export function synthCancelledResult(): SdkMessage {
  return { type: "result", subtype: "success", stop_reason: "cancelled", usage: {} };
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content))
    return content
      .filter((b: any) => b?.type === "text")
      .map((b: any) => b.text ?? "")
      .join("");
  return "";
}
