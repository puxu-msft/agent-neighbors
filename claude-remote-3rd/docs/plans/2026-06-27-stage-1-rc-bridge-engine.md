# Stage 1 — `rc-bridge/engine` (lease-reclaim queue + persistence) Implementation Plan
# 阶段 1 —— `rc-bridge/engine`（租约回收队列 + 持久化）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development or superpowers:executing-plans. Steps use `- [ ]`.
>
> **给执行 agent:** 必用 superpowers:subagent-driven-development 或 superpowers:executing-plans。步骤用 `- [ ]`。

**Goal / 目标:** Build the `rc-bridge/engine/` core greenfield: a persisted environment/session store and a lease-reclaiming work-queue, replacing `control`'s in-memory `state.mjs` (Maps) + claim-once `workQueue.shift()`. New code, TDD'd in isolation; `control` keeps running on its old state until Stage 2 migrates onto this engine.

绿地搭建 `rc-bridge/engine/` 核心:持久化的 environment/session store + 租约回收 work-queue,取代 `control` 的内存 `state.mjs`(Maps)+ claim-once `workQueue.shift()`。新代码、隔离 TDD;`control` 在 Stage 2 迁移前继续跑旧状态。

**Architecture / 架构:** Three small files. `work-queue.mjs` — a pure queue with `enqueue/claim/heartbeat/ack/reclaim` + `snapshot/restore`. `store.mjs` — file-backed JSON persistence behind a repository interface. `index.mjs` — `createEngine(dataDir)` composing them, autosaving on mutation. The canonical model is 2026-04 (version-agnostic). File-backed JSON is the durable backend (preliminary-mature: survival across restart, not scale).

三个小文件。`work-queue.mjs`——纯队列,`enqueue/claim/heartbeat/ack/reclaim` + `snapshot/restore`。`store.mjs`——repository 接口背后的文件 JSON 持久化。`index.mjs`——`createEngine(dataDir)` 组合二者、变更时自动保存。规范模型 2026-04(版本无关)。文件 JSON 是持久后端(初步成熟:扛重启、非规模)。

**Tech Stack / 技术栈:** Bun, `bun:test`, `node:fs`.

**Spec / 规格:** [`docs/specs/2026-06-27-restructure-and-maturation.md`](../specs/2026-06-27-restructure-and-maturation.md) §3.2, §5 (persistence). **Decisions:** ADR-003 (engine layer), ADR-013 (lease-reclaim + persistence bar), ADR-011 (Bun).

---

### Task 1.1: Lease-reclaiming work-queue (the maturation heart)

**Files:**
- Create: `rc-bridge/engine/work-queue.mjs`
- Test: `rc-bridge/engine/work-queue.test.mjs`

- [ ] **Step 1: Write the failing test**

```js
import { test, expect } from "bun:test";
import { createWorkQueue } from "./work-queue.mjs";

test("reclaims a claimed item whose lease expired, never losing it", () => {
  const q = createWorkQueue();
  q.enqueue({ id: "w1", sessionId: "sess_1" });

  const claimed = q.claim(1000, 0);             // claim at t=0 under a 1000ms lease
  expect(claimed.id).toBe("w1");
  expect(q.claim(1000, 0)).toBeNull();          // nothing left to claim

  expect(q.reclaim(500)).toEqual([]);           // lease still valid
  expect(q.reclaim(1001)).toEqual(["w1"]);      // lease expired -> reclaimed to queued
  expect(q.claim(1000, 1001).id).toBe("w1");    // re-claimable (NOT lost, unlike shift())
});

test("heartbeat extends a lease so a live worker is not reclaimed", () => {
  const q = createWorkQueue();
  q.enqueue({ id: "w2" });
  q.claim(1000, 0);
  expect(q.heartbeat("w2", 1000, 900)).toBe(true); // extend lease to 1900
  expect(q.reclaim(1001)).toEqual([]);             // not expired anymore
  expect(q.ack("w2")).toBe(true);
  expect(q.reclaim(5000)).toEqual([]);             // acked -> gone
});
```

- [ ] **Step 2: Run it — expect failure**

Run: `cd rc-bridge && bun test engine/work-queue.test.mjs`
Expected: FAIL — `createWorkQueue is not defined` / module not found.

- [ ] **Step 3: Implement the minimal queue**

```js
// work-queue.mjs — a lease-reclaiming work queue. Items are enqueued, claimed under
// a lease, heartbeated to extend it, acked when done. A claim whose lease expires
// (the worker died) is reclaimed back to queued on reclaim() — never lost. Replaces
// control's claim-once workQueue.shift() (ADR-013).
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
```

- [ ] **Step 4: Run — expect pass**

Run: `cd rc-bridge && bun test engine/work-queue.test.mjs`
Expected: PASS (2 tests).

- [ ] **Step 5: Commit**

```bash
git add -- rc-bridge/engine/work-queue.mjs rc-bridge/engine/work-queue.test.mjs
git commit -m "feat(rc-bridge): lease-reclaiming work-queue (replaces claim-once shift, ADR-013)"
```

### Task 1.2: File-backed store (persistence)

**Files:**
- Create: `rc-bridge/engine/store.mjs`
- Test: `rc-bridge/engine/store.test.mjs`

- [ ] **Step 1: Write the failing test**

```js
import { test, expect } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStore } from "./store.mjs";

test("store persists to disk and a fresh instance reloads it (survives restart)", () => {
  const dir = mkdtempSync(join(tmpdir(), "rcb-store-"));

  const a = createStore(dir);
  a.state.environments["env_1"] = { id: "env_1", secret: "s" };
  a.save();

  const b = createStore(dir); // "restart": new instance, same dir
  expect(b.state.environments["env_1"]?.secret).toBe("s");
});

test("a fresh store on an empty dir starts with the canonical empty shape", () => {
  const dir = mkdtempSync(join(tmpdir(), "rcb-store-"));
  const s = createStore(dir);
  expect(s.state).toEqual({ environments: {}, sessions: {}, queue: { queued: [], claimed: [] } });
});
```

- [ ] **Step 2: Run — expect failure**

Run: `cd rc-bridge && bun test engine/store.test.mjs`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement the store**

```js
// store.mjs — file-backed JSON persistence for engine state. Durable backend behind
// a plain object the engine mutates; save() flushes. Preliminary-mature: survives
// restart (ADR-013), not built for scale.
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const EMPTY = () => ({ environments: {}, sessions: {}, queue: { queued: [], claimed: [] } });

export function createStore(dataDir) {
  mkdirSync(dataDir, { recursive: true });
  const file = join(dataDir, "engine-state.json");
  const state = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : EMPTY();
  const save = () => writeFileSync(file, JSON.stringify(state));
  return { state, save, file };
}
```

- [ ] **Step 4: Run — expect pass**

Run: `cd rc-bridge && bun test engine/store.test.mjs`
Expected: PASS (2 tests).

- [ ] **Step 5: Commit**

```bash
git add -- rc-bridge/engine/store.mjs rc-bridge/engine/store.test.mjs
git commit -m "feat(rc-bridge): file-backed engine store (survives restart, ADR-013)"
```

### Task 1.3: Move the work-secret / spawn-fields builders into the engine (byte-preserved)

**Files:**
- Create: `rc-bridge/engine/work.mjs` (copied verbatim from `control/src/work.mjs`)
- Test: `rc-bridge/engine/work.test.mjs`

- [ ] **Step 1: Write the byte-pinning test FIRST (field order is load-bearing)**

```js
import { test, expect } from "bun:test";
import { b64urlJson, workSecretFor, spawnFieldsFor } from "./work.mjs";

test("workSecretFor encodes the exact field order (bytes are load-bearing)", () => {
  const secret = workSecretFor({ sessionIngressToken: "tok", apiBaseUrl: "http://x" });
  const decoded = JSON.parse(Buffer.from(secret, "base64url").toString("utf8"));
  expect(Object.keys(decoded)).toEqual(["version", "session_ingress_token", "api_base_url", "use_code_sessions"]);
  expect(decoded).toEqual({ version: 1, session_ingress_token: "tok", api_base_url: "http://x", use_code_sessions: true });
});

test("spawnFieldsFor emits the exact bridge worker contract keys", () => {
  const f = spawnFieldsFor({ sessionId: "s", sdkUrl: "wss://u", sessionIngressToken: "t", epoch: 1 });
  expect(f).toEqual({ sessionId: "s", sdkUrl: "wss://u", session_ingress_token: "t", workerEpoch: 1, useCcrV2: true });
});
```

- [ ] **Step 2: Run — expect failure**

Run: `cd rc-bridge && bun test engine/work.test.mjs`
Expected: FAIL — module not found.

- [ ] **Step 3: Copy `control/src/work.mjs` verbatim to `rc-bridge/engine/work.mjs`**

Copy the file unchanged. The field order is load-bearing (the bridge worker contract reads positionally) and is guaranteed only by the fixed literal-construction order in `work.mjs` — the existing `control` spawn-contract asserts field *values*, not key order, so the byte-pinning test in Step 1 is *new, stronger* coverage, not a pre-existing assertion. Preserve the construction order exactly. Do NOT delete `control/src/work.mjs` yet — Stage 2 removes it when `control` migrates.

- [ ] **Step 4: Run — expect pass**

Run: `cd rc-bridge && bun test engine/work.test.mjs`
Expected: PASS (2 tests).

- [ ] **Step 5: Commit**

```bash
git add -- rc-bridge/engine/work.mjs rc-bridge/engine/work.test.mjs
git commit -m "feat(rc-bridge): bring work-secret/spawn-fields builders into engine (byte-pinned)"
```

### Task 1.4: Compose the engine (`createEngine`) wiring store + queue with autosave

**Files:**
- Create: `rc-bridge/engine/index.mjs`
- Test: `rc-bridge/engine/index.test.mjs`

- [ ] **Step 1: Write the failing test (the restart-resume acceptance criterion)**

```js
import { test, expect } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEngine } from "./index.mjs";

test("engine persists environments + queue and resumes after restart", () => {
  const dir = mkdtempSync(join(tmpdir(), "rcb-engine-"));

  const a = createEngine(dir);
  a.registerEnvironment({ id: "env_1", secret: "s", body: {} });
  a.enqueueWork({ id: "w1", sessionId: "sess_1" });

  const b = createEngine(dir); // restart
  expect(b.getEnvironment("env_1")?.secret).toBe("s");
  const claimed = b.claimWork(1000, 0);
  expect(claimed?.id).toBe("w1");          // queued item survived the restart
});

test("a reclaimed work item is re-claimable through the engine", () => {
  const dir = mkdtempSync(join(tmpdir(), "rcb-engine-"));
  const e = createEngine(dir);
  e.enqueueWork({ id: "w9" });
  e.claimWork(1000, 0);
  expect(e.reclaimWork(2000)).toEqual(["w9"]);
  expect(e.claimWork(1000, 2000)?.id).toBe("w9");
});
```

- [ ] **Step 2: Run — expect failure**

Run: `cd rc-bridge && bun test engine/index.test.mjs`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement `createEngine` composing store + queue, autosaving**

```js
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
```

- [ ] **Step 4: Run — expect pass**

Run: `cd rc-bridge && bun test engine/`
Expected: PASS (all engine tests: work-queue, store, work, index).

- [ ] **Step 5: Commit**

```bash
git add -- rc-bridge/engine/index.mjs rc-bridge/engine/index.test.mjs
git commit -m "feat(rc-bridge): compose engine (persisted state + reclaim queue, autosave)"
```

### Task 1.5: Engine package + Bun test wiring

**Files:**
- Create: `rc-bridge/package.json`

- [ ] **Step 1: Create the package**

```json
{
  "name": "rc-bridge",
  "private": true,
  "type": "module",
  "description": "Third-party Claude Code Remote Control bridge: engine (lease-reclaim work-queue + persisted state) + api (RC-native adapter) + broker (poll->spawn). Run whole = standalone RC server. Consumes ccr-ingress.",
  "scripts": {
    "test": "bun test"
  }
}
```

- [ ] **Step 2: Run the whole engine suite via the package script**

Run: `cd rc-bridge && bun test`
Expected: PASS (all engine tests green).

- [ ] **Step 3: Commit**

```bash
git add -- rc-bridge/package.json
git commit -m "chore(rc-bridge): package.json + bun test wiring"
```

### Stage 1 exit criteria / 退出判据

- [ ] `cd rc-bridge && bun test` green — work-queue (reclaim + heartbeat), store (restart), work (byte-pinned), engine (restart-resume + reclaim) all pass.
- [ ] `control/` untouched and still green (`cd control && bun test-selfcheck.mjs`) — engine is additive; migration onto it is Stage 2.
- [ ] Lease-reclaim and persistence acceptance criteria from spec §3.2 demonstrably tested.
