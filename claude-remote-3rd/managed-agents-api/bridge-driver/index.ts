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
import type { MaEvent, PartialMaEvent, ClaudeLine } from "../core/types";
import { claudeToMa } from "../cloud-driver/translate";

type Engine = { enqueueWork: (w: { id: string; sessionId: string }) => void };
type WorkerBatch = { events?: Array<{ payload?: ClaudeLine }> };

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
