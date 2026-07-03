// index.mjs — the rc-bridge engine: persisted environment/session state + a lease-reclaiming
// work-queue, autosaving on every mutation. Version-agnostic canonical 2026-04 model. Consumed by
// rc-bridge/api (Stage 2) and, via managed-agents-api/bridge-driver (Stage 4), by the public API's
// bridge path. The work queue is a pluggable backend (engine/work-queue/): in-memory by default,
// Redis when RC_REDIS_URL is set — see work-queue/contract.md.
import { createStore } from "./store.mjs";
import { createWorkQueue } from "./work-queue/index.mjs";
import { createLogger } from "../../shared/log.mjs";

const log = createLogger("rc-bridge.engine");

export function createEngine(dataDir, opts = {}) {
  const store = createStore(dataDir);
  const { state, save } = store;
  const queue = createWorkQueue(opts);

  // Queue durability differs by backend. memory: the file store owns it — resume from disk and
  // snapshot back on every mutation. redis: Redis is the source of truth — do NOT surface the
  // (possibly stale) file queue; zero the mirror so health/_state never reports phantom items that
  // aren't claimable, and let the first mutation refresh it from Redis.
  if (queue.isRedis) {
    state.queue = { queued: [], claimed: [] };
  } else {
    queue.restore(state.queue);
  }

  // Refresh the `_state.queue` observability mirror. memory: snapshot is sync + we persist the file.
  // redis: snapshot is an async best-effort read (Redis owns durability, so no file save); a snapshot
  // failure is logged and skipped, never propagated — it must not reject an already-committed write.
  const persistMirror = () => {
    if (queue.isRedis) {
      return (async () => {
        try { state.queue = await queue.snapshot(); }
        catch (e) { log.warn("engine.mirror_refresh_failed", { err: String(e) }); }
      })();
    }
    state.queue = queue.snapshot();
    save();
  };

  // Run a queue mutation and refresh the mirror. memory stays a pure synchronous path (returns the
  // backend's value directly, so the existing sync tests and sync callers are unchanged). redis
  // returns a Promise that resolves after the mirror refresh; HTTP callers `await` it either way.
  // `refreshMirror=false` for heartbeat, which only bumps a lease score and can't change membership.
  const mutate = (op, refreshMirror = true) => {
    const r = op();
    if (queue.isRedis) {
      return Promise.resolve(r).then(async (val) => {
        if (refreshMirror) await persistMirror();
        return val;
      });
    }
    if (refreshMirror) persistMirror();
    return r;
  };

  return {
    // env/session/notification persistence is now per-write (store single-row upsert), no longer riding
    // on save() — save() only persists the queue mirror (ADR-025). getEnvironment/getSession return the
    // live write-through-cache reference, so an in-place mutation stays observable via _state.
    registerEnvironment(env) { return store.putEnvironment(env); },
    getEnvironment(id) { return store.getEnvironment(id); },
    deleteEnvironment(id) { return store.deleteEnvironment(id); },

    putSession(s) { return store.putSession(s); },
    getSession(id) { return store.getSession(id); },
    putNotifications(n) { return store.putNotifications(n); },
    getNotifications() { return store.getNotifications(); },

    enqueueWork(item) { return mutate(() => queue.enqueue(item)); },
    claimWork(leaseMs, now) { return mutate(() => queue.claim(leaseMs, now)); },
    heartbeatWork(id, leaseMs, now) { return mutate(() => queue.heartbeat(id, leaseMs, now), false); },
    ackWork(id) { return mutate(() => queue.ack(id)); },
    reclaimWork(now) { return mutate(() => queue.reclaim(now)); },

    _state: state, // for the operator surface (Stage 2)
  };
}
