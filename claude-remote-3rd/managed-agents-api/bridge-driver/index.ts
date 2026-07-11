// bridge-driver/index.ts — execution backend B (ADR-004): instead of running claude
// in-process (cloud-driver), it enqueues work on the rc-bridge engine; the rc-bridge
// broker spawns a real worker that connects into ccr-ingress.
//
// Two sides, mirroring cloud-driver's lifecycle so routes treat both uniformly:
//   - start():            enqueue the work item + emit session.status_running.
//   - handleWorkerEvent(): the "receive" side — the composition feeds it the worker's
//     outbound batch (as parsed by ccr-ingress). Each payload is a claude stream-json line,
//     mapped to MA events via the shared cloud-driver oracle (assistant/tool/thinking/tool_result/
//     result/error), so bridge surfaces the same events cloud does; a terminal status (idle/
//     terminated) fires at most once per batch.
import type { MaEvent, PartialMaEvent, ClaudeLine, InboundEvent } from "../core/types";
import { claudeToMa } from "../cloud-driver/translate";

// The canonical ma-peers identity payload a CALLBACK-CAPABLE bridge peer rides on its work item (spec §4.3).
// Field names MUST match rc-bridge's IDENTITY_FIELDS (engine/work.mjs) EXACTLY — they travel opaquely through
// the work queue and are lifted whole at /work/poll → orchestrator (gap 4: no truncation). `mcpConfig` is the
// ma-peers config CONTENT (JSON with literal ${VAR} placeholders — the orchestrator writes+unlinks a scratch
// file; §4.7). Transparent-id: `callbackCapable` is the EXPLICIT peer discriminator (rc-bridge keys `isPeer`
// off it); the callback credential is the base `sessionId` (this session's own ma id), NOT a secret token.
// Absent for a /v1 non-callback bridge create (→ a bare {id, sessionId} item, BP7).
export type BridgeWorkIdentity = {
  mcpUrl?: string;
  parent?: string;
  treeId?: string;
  depth?: number;
  cwd?: string;
  configDir?: string;
  permissionMode?: string;
  mcpConfig?: unknown;
  callbackCapable?: boolean;
};
export type BridgeWorkItem = { id: string; sessionId: string } & BridgeWorkIdentity;

// enqueueWork may be sync (memory backend) or async (redis backend); the return value (item id) is
// unused here. start() awaits it so a redis enqueue completes before status_running is emitted.
type Engine = { enqueueWork: (w: BridgeWorkItem) => unknown };
type WorkerBatch = { events?: Array<{ payload?: ClaudeLine }> };

export function createBridgeDriver(opts: {
  engine: Engine;
  onEvent?: (e: MaEvent) => void;
  idGen?: (p: "sevt") => string;
  now?: () => string | null;
  // The composition (which owns the ccr-ingress connection) injects this to push an inbound
  // user turn down to the worker's data plane. Omitted in pure unit tests → send() is a no-op.
  sendToWorker?: (sessionId: string, event: InboundEvent) => void | Promise<void>;
}) {
  const emit = (partial: PartialMaEvent): void => {
    if (!opts.onEvent) return;
    opts.onEvent({ id: opts.idGen ? opts.idGen("sevt") : "sevt_0", processed_at: opts.now ? opts.now() : null, ...partial });
  };
  return {
    async start({ sessionId, identity }: { sessionId: string; identity?: BridgeWorkIdentity }): Promise<void> {
      // A callback-capable bridge peer rides the full ma-peers identity payload on its work item (§4.3); a
      // /v1 non-callback create passes no identity → a bare {id, sessionId} item (BP7). Spread only DEFINED
      // fields so a bare item stays byte-identical (undefined keys are dropped by the spread of a filtered obj).
      const extra: BridgeWorkIdentity = {};
      if (identity) for (const [k, v] of Object.entries(identity)) if (v !== undefined) (extra as Record<string, unknown>)[k] = v;
      await opts.engine.enqueueWork({ id: `work_${sessionId}`, sessionId, ...extra });
      emit({ type: "session.status_running" });
    },
    // The "send" side, symmetric to handleWorkerEvent's receive: forward an inbound MA event to the
    // worker via the injected data-plane sink. MA stays decoupled from the ccr-ingress wire — the
    // composition's sink does the turn framing.
    async send(sessionId: string, event: InboundEvent): Promise<void> {
      await opts.sendToWorker?.(sessionId, event);
    },
    handleWorkerEvent(parsed: WorkerBatch): void {
      let terminated = false;
      for (const ev of parsed?.events ?? []) {
        if (!ev?.payload) continue;
        for (const mapped of claudeToMa(ev.payload)) {
          // A worker batch can carry a duplicate result; emit at most one terminal event.
          const terminal = mapped.type === "session.status_idle" || mapped.type === "session.status_terminated";
          if (terminal && terminated) continue;
          if (terminal) terminated = true;
          emit(mapped);
        }
      }
    },
  };
}
