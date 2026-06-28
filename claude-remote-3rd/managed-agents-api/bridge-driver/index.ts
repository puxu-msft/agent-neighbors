// bridge-driver/index.ts — execution backend B (ADR-004): instead of running claude
// in-process (cloud-driver), it enqueues work on the rc-bridge engine; the rc-bridge
// broker spawns a real worker that connects into ccr-ingress. Same start()/send()
// shape as cloud-driver so routes treat them uniformly.
export function createBridgeDriver({ engine }: { engine: any }) {
  return {
    start({ sessionId }: { sessionId: string }) {
      engine.enqueueWork({ id: `work_${sessionId}`, sessionId });
    },
    // send()/stop() wire to the rc-bridge data-plane push in the real-turn task below.
  };
}
