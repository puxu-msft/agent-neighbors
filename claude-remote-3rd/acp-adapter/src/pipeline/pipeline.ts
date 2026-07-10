import type {
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionUpdate,
} from "@agentclientprotocol/sdk";
import type {
  Capability,
  MiddlewareStage,
  PermissionDecision,
  Pipeline,
  TurnContext,
  TurnOutcome,
} from "./types.ts";

/** Default per-stage hook timeout (ms). A hook that hangs is bounded by this so it can
 *  never wedge a turn; on timeout the capability's fail-policy applies (§3). */
export const DEFAULT_STAGE_TIMEOUT_MS = 5_000;

interface PipelineOpts {
  stageTimeoutMs?: number;
}

/** Tier ordering for the persist/egress hooks: `transform` runs before `observe` (a
 *  persist-redaction / egress rewrite precedes any observer). `decide` is only used on the
 *  control seam. Within a tier, registration order is preserved (stable sort by index). */
const FRAME_TIER_RANK: Record<Capability, number> = { transform: 0, decide: 1, observe: 2 };

/** Run a hook with a per-stage timeout. Resolves with the hook's value, or rejects with a
 *  timeout error the caller maps to the capability's fail-policy. Never leaves a dangling
 *  timer (cleared on settle). */
function withTimeout<T>(hook: () => Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      reject(new Error(`pipeline stage hook timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    hook().then(
      (v) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

/** Log a swallowed observe-stage failure to stderr (never the ACP wire). */
function logStageError(stage: string, hook: string, err: unknown): void {
  console.error(`[claude-acp] pipeline stage "${stage}" ${hook} failed (fail-open):`, err);
}

/** The zero-cost sentinel: no stages, every hook a no-op, `onFrame` returns the SAME
 *  frame reference (no copy). Injected as `undefined` at the seam OR used explicitly for
 *  the "configured but off" path. */
export const emptyPipeline: Pipeline = {
  hasStages: false,
  makeContext: (input) => makeContext(input),
  onTurnStart: async () => {},
  onTurnSettle: async () => {},
  onFrame: async (_ctx, frame) => frame,
  onPermissionRequest: async () => undefined,
};

function makeContext(input: {
  sessionId: string;
  transport: TurnContext["transport"];
}): TurnContext {
  return {
    sessionId: input.sessionId,
    transport: input.transport,
    startedAt: Date.now(),
    toolCalls: new Map(),
    scratch: new Map(),
  };
}

/**
 * Build a {@link Pipeline} from an ordered list of stages (§3). Empty → `emptyPipeline`
 * (zero cost). Stages are pre-partitioned by hook so each call touches only the relevant
 * tier-ordered subset. Fail-policy: `observe` fails OPEN (throw/timeout swallowed to
 * stderr); `transform`/`decide` fail CLOSED (frame dropped / permission denied).
 */
export function createPipeline(stages: MiddlewareStage[], opts: PipelineOpts = {}): Pipeline {
  if (stages.length === 0) {
    return emptyPipeline;
  }
  const timeoutMs = opts.stageTimeoutMs ?? DEFAULT_STAGE_TIMEOUT_MS;

  // Stable tier sort (transform < decide < observe), preserving registration order within
  // a tier. Frame + lifecycle hooks use this; control uses the decide subset.
  const byTier = stages
    .map((s, i) => ({ s, i }))
    .sort((a, b) => FRAME_TIER_RANK[a.s.capability] - FRAME_TIER_RANK[b.s.capability] || a.i - b.i)
    .map((x) => x.s);

  const frameTransformers = byTier.filter((s) => s.capability === "transform" && s.onFrame);
  const frameObservers = byTier.filter((s) => s.capability === "observe" && s.onFrame);
  const deciders = byTier.filter((s) => s.capability === "decide" && s.onPermissionRequest);
  const startStages = byTier.filter((s) => s.onTurnStart);
  const settleStages = byTier.filter((s) => s.onTurnSettle);

  async function onTurnStart(ctx: TurnContext): Promise<void> {
    for (const s of startStages) {
      try {
        await withTimeout(() => s.onTurnStart!(ctx), timeoutMs);
      } catch (err) {
        // Lifecycle hooks are observe-semantics (telemetry): fail-open.
        logStageError(s.name, "onTurnStart", err);
      }
    }
  }

  async function onTurnSettle(ctx: TurnContext, outcome: TurnOutcome): Promise<void> {
    for (const s of settleStages) {
      try {
        await withTimeout(() => s.onTurnSettle!(ctx, outcome), timeoutMs);
      } catch (err) {
        logStageError(s.name, "onTurnSettle", err);
      }
    }
  }

  async function onFrame(ctx: TurnContext, frame: SessionUpdate): Promise<SessionUpdate | null> {
    let current: SessionUpdate = frame;
    // transform tier first: may rewrite or DROP (null); a throw/timeout fails CLOSED (drop).
    for (const s of frameTransformers) {
      try {
        const out = await withTimeout(
          () => s.onFrame!(ctx, current) as Promise<void | SessionUpdate | null>,
          timeoutMs,
        );
        if (out === null) {
          return null; // explicit drop
        }
        if (out !== undefined) {
          current = out; // rewrite
        }
      } catch (err) {
        // transform fail-closed: a redaction failure must never leak → drop the frame.
        logStageError(s.name, "onFrame(transform)", err);
        return null;
      }
    }
    // observe tier: read-only; a return value is ignored; a throw fails OPEN (pass through).
    for (const s of frameObservers) {
      try {
        await withTimeout(() => s.onFrame!(ctx, current) as Promise<void>, timeoutMs);
      } catch (err) {
        logStageError(s.name, "onFrame(observe)", err);
      }
    }
    return current;
  }

  async function onPermissionRequest(
    ctx: TurnContext,
    req: RequestPermissionRequest,
  ): Promise<PermissionDecision | undefined> {
    let rewrite: PermissionDecision | undefined;
    for (const s of deciders) {
      let out: void | PermissionDecision;
      try {
        out = await withTimeout(() => s.onPermissionRequest!(ctx, req), timeoutMs);
      } catch (err) {
        // decide fail-closed: a thrown decide DENIES rather than deferring to the client.
        logStageError(s.name, "onPermissionRequest", err);
        return { shortCircuit: denyResponse() };
      }
      if (out && "shortCircuit" in out) {
        return out; // first short-circuit wins
      }
      if (out && "rewrite" in out && rewrite === undefined) {
        rewrite = out; // remember the first rewrite; keep scanning for a short-circuit
      }
    }
    return rewrite;
  }

  return {
    hasStages: true,
    makeContext,
    onTurnStart,
    onTurnSettle,
    onFrame,
    onPermissionRequest,
  };
}

/** A fail-closed permission denial (used when a `decide` stage throws): the ACP
 *  `cancelled` outcome, so a redaction/policy failure denies rather than leaks. */
function denyResponse(): RequestPermissionResponse {
  return { outcome: { outcome: "cancelled" } } as unknown as RequestPermissionResponse;
}
