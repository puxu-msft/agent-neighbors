// bridge-driver/index.ts — execution backend B (ADR-004): instead of running claude
// in-process (cloud-driver), it enqueues work on the rc-bridge engine; the rc-bridge
// broker spawns a real worker that connects into ccr-ingress.
//
// Two sides, mirroring cloud-driver's lifecycle so routes treat both uniformly:
//   - start():            enqueue the work item + emit session.status_running.
//   - handleWorkerEvent(): the "receive" side — the composition feeds it the worker's
//     outbound batch (as parsed by ccr-ingress); a worker `result` (turn complete)
//     surfaces as session.status_idle, the same terminal MA event cloud-driver emits.
import type { MaEvent, PartialMaEvent } from "../core/types";

type Engine = { enqueueWork: (w: { id: string; sessionId: string }) => void };
type WorkerBatch = { events?: Array<{ payload?: { type?: string } }> };

export function createBridgeDriver(opts: {
  engine: Engine;
  onEvent?: (e: MaEvent) => void;
  idGen?: (p: "sevt") => string;
  now?: () => string | null;
}) {
  const emit = (partial: PartialMaEvent): void => {
    if (!opts.onEvent) return;
    opts.onEvent({ id: opts.idGen ? opts.idGen("sevt") : "sevt_0", processed_at: opts.now ? opts.now() : null, ...partial });
  };
  return {
    start({ sessionId }: { sessionId: string }): void {
      opts.engine.enqueueWork({ id: `work_${sessionId}`, sessionId });
      emit({ type: "session.status_running" });
    },
    handleWorkerEvent(parsed: WorkerBatch): void {
      for (const ev of parsed?.events ?? []) {
        if (ev?.payload?.type === "result") emit({ type: "session.status_idle", stop_reason: { type: "end_turn" } });
      }
    },
  };
}
