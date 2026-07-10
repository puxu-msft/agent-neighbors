import { RequestError } from "@agentclientprotocol/sdk";
import type { SdkMessage } from "../reducer/types.ts";
import type { BackendConfig } from "./config.ts";
import type { Driver, RunTurnParams } from "./types.ts";
import { createClientToolRegistry, type ClientToolRegistry } from "./client-tools.ts";
import {
  maEventToSdk,
  synthCancelledResult,
  synthErrorResult,
  synthResult,
} from "./ma-translate.ts";

const DEFAULT_BETA = "managed-agents-2026-04-01";

/**
 * The Managed-Agents execution backend (Form C): drives a `/v1/sessions` session over HTTP+SSE
 * instead of a local Agent SDK. ACP `session/prompt` → `user.message`; MA SSE → SdkMessage (via
 * {@link maEventToSdk}, synthesizing system/init + the turn-final result); `requires_action` →
 * `session/request_permission` (reusing `resolvePermission`) → `user.tool_confirmation`; and
 * client-implemented `agent.custom_tool_use` → `clientTools.execute()` → `user.custom_tool_result`.
 * HTTP is inlined so the adapter stays self-contained (no cross-package import).
 */
export function createManagedAgentsDriver(
  cfg: BackendConfig,
  opts: { clientTools?: ClientToolRegistry } = {},
): Driver {
  const base = requireBaseUrl(cfg);
  const beta = cfg.beta ?? DEFAULT_BETA;
  const clientTools = opts.clientTools ?? createClientToolRegistry();
  const headers = () => ({
    "content-type": "application/json",
    "x-api-key": cfg.apiKey ?? "sk-acp",
    "anthropic-beta": beta,
  });

  let agentId: string | undefined;
  let envId: string | undefined;

  async function post(path: string, body: unknown): Promise<any> {
    const r = await fetch(`${base}${path}`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify(body),
    });
    if (!r.ok) throw new Error(`MA POST ${path} ${r.status}: ${await r.text()}`);
    return r.json();
  }

  /** Create (or reuse) the MA session for this turn. Agent + environment are created once per driver;
   *  the client custom tools are declared at session create so the agent can call them. */
  async function ensureSession(params: RunTurnParams): Promise<string> {
    if (!params.firstPrompt && params.sdkSessionId) return params.sdkSessionId;
    agentId ??= (await post("/v1/agents", { name: "acp", model: "claude-opus-4-8" })).id;
    envId ??= (await post("/v1/environments", { config: { type: "cloud" } })).id;
    const customTools = clientTools.list();
    const session = await post("/v1/sessions", {
      agent: agentId,
      environment_id: envId,
      ...(customTools.length ? { custom_tools: customTools } : {}),
    });
    return session.id;
  }

  /** Fulfill an agent.custom_tool_use by running the client tool and posting user.custom_tool_result. */
  async function fulfillCustomTool(
    sid: string,
    acpSessionId: string,
    id: string,
    tool: { name: string; input: Record<string, unknown> },
  ): Promise<void> {
    const result = await clientTools.execute(tool.name, tool.input, { sessionId: acpSessionId });
    await post(`/v1/sessions/${sid}/events`, {
      events: [
        {
          type: "user.custom_tool_result",
          custom_tool_use_id: id,
          content: result.content,
          is_error: !!result.isError,
        },
      ],
    });
  }

  /** Resolve each pending permission gate via `resolvePermission` (which runs the ACP
   *  session/request_permission round-trip) and reply with user.tool_confirmation. Returns "cancelled"
   *  if the resolver throws (cancel) — the turn ends as cancelled after unblocking the child. */
  async function resolveGates(
    sid: string,
    eventIds: string[],
    toolUses: Map<string, { name: string; input: Record<string, unknown> }>,
    params: RunTurnParams,
  ): Promise<"continue" | "cancelled"> {
    for (const id of eventIds) {
      const tool = toolUses.get(id);
      if (!tool) continue; // no tool info for this id — can't resolve; skip defensively
      let result: "allow" | "deny";
      let denyMessage: string | undefined;
      try {
        const decision = (await params.resolvePermission(tool.name, tool.input, {
          toolUseID: id,
        } as never)) as
          | { behavior: "allow"; updatedInput?: Record<string, unknown> }
          | { behavior: "deny"; message: string };
        if (decision.behavior === "allow") {
          if (
            decision.updatedInput !== undefined &&
            !deepEqual(decision.updatedInput, tool.input)
          ) {
            // #7 fail-closed: MA user.tool_confirmation has no `updatedInput`, so allowing as-is would
            // silently defeat an input-rewrite policy (path sandbox / command scrub). Deny instead.
            console.error(
              "[managed-agents] permission rewrote tool input, which Managed Agents cannot carry — denying (fail-closed)",
            );
            result = "deny";
            denyMessage = "input rewrite not supported over Managed Agents";
          } else {
            result = "allow";
          }
        } else {
          result = "deny";
          denyMessage = decision.message;
        }
      } catch {
        // resolvePermission throws on cancel — deny to unblock the child, then end the turn as cancelled.
        await post(`/v1/sessions/${sid}/events`, {
          events: [
            {
              type: "user.tool_confirmation",
              result: "deny",
              tool_use_id: id,
              deny_message: "cancelled",
            },
          ],
        });
        return "cancelled";
      }
      await post(`/v1/sessions/${sid}/events`, {
        events: [
          {
            type: "user.tool_confirmation",
            result,
            tool_use_id: id,
            ...(denyMessage ? { deny_message: denyMessage } : {}),
          },
        ],
      });
    }
    return "continue";
  }

  return {
    async *runTurn(params: RunTurnParams): AsyncIterable<SdkMessage> {
      if (params.resumeSessionAt !== undefined) {
        console.error(
          "[managed-agents] resumeSessionAt (in-place rewind) is not supported on the managed-agents backend; ignoring",
        );
      }
      const sid = await ensureSession(params);
      params.onSessionId(sid);
      // The reducer initializes from system/init; MA has no init event, so synth one.
      yield { type: "system", subtype: "init", session_id: sid } as SdkMessage;

      const res = await fetch(`${base}/v1/sessions/${sid}/events/stream`, { headers: headers() });
      if (!res.ok || !res.body) throw new Error(`MA stream ${res.status}`);
      // The stream GET resolves after the server registers the subscriber + primes a heartbeat, so it
      // is safe to send the turn now without dropping early events.
      await post(`/v1/sessions/${sid}/events`, {
        events: [{ type: "user.message", content: [{ type: "text", text: params.prompt }] }],
      });

      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      // ACP session/cancel: interrupt the backend turn and end as cancelled. (A cancel that lands
      // while a permission gate is mid-flight is handled by resolveGates' throw path instead.)
      let aborted = false;
      let abortPost: Promise<unknown> | undefined;
      const onAbort = () => {
        aborted = true;
        abortPost = post(`/v1/sessions/${sid}/events`, {
          events: [{ type: "user.interrupt" }],
        }).catch(() => {});
        void reader.cancel().catch(() => {});
      };
      if (params.abort.signal.aborted) onAbort();
      else params.abort.signal.addEventListener("abort", onAbort);
      const toolUses = new Map<string, { name: string; input: Record<string, unknown> }>();
      const customToolUses = new Map<string, { name: string; input: Record<string, unknown> }>();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (aborted) break; // cancel wins over any late frame (e.g. the backend's interrupt-idle)
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let sep: number;
          while ((sep = buf.indexOf("\n\n")) >= 0) {
            const frame = buf.slice(0, sep);
            buf = buf.slice(sep + 2);
            const ev = parseFrame(frame);
            if (!ev) continue;

            if (ev.type === "agent.tool_use")
              toolUses.set(ev.data.id, { name: ev.data.name, input: ev.data.input ?? {} });
            if (ev.type === "agent.custom_tool_use")
              customToolUses.set(ev.data.id, { name: ev.data.name, input: ev.data.input ?? {} });

            if (
              ev.type === "session.status_idle" &&
              ev.data?.stop_reason?.type === "requires_action"
            ) {
              const ids: string[] = ev.data.stop_reason.event_ids ?? [];
              // Custom-tool gates: execute the client tool and return its result.
              for (const id of ids) {
                const ct = customToolUses.get(id);
                if (ct) await fulfillCustomTool(sid, params.sessionId, id, ct);
              }
              // Permission gates: run the ACP request_permission round-trip.
              const permIds = ids.filter((id) => toolUses.has(id));
              if (permIds.length) {
                const outcome = await resolveGates(sid, permIds, toolUses, params);
                if (outcome === "cancelled") {
                  yield synthCancelledResult();
                  return;
                }
              }
              continue; // a requires_action idle is NOT a turn-end (R4)
            }
            if (ev.type === "session.status_idle") {
              yield synthResult(ev.data?.stop_reason);
              return;
            }
            if (ev.type === "session.error") {
              yield synthErrorResult(ev.data?.message ?? "error");
              return;
            }
            if (ev.type === "session.status_terminated") return;

            const m = maEventToSdk(ev);
            if (m) yield m;
          }
        }
      } finally {
        params.abort.signal.removeEventListener("abort", onAbort);
        try {
          reader.releaseLock();
        } catch {
          /* cancel() already released it */
        }
      }
      if (aborted) {
        await abortPost;
        yield synthCancelledResult();
      }
    },

    forkSession(): Promise<{ sessionId: string }> {
      // Managed Agents has no fork primitive.
      throw RequestError.invalidParams(
        undefined,
        "fork is not supported on the managed-agents backend",
      );
    },

    async getSessionMessages(sdkSessionId: string): Promise<unknown[]> {
      const r = await fetch(`${base}/v1/sessions/${sdkSessionId}/events`, { headers: headers() });
      if (!r.ok) throw new Error(`MA events ${r.status}`);
      const body = (await r.json()) as { data?: unknown[] };
      return body.data ?? [];
    },
  };
}

function parseFrame(frame: string): { type: string; data: any } | null {
  if (frame.startsWith(":")) return null; // heartbeat
  let type: string | undefined;
  let data: any;
  for (const line of frame.split("\n")) {
    if (line.startsWith("event: ")) type = line.slice(7);
    else if (line.startsWith("data: ")) {
      try {
        data = JSON.parse(line.slice(6));
      } catch {
        /* ignore */
      }
    }
  }
  return type ? { type, data } : null;
}

function deepEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function requireBaseUrl(cfg: BackendConfig): string {
  if (!cfg.maBaseUrl)
    throw new Error("managed-agents backend requires a base URL (CLAUDE_ACP_MA_BASE_URL)");
  return cfg.maBaseUrl.replace(/\/+$/, "");
}
