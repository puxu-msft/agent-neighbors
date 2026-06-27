# Stage 4 — `managed-agents-api/{bridge-driver,api-compat}` (env-type dispatch + version seam) Implementation Plan
# 阶段 4 —— `managed-agents-api/{bridge-driver,api-compat}`（env 类型分流 + 版本缝）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development or superpowers:executing-plans. Steps use `- [ ]`.

**Goal / 目标:** Wire the second execution backend — `bridge-driver`, which drives a session through `rc-bridge` (engine + broker) + `ccr-ingress` — and dispatch `POST /v1/sessions` to a driver by environment type. Pre-seed the `api-compat` version seam (identity 2026-04 + a `register()` point), even though it is unused today.

接通第二个执行后端——`bridge-driver`,经 `rc-bridge`(engine + broker)+ `ccr-ingress` 驱动 session——并把 `POST /v1/sessions` 按 environment 类型分流到 driver。预埋 `api-compat` 版本缝(identity 2026-04 + 一个 `register()` 点),尽管今日未用。

**Architecture / 架构:** A session's environment carries a type; `cloud` → `cloud-driver` (in-proc claude, Stage 3); `bridge` → `bridge-driver`, which `engine.enqueueWork(...)` and lets the `rc-bridge` broker spawn a real worker that connects into `ccr-ingress`. `api-compat` is the one place that reads `anthropic-beta`: today an identity passthrough to the 2026-04 canonical model, with `register(version, {toCanonical, fromCanonical})` for future point-fixes (ADR-009/010) — no `2025-11` branch is written until a real client chokes.

session 的 environment 带类型;`cloud` → `cloud-driver`(进程内 claude,Stage 3);`bridge` → `bridge-driver`,它 `engine.enqueueWork(...)` 并让 `rc-bridge` broker spawn 真 worker 连进 `ccr-ingress`。`api-compat` 是唯一读 `anthropic-beta` 的地方:今日对 2026-04 规范模型 identity 直通,带 `register(version, {toCanonical, fromCanonical})` 供未来点修(ADR-009/010)——真客户端 choke 前不写 `2025-11` 分支。

**Spec / 规格:** [`docs/specs/2026-06-27-restructure-and-maturation.md`](../specs/2026-06-27-restructure-and-maturation.md) §3.3, §5, §6. **Decisions:** ADR-004 (drivers), ADR-006 (adapters over shared engine), ADR-009/010 (version seam, no sprawl).

---

### Task 4.1: `api-compat` seam — identity passthrough + register point

**Files:**
- Create: `managed-agents-api/api-compat/index.ts`
- Test: `managed-agents-api/test/api-compat.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
import { test, expect } from "bun:test";
import { negotiate, register } from "../api-compat";

test("unknown/2026-04 beta is identity passthrough to canonical", () => {
  const compat = negotiate("managed-agents-2026-04-01");
  const req = { agent: "agent_1", environment_id: "env_1" };
  expect(compat.toCanonical(req)).toEqual(req);
  expect(compat.fromCanonical({ ok: true })).toEqual({ ok: true });
});

test("a registered version's mappers are used (the point-fix seam)", () => {
  register("test-2000-01-01", {
    toCanonical: (r: any) => ({ ...r, mapped: true }),
    fromCanonical: (r: any) => ({ ...r, out: true }),
  });
  const compat = negotiate("test-2000-01-01");
  expect(compat.toCanonical({ a: 1 })).toEqual({ a: 1, mapped: true });
  expect(compat.fromCanonical({ b: 2 })).toEqual({ b: 2, out: true });
});
```

- [ ] **Step 2: Run — expect failure**

Run: `cd managed-agents-api && bun test test/api-compat.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement the seam (identity default + registry)**

```ts
// api-compat/index.ts — the version-negotiation seam. Routes/engine speak the
// 2026-04 canonical model only; this is the ONE place that maps non-canonical
// request/response shapes to/from it, dispatched on the anthropic-beta header.
// Today: identity. A version branch is added by register() only when a real client
// chokes — never a pre-enumerated matrix (ADR-009/010).
type Mapper = { toCanonical: (req: any) => any; fromCanonical: (res: any) => any };
const identity: Mapper = { toCanonical: (r) => r, fromCanonical: (r) => r };
const registry = new Map<string, Mapper>();

export function register(version: string, mapper: Mapper) { registry.set(version, mapper); }
export function negotiate(beta: string | null | undefined): Mapper {
  return (beta && registry.get(beta)) || identity;
}
```

- [ ] **Step 4: Run — expect pass; then full suite**

Run: `cd managed-agents-api && bun test test/api-compat.test.ts && bun test`
Expected: both PASS.

- [ ] **Step 5: Commit**

```bash
git add -- managed-agents-api/api-compat managed-agents-api/test/api-compat.test.ts
git commit -m "feat(managed-agents-api): api-compat version seam (identity + register, ADR-009)"
```

### Task 4.2: `bridge-driver` — delegate execution to `rc-bridge`

**Files:**
- Create: `managed-agents-api/bridge-driver/index.ts`
- Test: `managed-agents-api/test/bridge-driver.test.ts`

- [ ] **Step 1: Write the failing test (enqueue-on-start, no real worker)**

```ts
import { test, expect } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEngine } from "../../rc-bridge/engine/index.mjs";
import { createBridgeDriver } from "../bridge-driver";

test("bridge-driver enqueues a work item on the rc-bridge engine for the session", () => {
  const engine = createEngine(mkdtempSync(join(tmpdir(), "bd-")));
  const driver = createBridgeDriver({ engine });
  driver.start({ sessionId: "sess_1" });
  expect(engine.claimWork(1000, 0)?.sessionId).toBe("sess_1"); // work was enqueued
});
```

- [ ] **Step 2: Run — expect failure**

Run: `cd managed-agents-api && bun test test/bridge-driver.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement the driver (interface-parallel to cloud-driver)**

```ts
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
```

- [ ] **Step 4: Run — expect pass; then full suite**

Run: `cd managed-agents-api && bun test test/bridge-driver.test.ts && bun test`
Expected: both PASS.

- [ ] **Step 5: Commit**

```bash
git add -- managed-agents-api/bridge-driver managed-agents-api/test/bridge-driver.test.ts
git commit -m "feat(managed-agents-api): bridge-driver delegates execution to rc-bridge (ADR-004)"
```

### Task 4.3: Env-type dispatch in `POST /v1/sessions`

**Files:**
- Modify: `managed-agents-api/routes/server.ts`
- Test: `managed-agents-api/test/dispatch.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
import { test, expect } from "bun:test";
import { buildServer } from "../routes/server";

async function mkEnv(fetch: any, config: any) {
  return (await (await fetch(new Request("http://x/v1/environments", { method: "POST",
    body: JSON.stringify({ name: "e", config }) }))).json());
}

test("a bridge-type environment routes session execution to the bridge-driver", async () => {
  const engine = { enqueueWork: (w: any) => { (engine as any).last = w; } } as any;
  const { fetch } = buildServer({ claudeArgv: [], engine }); // inject a spy engine
  const env = await mkEnv(fetch, { type: "bridge" });
  const agent = await (await fetch(new Request("http://x/v1/agents", { method: "POST",
    body: JSON.stringify({ name: "a", model: "claude-opus-4-8" }) }))).json();

  await fetch(new Request("http://x/v1/sessions", { method: "POST",
    body: JSON.stringify({ agent: agent.id, environment_id: env.id }) }));
  expect(engine.last?.sessionId).toBeDefined(); // bridge path enqueued, not in-proc spawned
});
```

- [ ] **Step 2: Run — expect failure**

Run: `cd managed-agents-api && bun test test/dispatch.test.ts`
Expected: FAIL — `buildServer` ignores `engine`; sessions always use cloud-driver.

- [ ] **Step 3: Implement the fork**

In `routes/server.ts`, accept an optional `engine` in `buildServer` opts. In `POST /v1/sessions`, after referential-integrity checks, read the resolved environment's `config.type`: `"bridge"` → `createBridgeDriver({ engine }).start({ sessionId })`; otherwise (`"cloud"`/default) → the existing `cloud-driver` `Session` path. Keep event/SSE plumbing identical for both.

- [ ] **Step 4: Run — expect pass; then full suite**

Run: `cd managed-agents-api && bun test test/dispatch.test.ts && bun test`
Expected: both PASS — cloud path unchanged, bridge path enqueues.

- [ ] **Step 5: Commit**

```bash
git add -- managed-agents-api/routes/server.ts managed-agents-api/test/dispatch.test.ts
git commit -m "feat(managed-agents-api): dispatch session execution by environment type (ADR-004)"
```

### Task 4.4: Bridge-driver real-turn E2E (opt-in, billed) — the acceptance oracle

**Files:**
- Create: `managed-agents-api/scenarios/bridge-turn-e2e.mjs`

- [ ] **Step 1: Write the scenario**

Compose: a `rc-bridge` engine + broker + a `ccr-ingress` data plane (reuse `rc-bridge/scenarios/e2e-joint.mjs` wiring); a `managed-agents-api` server with the spy-free real `engine` injected and a `bridge`-type environment; create a session, push a user turn, assert the worker's outbound `result success` surfaces as a `session.status_idle` MA event. Mark billed (`RC_E2E_BILL=1`, ~$0.34).

- [ ] **Step 2: Run the billed E2E**

Run: `cd managed-agents-api && RC_E2E_BILL=1 bun scenarios/bridge-turn-e2e.mjs`
Expected: a real turn completes through the public API → bridge-driver → rc-bridge → ccr-ingress → real worker, surfacing a terminal MA event. This proves execution backend B end to end.

- [ ] **Step 3: Commit**

```bash
git add -- managed-agents-api/scenarios/bridge-turn-e2e.mjs
git commit -m "test(managed-agents-api): bridge-driver real-turn E2E via rc-bridge+ccr-ingress"
```

### Stage 4 exit criteria / 退出判据

- [ ] `cd managed-agents-api && bun test` green — api-compat (identity + register), bridge-driver (enqueue), env-type dispatch, plus all Stage-3 tests.
- [ ] The billed bridge-turn E2E completes a real turn through the public API's bridge path.
- [ ] `api-compat` exists with an identity 2026-04 branch and a `register()` point; no `2025-11` branch written (ADR-010).
- [ ] cloud path (Stage 3) unchanged — SDK oracle suite still green.
