import type {
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionNotification,
  SessionUpdate,
} from "@agentclientprotocol/sdk";
import type { TurnConnection } from "../turn.ts";
import type { Pipeline, TurnContext } from "./types.ts";

/** The scratch key under which the decorator tracks already-tallied tool_call ids (so a
 *  later `tool_call_update` for the same id does not re-count). Per-turn (lives on ctx). */
const SEEN_TOOL_IDS = "__pipeline.seenToolCallIds";

/**
 * Seam A (§2): decorate a {@link TurnConnection} so egress frames + control round-trips
 * pass through the pipeline, WITHOUT the reducer/consumer being aware (they send through a
 * connection that happens to be wrapped). One wrapped connection serves MANY sessions in a
 * manager, so the active {@link TurnContext} is looked up per-frame by `sessionId` via
 * `ctxFor` (§HIGH-1) — a frame whose session has no active turn (out-of-turn egress, e.g.
 * `replaySessionHistory`) is forwarded RAW (no tally, no transform), never dropped.
 *
 * `sessionUpdate`: tallies `ctx.toolCalls` (from `_meta.claudeCode.toolName`, §MEDIUM-2)
 * and `ctx.firstChunkAt` (first real assistant TEXT chunk, §LOW-2), then runs the pipeline's
 * `onFrame` transform; a `null` result drops the frame (not sent). `requestPermission`: runs
 * `onPermissionRequest`; a short-circuit answers without the client; a rewrite forwards the
 * rewritten request. `notify` passes through untouched.
 */
export function wrapConnection(
  conn: TurnConnection,
  pipeline: Pipeline,
  ctxFor: (sessionId: string) => TurnContext | undefined,
): TurnConnection {
  return {
    async sessionUpdate(params: SessionNotification): Promise<void> {
      const sessionId = (params as { sessionId: string }).sessionId;
      const ctx = ctxFor(sessionId);
      if (!ctx) {
        // Out-of-turn egress (no active turn for this session): forward raw. A turn-scoped
        // pipeline must not tally or transform a frame it has no context for.
        await conn.sessionUpdate(params);
        return;
      }
      const frame = (params as unknown as { update: SessionUpdate }).update;
      tally(ctx, frame);
      const out = await pipeline.onFrame(ctx, frame);
      if (out === null) {
        return; // a transform dropped the frame — do not send
      }
      await conn.sessionUpdate({ ...(params as object), update: out } as SessionNotification);
    },

    async requestPermission(params: RequestPermissionRequest): Promise<RequestPermissionResponse> {
      const sessionId = (params as { sessionId?: string }).sessionId ?? "";
      const ctx = ctxFor(sessionId);
      if (!ctx) {
        return conn.requestPermission(params);
      }
      const decision = await pipeline.onPermissionRequest(ctx, params);
      if (decision && "shortCircuit" in decision) {
        return decision.shortCircuit; // auto-allow/deny without the client
      }
      const req = decision && "rewrite" in decision ? decision.rewrite : params;
      return conn.requestPermission(req);
    },

    async notify(method: string, params: Record<string, unknown>): Promise<void> {
      await conn.notify(method, params);
    },
  };
}

/** Tally tool-call counts + first-token time into the turn context from an egress frame. */
function tally(ctx: TurnContext, frame: SessionUpdate): void {
  const f = frame as unknown as {
    sessionUpdate?: string;
    toolCallId?: string;
    content?: { type?: string };
    _meta?: { claudeCode?: { toolName?: string; event?: unknown } };
  };
  // ttft: the first REAL assistant TEXT chunk (§4 LOW-2) — NOT a thought chunk (different
  // sessionUpdate), NOT a Tier-4 event chunk (agent_message_chunk carrying _meta.claudeCode.event).
  if (
    ctx.firstChunkAt === undefined &&
    f.sessionUpdate === "agent_message_chunk" &&
    f.content?.type === "text" &&
    f._meta?.claudeCode?.event === undefined
  ) {
    ctx.firstChunkAt = Date.now();
  }
  // tool tally: a first-encounter `tool_call` frame, keyed by unique toolCallId; the name
  // rides under _meta.claudeCode.toolName (§MEDIUM-2), NOT a top-level field.
  if (f.sessionUpdate === "tool_call") {
    const id = f.toolCallId;
    const name = f._meta?.claudeCode?.toolName;
    if (id !== undefined && name !== undefined) {
      const seen = getSeen(ctx);
      if (!seen.has(id)) {
        seen.add(id);
        ctx.toolCalls.set(name, (ctx.toolCalls.get(name) ?? 0) + 1);
      }
    }
  }
}

function getSeen(ctx: TurnContext): Set<string> {
  let seen = ctx.scratch.get(SEEN_TOOL_IDS) as Set<string> | undefined;
  if (!seen) {
    seen = new Set<string>();
    ctx.scratch.set(SEEN_TOOL_IDS, seen);
  }
  return seen;
}
