// index.mjs — the rc-bridge engine: persisted environment/session state + a
// lease-reclaiming work-queue, autosaving on every mutation. Version-agnostic
// canonical 2026-04 model. Consumed by rc-bridge/api (Stage 2) and, via
// managed-agents-api/bridge-driver (Stage 4), by the public API's bridge path.
import { createStore } from "./store.mjs";
import { createWorkQueue } from "./work-queue.mjs";

export function createEngine(dataDir) {
  const { state, save } = createStore(dataDir);
  const queue = createWorkQueue();
  queue.restore(state.queue);                       // resume queue from disk
  const persistQueue = () => { state.queue = queue.snapshot(); save(); };

  return {
    registerEnvironment(env) { state.environments[env.id] = env; save(); },
    getEnvironment(id) { return state.environments[id]; },
    deleteEnvironment(id) { delete state.environments[id]; save(); },

    enqueueWork(item) { queue.enqueue(item); persistQueue(); return item.id; },
    claimWork(leaseMs, now) { const i = queue.claim(leaseMs, now); persistQueue(); return i; },
    heartbeatWork(id, leaseMs, now) { const ok = queue.heartbeat(id, leaseMs, now); persistQueue(); return ok; },
    ackWork(id) { const ok = queue.ack(id); persistQueue(); return ok; },
    reclaimWork(now) { const ids = queue.reclaim(now); persistQueue(); return ids; },

    _state: state, // for the operator surface (Stage 2)
  };
}
