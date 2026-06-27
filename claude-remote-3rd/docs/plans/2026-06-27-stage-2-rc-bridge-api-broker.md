# Stage 2 — `rc-bridge/{api,broker}` over the engine (migrate `control`) Implementation Plan
# 阶段 2 —— `rc-bridge/{api,broker}` 接到 engine 之上（迁移 `control`）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development or superpowers:executing-plans. Steps use `- [ ]`.

**Goal / 目标:** Migrate `control`'s HTTP control-plane + operator into `rc-bridge/api/` and its orchestrator into `rc-bridge/broker/`, rewired to consume the Stage-1 engine for state + queue. Delete the duplicate data-plane (ADR-016) and the now-superseded `state.mjs`/`work.mjs`. Acceptance oracle: the real-worker joint E2E still prints `assistant: "E2E-OK"`.

把 `control` 的 HTTP 控制面 + operator 迁入 `rc-bridge/api/`、其 orchestrator 迁入 `rc-bridge/broker/`,重接到 Stage-1 engine 取状态 + 队列。删除重复数据面(ADR-016)与被取代的 `state.mjs`/`work.mjs`。验收 oracle:真 worker 联合 E2E 仍打印 `assistant: "E2E-OK"`。

**Architecture / 架构:** `rc-bridge/api/` composes the control-plane (register, work-poll/ack/heartbeat, sessions-create) + operator (inspect/queue-work) over `engine`. Turn-injection — which `control` used to do via its own `data-plane.mjs` — now goes through `ccr-ingress` (the single data plane, ADR-016), exactly as the joint E2E already drives it. `rc-bridge/broker/` registers an env, long-polls the engine queue (with lease + heartbeat), and spawns a real `claude` worker via the `ccr-ingress` spawn contract.

`rc-bridge/api/` 在 `engine` 之上组合控制面(register、work-poll/ack/heartbeat、sessions-create)+ operator(inspect/queue-work)。回合注入——`control` 旧时经自带 `data-plane.mjs` 做——现在走 `ccr-ingress`(唯一数据面,ADR-016),正如联合 E2E 已有的驱动方式。`rc-bridge/broker/` 注册 env、长轮询 engine 队列(带租约 + 心跳)、经 `ccr-ingress` spawn 契约 spawn 真 `claude` worker。

**Tech Stack / 技术栈:** Bun, `node:http`, `bun:test`, the Stage-1 engine, `ccr-ingress`.

**Spec / 规格:** [`docs/specs/2026-06-27-restructure-and-maturation.md`](../specs/2026-06-27-restructure-and-maturation.md) §3.2, §4. **Decisions:** ADR-003 (api/broker layers), ADR-005 (broker distinct, poll seam kept), ADR-016 (one data plane).

---

### Task 2.1: Move the orchestrator → `rc-bridge/broker/`, rewire to engine

**Files:**
- Move: `control/src/orchestrator.mjs` → `rc-bridge/broker/orchestrator.mjs`
- Move: `control/bin/orchestrator.mjs` → `rc-bridge/broker/bin.mjs`

- [ ] **Step 1: git mv the orchestrator files**

```bash
mkdir -p rc-bridge/broker
git mv control/src/orchestrator.mjs rc-bridge/broker/orchestrator.mjs
git mv control/bin/orchestrator.mjs rc-bridge/broker/bin.mjs
git mv control/bin/drive.mjs rc-bridge/broker/drive.mjs   # operator CLI: state|queue-work|say
```

After moving, in `rc-bridge/broker/drive.mjs` rewrite any `../src/…` import to the new `rc-bridge/api/…` location, and switch its shebang/scripts from `node` to `bun`.

- [ ] **Step 2: Fix the spawn import path depth**

In `rc-bridge/broker/orchestrator.mjs`, the spawn import was `'../../ccr-ingress/src/spawn.mjs'` (from `control/src/`). From `rc-bridge/broker/` the relative depth to `ccr-ingress/` is the same two-up (`rc-bridge/broker/` → repo root) — confirm it resolves to `'../../ccr-ingress/src/spawn.mjs'`; adjust if the nesting differs.

- [ ] **Step 3: Point the orchestrator's poll loop at the engine-backed work-queue heartbeat**

In `rc-bridge/broker/orchestrator.mjs`, after claiming a work item, the loop must `heartbeat` while the worker runs (so the engine's lease-reclaim does not re-queue a live worker). Add a heartbeat call on the control-plane URL `POST …/work/{id}/heartbeat` at an interval shorter than the lease (the engine's `reclaim_older_than_ms`).

- [ ] **Step 4: Verify the broker entrypoint imports resolve (no run yet)**

Run: `cd rc-bridge && bun build broker/bin.mjs --target=bun --outfile=/dev/null 2>&1 | head` (or `node --check`-equivalent: `bun --eval "await import('./broker/orchestrator.mjs')"` only if side-effect-free; otherwise just confirm imports statically).
Expected: no module-resolution errors.

- [ ] **Step 5: Commit**

```bash
git add -- rc-bridge/broker control/src/orchestrator.mjs control/bin/orchestrator.mjs
git commit -m "refactor(rc-bridge): move orchestrator -> broker/, add heartbeat for lease"
```

### Task 2.2: Move the control-plane + server + utils → `rc-bridge/api/`, rewire state/queue to engine

**Files:**
- Move: `control/src/control-plane.mjs` → `rc-bridge/api/control-plane.mjs`
- Move: `control/src/{server,http-util,log}.mjs` → `rc-bridge/api/`
- Modify: `rc-bridge/api/control-plane.mjs` (rewire `state.mjs`/`work.mjs` → engine)

- [ ] **Step 1: git mv the files**

```bash
mkdir -p rc-bridge/api
git mv control/src/control-plane.mjs rc-bridge/api/control-plane.mjs
git mv control/src/server.mjs rc-bridge/api/server.mjs
git mv control/bin/server.mjs rc-bridge/api/bin.mjs        # listen() entry; rewrite ../src/server.mjs import; switch node->bun
git mv control/src/http-util.mjs rc-bridge/api/http-util.mjs
git mv control/src/log.mjs rc-bridge/api/log.mjs
```

- [ ] **Step 2: Rewire control-plane to the engine**

In `rc-bridge/api/control-plane.mjs`, replace imports from `./state.mjs` and `./work.mjs` with the engine: `environments.set(id, …)` → `engine.registerEnvironment(…)`, `environments.delete(id)` → `engine.deleteEnvironment(id)`, `workQueue.shift()` → `engine.claimWork(leaseMs, Date.now())`, and ack/heartbeat routes → `engine.ackWork(id)` / `engine.heartbeatWork(id, leaseMs, Date.now())`. The work-secret + spawn-fields builders now come from `rc-bridge/engine/work.mjs`. Pass the `engine` instance into the handler via `ctx`.

- [ ] **Step 3: Rewire the server composition (drop the data plane)**

In `rc-bridge/api/server.mjs`, remove the `handleDataPlane` import and its dispatch (the data plane is `ccr-ingress` now, ADR-016). Compose `operator → control-plane → 404`. Construct one `engine` (with a `dataDir`) at startup and thread it through `ctx`.

- [ ] **Step 4: Export a `fetch`-style handler for co-mount (Stage 5 depends on it)**

The current server is `node:http` `(req, res)`-style. Stage 5's one-server co-mount needs a Bun-`fetch` adapter. Add an exported `handleRcBridge(req: Request, ctx: { engine }): Promise<Response | null>` that runs the same operator + control-plane routing against a `Request` and returns a `Response` when it owns the route, or `null` to fall through to `managed-agents-api`. Implement the existing `(req,res)` `listen()` path in terms of this handler (or keep both, sharing the routing core) so standalone and co-mount agree. Without this export Stage 5 cannot co-mount the two adapters.

- [ ] **Step 5: Commit (still red until operator moves — that's Task 2.3)**

```bash
git add -- rc-bridge/api control/src/control-plane.mjs control/src/server.mjs control/src/http-util.mjs control/src/log.mjs
git commit -m "refactor(rc-bridge): move control-plane+server+utils -> api/, rewire to engine"
```

### Task 2.3: Move the operator → `rc-bridge/api/`, route turn-injection through `ccr-ingress`

**Files:**
- Move: `control/src/operator.mjs` → `rc-bridge/api/operator.mjs`
- Modify: `rc-bridge/api/operator.mjs` (drop `data-plane.mjs`; inject via `ccr-ingress`)

- [ ] **Step 1: git mv the operator**

```bash
git mv control/src/operator.mjs rc-bridge/api/operator.mjs
```

- [ ] **Step 2: Rewire operator off the deleted data-plane**

In `rc-bridge/api/operator.mjs`: `_state` reads come from `engine._state`; `queue-work` calls `engine.enqueueWork(…)`. Replace the `pushClientEvent` (from the old `data-plane.mjs`) inject-turn with a push through the `ccr-ingress` transport the standalone server holds — the same `userTurn`/push the joint E2E uses. If the standalone server is not driving a worker, inject-turn returns 409 (no connected worker), rather than referencing the removed module.

- [ ] **Step 3: Verify the API composes and boots**

Run: `cd rc-bridge && PORT=8788 bun api/server.mjs &` then `curl -s localhost:8788/_state` ; kill the server.
Expected: a JSON `_state` envelope (empty environments/sessions/queue) — the standalone control plane boots on the engine.

- [ ] **Step 4: Commit**

```bash
git add -- rc-bridge/api/operator.mjs control/src/operator.mjs
git commit -m "refactor(rc-bridge): move operator -> api/, inject via ccr-ingress (ADR-016)"
```

### Task 2.4: Move the scenarios + self-checks, rewire imports, prove the E2E oracle

> Run this **before** the delete (Task 2.5): the moved `test-selfcheck.mjs` + scenarios must be rewired off `data-plane.mjs`/`state.mjs`/`work.mjs` first, so the delete's guard grep comes back clean.
>
> 在删除（Task 2.5）**之前**跑:移动后的 `test-selfcheck.mjs` + scenarios 必须先重接、脱离 `data-plane.mjs`/`state.mjs`/`work.mjs`，删除的守门 grep 才会干净。

**Files:**
- Move: `control/scenarios/{e2e-joint,spawn-contract}.mjs` → `rc-bridge/scenarios/`
- Move: `control/test-selfcheck.mjs`, `control/test-stub-worker.mjs` → `rc-bridge/`

- [ ] **Step 1: git mv the scenarios + tests**

```bash
mkdir -p rc-bridge/scenarios
git mv control/scenarios/e2e-joint.mjs rc-bridge/scenarios/e2e-joint.mjs
git mv control/scenarios/spawn-contract.mjs rc-bridge/scenarios/spawn-contract.mjs
git mv control/test-selfcheck.mjs rc-bridge/test-selfcheck.mjs
git mv control/test-stub-worker.mjs rc-bridge/test-stub-worker.mjs
```

- [ ] **Step 2: Rewire their imports to engine + ccr-ingress + api**

In the moved files, repoint: the spawn/transport/protocol/capabilities/wire-log imports to `../ccr-ingress/src/…` (depth now one-up from `rc-bridge/`); the spawn-fields builder import to `./engine/work.mjs`; the control-plane/server to `./api/…`; the `engine` to `./engine/index.mjs` with a temp `dataDir`. **Also switch the in-scenario `spawn('node', …)` calls** — `spawn-contract.mjs` and `e2e-joint.mjs` launch `bin/server.mjs`/`bin/orchestrator.mjs` as `node` subprocesses; change `'node'` → `'bun'` and the paths to the new `rc-bridge/{api/bin.mjs, broker/bin.mjs}` locations (ADR-011). Rewrite `test-selfcheck.mjs`'s `pushClientEvent`/`session` imports off the (about-to-be-deleted) modules to the engine + the `ccr-ingress` push.

- [ ] **Step 3: Run the byte-level spawn-contract self-check (no billing)**

Run: `cd rc-bridge && bun scenarios/spawn-contract.mjs`
Expected: `SPAWN CONTRACT: PASS` — the poll→spawn glue still assembles the exact bridge worker contract from `ccr-ingress/src/spawn.mjs`.

- [ ] **Step 4: Run the self-check tiers**

Run: `cd rc-bridge && bun test-selfcheck.mjs`
Expected: PASS (the 3-tier guard, now over the engine-backed control plane).

- [ ] **Step 5: Run the real-worker joint E2E (opt-in, ~$0.34) — the acceptance oracle**

Run: `cd rc-bridge && RC_E2E_BILL=1 bun scenarios/e2e-joint.mjs`
Expected: `assistant: "E2E-OK"`, `result success`. This proves the data-plane consolidation (ADR-016) and the engine rewire did not break the real-worker path.

- [ ] **Step 6: Commit**

```bash
git add -- rc-bridge/scenarios rc-bridge/test-selfcheck.mjs rc-bridge/test-stub-worker.mjs control/scenarios control/test-selfcheck.mjs control/test-stub-worker.mjs
git commit -m "refactor(rc-bridge): move scenarios+selfchecks, joint E2E green on migrated layout"
```

### Task 2.5: Delete the superseded `control` modules

> Runs **after** Task 2.4 (the move + rewire). By now nothing imports the trio, so the guard grep below is clean. (Defect #7 from review-notes.md: this delete must follow the rewire, hence its position here.)
>
> 在 Task 2.4（移动 + 重接）**之后**跑。此时已无人 import 三件套，下面的守门 grep 干净。（review-notes.md 缺陷 #7:删除须在重接之后，故置于此。）

**Files:**
- Delete: `control/src/data-plane.mjs`, `control/src/state.mjs`, `control/src/work.mjs`

- [ ] **Step 1: Confirm nothing still imports them**

Run: `grep -rnE "data-plane|/state\.mjs|/work\.mjs" rc-bridge control 2>/dev/null || echo CLEAN`
Expected: `CLEAN` — `rc-bridge` uses the engine; no live references to the old trio remain. If this is NOT clean, Task 2.4's rewire was incomplete — fix it before deleting.

- [ ] **Step 2: Delete the files**

```bash
git rm control/src/data-plane.mjs control/src/state.mjs control/src/work.mjs
```

- [ ] **Step 3: Commit**

```bash
git commit -m "refactor(rc-bridge): delete control's data-plane/state/work (subsumed by engine+ccr-ingress, ADR-016)"
```

### Task 2.6: Remove the empty `control/` shell + its README/reports

**Files:**
- Move: `control/reports/**` → `rc-bridge/reports/`
- Move: `control/README.md` → `rc-bridge/README.md` (rewrite member name + links)
- Delete: empty `control/` + `control/package.json`

- [ ] **Step 1: Move reports + README, delete the shell**

```bash
git mv control/reports rc-bridge/reports
git mv control/README.md rc-bridge/README.md
git rm control/package.json
```

- [ ] **Step 2: Rewrite rc-bridge/README to the new name, layers, and ccr-ingress links**

Update `rc-bridge/README.md`: title `rc-bridge`, describe the `engine/api/broker` layers + "run whole = standalone RC server", and replace `../ingress/` links with `../ccr-ingress/`.

- [ ] **Step 3: Confirm `control/` is gone**

Run: `test -d control && echo "STILL THERE" || echo GONE`
Expected: `GONE`.

- [ ] **Step 4: Commit**

```bash
git add -- rc-bridge/reports rc-bridge/README.md control
git commit -m "refactor: retire control/ shell; reports+README under rc-bridge"
```

### Stage 2 exit criteria / 退出判据

- [ ] `cd rc-bridge && bun test` (engine) + `bun scenarios/spawn-contract.mjs` + `bun test-selfcheck.mjs` all green.
- [ ] `RC_E2E_BILL=1 bun scenarios/e2e-joint.mjs` prints `E2E-OK` — real-worker path intact after migration.
- [ ] `control/` no longer exists; `grep -rn "data-plane\|control/src" .` finds no live references.
- [ ] Standalone RC server boots on the engine (`bun api/server.mjs` + `/_state`).
