import type {
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionUpdate,
} from "@agentclientprotocol/sdk";
import type { TurnOutcome } from "../reducer/types.ts";

export type { TurnOutcome };

/** A stage's capability tier. Governs ordering + fail-policy (§3):
 *  - `observe`  — read-only; a throw fails OPEN (telemetry loss never blocks a turn).
 *  - `transform`— may rewrite the egress frame; a throw fails CLOSED (frame dropped).
 *  - `decide`   — may short-circuit a control round-trip; a throw fails CLOSED (denied). */
export type Capability = "observe" | "transform" | "decide";

/** Per-turn mutable context threaded through a turn's pipeline hooks. Owned by the
 *  session-manager (keyed by sessionId, §HIGH-1); the Seam-A decorator tallies into it. */
export interface TurnContext {
  readonly sessionId: string;
  readonly transport: "stdio" | "ws" | "http";
  /** ms epoch at onTurnStart. */
  readonly startedAt: number;
  /** ms epoch of the first real assistant TEXT chunk (ttft source, §4 LOW-2); set once. */
  firstChunkAt?: number;
  /** tool NAME → count, tallied from `tool_call` egress frames (names are not content). */
  toolCalls: Map<string, number>;
  /** Per-turn scratch for stage bookkeeping (e.g. seen toolCallIds); no cross-stage contract. */
  readonly scratch: Map<string, unknown>;
}

/** The result of a `decide` stage's `onPermissionRequest` (or void = defer to the client). */
export type PermissionDecision =
  | { shortCircuit: RequestPermissionResponse }
  | { rewrite: RequestPermissionRequest };

/** A single ordered middleware stage. All hooks are ASYNC (§3): the future stages this
 *  seam hosts (DLP, policy-server, budget) are inherently async, so the model is frozen
 *  async now. Every hook is optional — a stage implements only the seams it needs. */
export interface MiddlewareStage {
  readonly name: string;
  readonly capability: Capability;
  /** Seam B — turn lifecycle. Telemetry uses these for timings + the terminal record.
   *  `outcome` is the manager-level TurnOutcome (§4), carrying cost/model/numTurns; on a
   *  thrown turn it is a synthesized error outcome. */
  onTurnStart?(ctx: TurnContext): Promise<void>;
  onTurnSettle?(ctx: TurnContext, outcome: TurnOutcome): Promise<void>;
  /** Seam A — egress frame to the client. `observe` → void (read-only); `transform` MAY
   *  return a rewritten frame (mutates the CLIENT stream) or `null` (drop the frame). */
  onFrame?(ctx: TurnContext, frame: SessionUpdate): Promise<void | SessionUpdate | null>;
  /** Seam A — control round-trip. `decide` MAY short-circuit (auto-allow/deny) without the
   *  client, or rewrite the request; `observe`/`transform` only see it (return void). */
  onPermissionRequest?(
    ctx: TurnContext,
    req: RequestPermissionRequest,
  ): Promise<void | PermissionDecision>;
}

/** The assembled pipeline the session-manager + connection decorator call. A
 *  default-absent pipeline is `undefined` at the injection point (the manager makes NO
 *  calls → zero cost); an explicitly-empty pipeline (no stages) is `hasStages:false` and
 *  every hook is a no-op, for the "configured but off" path. */
export interface Pipeline {
  readonly hasStages: boolean;
  makeContext(input: { sessionId: string; transport: TurnContext["transport"] }): TurnContext;
  onTurnStart(ctx: TurnContext): Promise<void>;
  onTurnSettle(ctx: TurnContext, outcome: TurnOutcome): Promise<void>;
  /** Fold the egress frame through the `transform` stages then the `observe` stages;
   *  returns the (possibly rewritten) frame, or `null` if a transform dropped it. */
  onFrame(ctx: TurnContext, frame: SessionUpdate): Promise<SessionUpdate | null>;
  /** Run the `decide` stages; the first `shortCircuit` wins, else the first `rewrite`,
   *  else `undefined` (defer to the client). */
  onPermissionRequest(
    ctx: TurnContext,
    req: RequestPermissionRequest,
  ): Promise<PermissionDecision | undefined>;
}
