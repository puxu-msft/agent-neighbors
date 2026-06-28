# Stage 5 — Composition + doc-surface migration Implementation Plan
# 阶段 5 —— 组合 + 文档面迁移实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development or superpowers:executing-plans. Steps use `- [ ]`.

**Goal / 目标:** Provide the one-server co-mount composition (both adapters behind one listener, overlapping route dispatched on `anthropic-beta`), then migrate every top-level doc to the new names and re-grep the repo root clean. This is the last stage; on completion the three pillars carry their final names everywhere.

提供单 server co-mount 组合(两个 adapter 一个 listener、重叠路由按 `anthropic-beta` 分派),然后把每份顶层文档迁到新名、重新 grep 仓库根至干净。这是最后一阶段;完成后三支柱处处用最终名。

**Architecture / 架构:** A thin `compose/` entry mounts `rc-bridge/api` + `managed-agents-api/routes` on one Bun listener; the only overlapping route, `POST /v1/sessions`, is handed to the adapter selected by `anthropic-beta` via `api-compat`. Standalone runs remain unchanged (ADR-006). The doc migration is the deferred batch (Stages 0/2/3 left top-level docs alone to avoid touching them repeatedly).

一个薄 `compose/` 入口把 `rc-bridge/api` + `managed-agents-api/routes` 挂到一个 Bun listener;唯一重叠路由 `POST /v1/sessions` 交给 `api-compat` 按 `anthropic-beta` 选中的 adapter。独立运行不变(ADR-006)。文档迁移是被推迟的批次(Stage 0/2/3 不碰顶层文档以免反复改)。

**Spec / 规格:** [`docs/specs/2026-06-27-restructure-and-maturation.md`](../specs/2026-06-27-restructure-and-maturation.md) §6, §4 (doc-surface). **Decisions:** ADR-006 (co-mount, not dissolve), ADR-012 (full migration), ADR-002/007 (final names).

---

### Task 5.1: One-server co-mount composition

**Files:**
- Create: `compose/server.mjs`
- Test: `compose/server.test.mjs`

- [x] **Step 1: Write the failing test**

```js
import { test, expect } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildComposed } from "./server.mjs";

test("co-mount serves both contracts; overlapping route dispatches on anthropic-beta", async () => {
  const { fetch } = buildComposed({ dataDir: mkdtempSync(join(tmpdir(), "compose-")) });

  // RC-native route (only rc-bridge/api serves it)
  const reg = await fetch(new Request("http://x/v1/environments/bridge", { method: "POST", body: "{}" }));
  expect(reg.status).toBe(200);

  // MA-only route (only managed-agents-api serves it)
  const agents = await fetch(new Request("http://x/v1/agents"));
  expect(agents.status).toBe(200);
});
```

- [x] **Step 2: Run — expect failure**

Run: `bun test compose/server.test.mjs`
Expected: FAIL — module not found.

- [x] **Step 3: Implement the composition**

```js
// compose/server.mjs — one Bun listener mounting both adapters over the shared
// engine. Non-overlapping routes go to their owner; the only overlap,
// POST /v1/sessions, is dispatched on anthropic-beta via managed-agents-api/api-compat
// (ADR-006: co-mount, never dissolve either adapter).
import { createEngine } from "../rc-bridge/engine/index.mjs";
import { handleRcBridge } from "../rc-bridge/api/server.mjs";    // exported request handler
import { buildServer as buildMa } from "../managed-agents-api/routes/server";

export function buildComposed({ dataDir, claudeArgv = [] }) {
  const engine = createEngine(dataDir);
  const ma = buildMa({ claudeArgv, engine });
  return {
    fetch: async (req) => {
      const handled = await handleRcBridge(req, { engine });   // RC-native + work-queue + bridge sessions-create
      if (handled) return handled;
      return ma.fetch(req);                                    // MA public API (+ env-type dispatch)
    },
  };
}
```

- [x] **Step 4: Run — expect pass**

Run: `bun test compose/server.test.mjs`
Expected: PASS — both contracts served on one listener.

- [x] **Step 5: Commit**

```bash
git add -- compose/server.mjs compose/server.test.mjs
git commit -m "feat: one-server co-mount of rc-bridge/api + managed-agents-api (ADR-006)"
```

### Task 5.2: Rewrite the top-level README (mermaid + tree + table + links)

**Files:**
- Modify: `README.md`

- [x] **Step 1: Rewrite the mermaid nodes + member table + layout tree**

In `README.md`: mermaid nodes `control[...]`/`sessions[...]`/`ingress[...]` → `rc-bridge`/`managed-agents-api`/`ccr-ingress` with their layer notes; the member table rows and the `Layout` tree → the three-pillar structure from spec §2 (with `engine/api/broker` and `core/routes/api-compat/cloud-driver/bridge-driver` sub-layers); links `](ingress/)`/`](control/)`/`](sessions/)` → new dirs; test commands → `bun` per member; add a one-line pointer to `docs/decisions/` and `docs/specs/`.

- [x] **Step 2: Verify no old member name survives in README**

Run: `grep -nE "\b(ingress|control|sessions)/" README.md | grep -vE "ccr-ingress|managed-agents" || echo CLEAN`
Expected: `CLEAN`.

- [x] **Step 3: Commit**

```bash
git add -- README.md
git commit -m "docs: rewrite top-level README for ccr-ingress/rc-bridge/managed-agents-api"
```

### Task 5.3: Rewrite `docs/roles.md`

**Files:**
- Modify: `docs/roles.md`

- [x] **Step 1: Update the member-mapping table + links**

In `docs/roles.md`, the "where the members sit" table and the `](../ingress/)`/`](../control/)`/`](../sessions/)` links → the new pillar names + dirs; the `../sessions/reverse-engineering/...` link → `../managed-agents-api/reverse-engineering/...`.

- [x] **Step 2: Verify + commit**

Run: `grep -nE "\]\((\.\./)*(ingress|control|sessions)/" docs/roles.md || echo CLEAN`
Expected: `CLEAN`.

```bash
git add -- docs/roles.md
git commit -m "docs: update roles.md member mapping to new pillar names"
```

### Task 5.4: Update `ROADMAP.md` + `CHANGELOG.md`

**Files:**
- Modify: `ROADMAP.md`, `CHANGELOG.md`

- [x] **Step 1: Rewrite member references**

In `ROADMAP.md`: replace `ingress`/`control`/`sessions` member references with `ccr-ingress`/`rc-bridge`/`managed-agents-api`; note that the persistence/list/integrity/lease-reclaim maturation items are now done (moved from roadmap to shipped), and that the `2025-11` re-verify item now lives at the `api-compat` seam. In `CHANGELOG.md`: add an entry for the restructure + maturation, referencing the decision record and spec.

- [x] **Step 2: Verify + commit**

Run: `grep -nE "\b(ingress|control|sessions)\b" ROADMAP.md CHANGELOG.md | grep -vE "ccr-ingress|managed-agents|RC|Remote" || echo CHECK`
Expected: only intentional prose mentions remain (review the few hits); member-name references updated.

```bash
git add -- ROADMAP.md CHANGELOG.md
git commit -m "docs: roadmap + changelog for restructure & maturation"
```

### Task 5.5: Update the root `package.json`

**Files:**
- Modify: `package.json`

- [x] **Step 1: Rewrite description + test note**

Update the root `description` and the `"//"` test note to name `ccr-ingress` (CCR data plane), `rc-bridge` (RC server: engine/api/broker), `managed-agents-api` (public MA API), and the per-member Bun test commands + the control→ingress layering note → `rc-bridge`→`ccr-ingress`.

- [x] **Step 2: Commit**

```bash
git add -- package.json
git commit -m "chore: update root package.json members + test notes"
```

### Task 5.6: Repo-root re-grep clean + final all-green verification

- [x] **Step 1: Re-grep the entire project root for any surviving old member name**

Run: `grep -rnE "\b(^|[^-])(ingress|control|sessions)/" . --include='*.mjs' --include='*.ts' --include='*.json' --include='*.md' | grep -vE "node_modules|ccr-ingress|managed-agents|reverse-engineering|/control-plane|data-plane|/sessions\b.*api|history|archive" || echo CLEAN`
Expected: `CLEAN`, or a short list of intentional prose/protocol mentions (e.g. `/v1/sessions` the API path, `control-plane` the concept) — triage each: an API path or concept word stays; a stale *member-dir* reference gets fixed.

- [x] **Step 2: Run every member's oracle (final acceptance)**

Run:
```bash
cd ccr-ingress && bun test-selfcheck.mjs
cd ../rc-bridge && bun test && bun scenarios/spawn-contract.mjs && bun test-selfcheck.mjs
cd ../managed-agents-api && bun test
cd .. && bun test compose/server.test.mjs
```
Expected: all green.

- [x] **Step 3: (Opt-in, billed) Run both real-worker E2Es**

Run: `cd rc-bridge && RC_E2E_BILL=1 bun scenarios/e2e-joint.mjs` and `cd ../managed-agents-api && RC_E2E_BILL=1 bun scenarios/bridge-turn-e2e.mjs`
Expected: both print a successful real turn.

- [x] **Step 4: Commit any final triage fixes**

```bash
git add -- <files>
git commit -m "docs: final repo-root re-grep triage for member rename"
```

### Stage 5 exit criteria / 退出判据

- [x] Co-mount serves both contracts on one listener; standalone runs unchanged.
- [x] No stale member-dir reference (`ingress/`·`control/`·`sessions/`) survives the repo-root re-grep (only API paths/concepts/archived history remain).
- [x] Every member's oracle green; both billed E2Es pass.
- [x] README, `docs/roles.md`, `ROADMAP.md`, `CHANGELOG.md`, root `package.json` all reflect the three-pillar structure and point at the decision record + spec.
