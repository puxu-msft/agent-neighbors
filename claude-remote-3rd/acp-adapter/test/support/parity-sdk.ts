import { Pushable } from "../../src/pushable.ts";
import type { AgentSdk } from "../../src/session.ts";
import type { SdkMessage } from "../../src/reducer/types.ts";

// A rich, DETERMINISTIC fake `AgentSdk` for the 3-transport parity suite. Unlike the
// happy-path fakes elsewhere, this one drives the FULL behaviour matrix a single
// session exercises (design §12): a fixed multi-chunk assistant turn, a real
// `canUseTool` → `session/request_permission` round-trip whose decision it HONOURS,
// and a cancellable turn that only settles once `interrupt()` yields a trailing idle.
// It branches per turn on the prompt text so one injected fake serves every scenario
// step over one connection — identical engine output across stdio/ws/http.

/** The `options.canUseTool` the local query factory forwards from `sdk.query`. */
type CanUseTool = (
  toolName: string,
  input: Record<string, unknown>,
  options: { toolUseID: string; suggestions?: unknown[] },
) => Promise<{ behavior: "allow" | "deny"; message?: string; updatedInput?: unknown }>;

/** The prompt text the scenario submits to select each branch. Kept as constants so
 *  the test and the fake agree without a brittle substring contract. */
export const PARITY_PROMPTS = {
  normal: "normal turn",
  toolAllow: "tool turn allow",
  toolReject: "tool turn reject",
  cancel: "cancel turn",
} as const;

function initMsg(sid: string): SdkMessage {
  return {
    type: "system",
    subtype: "init",
    session_id: sid,
    uuid: "u_init",
  } as unknown as SdkMessage;
}
function echoMsg(uuid: string, text: string): SdkMessage {
  return {
    type: "user",
    message: { role: "user", content: text },
    parent_tool_use_id: null,
    uuid,
    isReplay: true,
  } as unknown as SdkMessage;
}
function assistantMsg(id: string, uuid: string, text: string): SdkMessage {
  return {
    type: "assistant",
    parent_tool_use_id: null,
    uuid,
    message: {
      id,
      role: "assistant",
      model: "claude-opus-4-8[1m]",
      content: [{ type: "text", text }],
    },
  } as unknown as SdkMessage;
}
function resultMsg(stop = "end_turn"): SdkMessage {
  return {
    type: "result",
    subtype: "success",
    uuid: "u_res_" + Math.random().toString(36).slice(2),
    usage: { input_tokens: 3, output_tokens: 2 },
    total_cost_usd: 0,
    stop_reason: stop,
  } as unknown as SdkMessage;
}
function idleMsg(): SdkMessage {
  return {
    type: "system",
    subtype: "status",
    state: "idle",
    uuid: "u_idle",
  } as unknown as SdkMessage;
}

export interface ParityFake {
  sdk: AgentSdk;
  /** Number of times `interrupt()` was invoked on the live query (cancel proof). */
  interruptCalls: () => number;
  /** The behaviour the fake's `canUseTool` resolved to per tool turn (decision
   *  honoured proof) — e.g. `["allow", "deny"]`. */
  permissionOutcomes: () => string[];
}

/** Build the parity fake. Each pushed prompt is dispatched by its text to a scripted
 *  branch; the assistant frames a branch emits are the DETERMINISTIC output the parity
 *  matrix compares across transports. */
export function makeParityFake(): ParityFake {
  let interrupts = 0;
  const outcomes: string[] = [];

  const sdk: AgentSdk = {
    query: ((args: {
      prompt: AsyncIterable<{ uuid?: string; message?: { content?: unknown } }>;
      options?: Record<string, unknown>;
    }) => {
      const options = args.options ?? {};
      const sid = (options.sessionId as string) ?? (options.resume as string) ?? "sess";
      const canUseTool = options.canUseTool as CanUseTool | undefined;
      const out = new Pushable<SdkMessage>();
      out.push(initMsg(sid));
      const iter = out[Symbol.asyncIterator]();

      let n = 0;
      void (async () => {
        try {
          for await (const um of args.prompt) {
            const uuid = um.uuid ?? "u?";
            const text = typeof um.message?.content === "string" ? um.message.content : "";
            out.push(echoMsg(uuid, text));
            n += 1;

            if (text === PARITY_PROMPTS.toolAllow || text === PARITY_PROMPTS.toolReject) {
              if (!canUseTool) {
                throw new Error("parity fake: options.canUseTool missing on a tool turn");
              }
              out.push(assistantMsg(`msg_${n}a`, `uuid_${n}a`, "invoking a tool"));
              // The real permission round-trip: this reaches the client's
              // requestPermission handler over the wire and blocks on its decision.
              const decision = await canUseTool(
                "Bash",
                { command: "echo hi" },
                { toolUseID: `tool_${n}`, suggestions: [] },
              );
              outcomes.push(decision.behavior);
              out.push(
                assistantMsg(
                  `msg_${n}b`,
                  `uuid_${n}b`,
                  decision.behavior === "allow" ? "tool ran" : "tool refused",
                ),
              );
              out.push(resultMsg());
            } else if (text === PARITY_PROMPTS.cancel) {
              // Stream an assistant chunk then WAIT — no result. Only interrupt() (below)
              // yields a trailing idle so the turn settles cancelled.
              out.push(assistantMsg(`msg_${n}`, `uuid_${n}`, "working"));
            } else {
              out.push(assistantMsg(`msg_${n}x`, `uuid_${n}x`, "hello"));
              out.push(assistantMsg(`msg_${n}y`, `uuid_${n}y`, "world"));
              out.push(resultMsg());
            }
          }
        } catch (err) {
          // Fail LOUD: surface the scripted-branch failure and end the stream so the
          // in-flight turn settles (husk) with a clear signal, rather than the detached
          // promise rejecting unhandled and the test hanging to its timeout.
          console.error("[parity-fake] scripted branch failed:", err);
          out.end();
        }
      })();

      return {
        next: () => iter.next(),
        async interrupt() {
          interrupts += 1;
          out.push(idleMsg()); // the SDK yields a trailing idle → the turn settles cancelled
        },
        close() {
          out.end();
        },
        async initializationResult() {
          return {};
        },
      };
    }) as unknown as AgentSdk["query"],
    forkSession: (async () => ({ sessionId: "f" })) as unknown as AgentSdk["forkSession"],
    getSessionMessages: (async () => []) as unknown as AgentSdk["getSessionMessages"],
  };

  return { sdk, interruptCalls: () => interrupts, permissionOutcomes: () => outcomes };
}
