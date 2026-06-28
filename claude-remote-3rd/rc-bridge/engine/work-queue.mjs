// work-queue.mjs — a lease-reclaiming work queue. Items are enqueued, claimed under
// a lease, heartbeated to extend it, acked when done. A claim whose lease expires
// (the worker died) is reclaimed back to queued on reclaim() — never lost. Replaces
// rc-bridge's claim-once workQueue.shift() (ADR-013).
export function createWorkQueue() {
  const queued = [];          // FIFO of work items
  const claimed = new Map();  // id -> { item, leaseUntil }
  return {
    enqueue(item) { queued.push(item); return item.id; },
    claim(leaseMs, now) {
      const item = queued.shift();
      if (!item) return null;
      claimed.set(item.id, { item, leaseUntil: now + leaseMs });
      return item;
    },
    heartbeat(id, leaseMs, now) {
      const c = claimed.get(id);
      if (!c) return false;
      c.leaseUntil = now + leaseMs;
      return true;
    },
    ack(id) { return claimed.delete(id); },
    reclaim(now) {
      const reclaimed = [];
      for (const [id, c] of [...claimed]) {
        if (c.leaseUntil <= now) { claimed.delete(id); queued.unshift(c.item); reclaimed.push(id); }
      }
      return reclaimed;
    },
    snapshot() {
      return {
        queued: [...queued],
        claimed: [...claimed].map(([id, c]) => ({ id, leaseUntil: c.leaseUntil, item: c.item })),
      };
    },
    restore(snap) {
      queued.length = 0; queued.push(...(snap?.queued ?? []));
      claimed.clear();
      for (const c of snap?.claimed ?? []) claimed.set(c.id, { item: c.item, leaseUntil: c.leaseUntil });
    },
  };
}
