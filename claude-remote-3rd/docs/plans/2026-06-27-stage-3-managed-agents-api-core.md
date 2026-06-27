# Stage 3 — `managed-agents-api/{core,routes,cloud-driver}` (migrate `sessions` + mature) Implementation Plan
# 阶段 3 —— `managed-agents-api/{core,routes,cloud-driver}`（迁移 `sessions` + 成熟化）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development or superpowers:executing-plans. Steps use `- [ ]`.

**Goal / 目标:** Migrate `sessions` into `managed-agents-api/{core,routes,cloud-driver}` and lift it to the maturity bar: list endpoints + pagination, persisted catalog (survives restart), and referential integrity (reject unknown `environment_id`/`agent`). The official `@anthropic-ai/sdk` oracle suite stays green throughout.

把 `sessions` 迁入 `managed-agents-api/{core,routes,cloud-driver}` 并抬到成熟门槛:list 端点 + 分页、持久化目录(扛重启)、引用完整性(拒未知 `environment_id`/`agent`)。官方 `@anthropic-ai/sdk` oracle 套件全程保持绿。

**Architecture / 架构:** `core/` is the persisted resource catalog (the `Store` gains `list*` + file persistence) plus `ids`/`sse`/`types`. `routes/` holds the version-agnostic 2026-04 handlers split out of the monolithic `server.ts`. `cloud-driver/` is the in-process claude executor (`session.ts` + `translate.ts`) — execution backend A. `POST /v1/sessions` validates references and (for cloud envs) drives via `cloud-driver`; the env-type fork and `bridge-driver` are Stage 4.

`core/` 是持久化资源目录(`Store` 增 `list*` + 文件持久化)加 `ids`/`sse`/`types`。`routes/` 是从单体 `server.ts` 拆出的版本无关 2026-04 处理器。`cloud-driver/` 是进程内 claude 执行器(`session.ts` + `translate.ts`)——执行后端 A。`POST /v1/sessions` 校验引用、(对 cloud env)经 `cloud-driver` 驱动;env 类型分叉与 `bridge-driver` 是 Stage 4。

**Tech Stack / 技术栈:** Bun, TypeScript, `bun:test`, `@anthropic-ai/sdk` (oracle), `node:fs`.

**Spec / 规格:** [`docs/specs/2026-06-27-restructure-and-maturation.md`](../specs/2026-06-27-restructure-and-maturation.md) §3.3. **Decisions:** ADR-004 (layers), ADR-013 (list/persist/integrity bar), ADR-011 (Bun).

---

### Task 3.1: Move `sessions` → `managed-agents-api`, split core / cloud-driver

**Files:**
- Move: `sessions/**` → `managed-agents-api/**`
- Move within: `src/{store,ids,sse,types}.ts` → `core/`; `src/{session,translate}.ts` → `cloud-driver/`; `src/server.ts` → `routes/server.ts`; `src/main.ts` → `main.ts`

- [ ] **Step 1: Baseline — record the green oracle suite before moving**

Run: `cd sessions && bun install && bun test`
Expected: PASS. This SDK-validated suite is the oracle for "no regression".

- [ ] **Step 2: git mv the member, then reorganize internals**

```bash
git mv sessions managed-agents-api
cd managed-agents-api
mkdir -p core routes cloud-driver
git mv src/store.ts src/ids.ts src/sse.ts src/types.ts core/
git mv src/session.ts src/translate.ts cloud-driver/
git mv src/server.ts routes/server.ts
git mv src/main.ts main.ts
```

- [ ] **Step 3: Fix the relative imports after the reshuffle**

Update import specifiers: `routes/server.ts` imports `../core/{store,types,ids,sse}` and `../cloud-driver/session`; `cloud-driver/session.ts` imports `../core/types` and `./translate`; tests in `test/` import `../routes/server` / `../core/*` / `../cloud-driver/*` as moved.

- [ ] **Step 4: Run the oracle suite on the reorganized tree**

Run: `cd managed-agents-api && bun test`
Expected: PASS — byte-identical behavior to Step 1; only paths changed.

- [ ] **Step 5: Commit**

```bash
git add -- managed-agents-api sessions
git commit -m "refactor: migrate sessions -> managed-agents-api (core/routes/cloud-driver)"
```

### Task 3.2: Persisted catalog — `Store` gains file persistence (survives restart)

**Files:**
- Modify: `managed-agents-api/core/store.ts`
- Test: `managed-agents-api/test/store.persist.test.ts`

- [ ] **Step 1: Write the failing restart test**

```ts
import { test, expect } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../core/store";

test("Store persists agents to disk and a fresh instance reloads them", () => {
  const dir = mkdtempSync(join(tmpdir(), "ma-store-"));
  const a = new Store(dir);
  a.putAgent({ type: "agent", id: "agent_1", name: "x", model: { id: "m", speed: "standard" }, version: 1,
    description: null, system: null, tools: [], skills: [], mcp_servers: [], metadata: {}, multiagent: null,
    created_at: "t", updated_at: "t", archived_at: null });
  const b = new Store(dir); // restart
  expect(b.getAgent("agent_1")?.name).toBe("x");
});
```

- [ ] **Step 2: Run — expect failure**

Run: `cd managed-agents-api && bun test test/store.persist.test.ts`
Expected: FAIL — `Store` takes no dir / does not persist.

- [ ] **Step 3: Add an optional file-backed dir to `Store` (keep in-memory default for existing tests)**

In `core/store.ts`, accept an optional `dataDir`; when present, load the four Maps from `join(dataDir, "ma-catalog.json")` on construct and write them on every mutation (`putAgent/putEnv/putSession/appendEvent`). When absent, behave exactly as today (pure in-memory) so the existing suite is untouched.

- [ ] **Step 3b: Thread `dataDir` through `buildServer` so persistence is reachable via the API (not just the bare Store)**

The real `buildServer(opts)` signature is `{ claudeArgv, salt? }` and constructs `new Store()` internally. Widen it to `{ claudeArgv, salt?, dataDir?, engine? }` (the `engine?` is consumed in Stage 4's dispatch) and pass `dataDir` into `new Store(dataDir)`. Add a server-level restart test: `buildServer({ claudeArgv: [], dataDir })` → create an agent → a fresh `buildServer({ claudeArgv: [], dataDir })` → `GET /v1/agents/{id}` still returns it. Without this, spec §3.3(c) "catalog persisted across restart" is only proven on the bare `Store`, never through the running API.

- [ ] **Step 4: Run — expect pass; then the full suite**

Run: `cd managed-agents-api && bun test test/store.persist.test.ts && bun test`
Expected: both PASS (persistence works; no regression).

- [ ] **Step 5: Commit**

```bash
git add -- managed-agents-api/core/store.ts managed-agents-api/test/store.persist.test.ts
git commit -m "feat(managed-agents-api): persist catalog across restart (ADR-013)"
```

### Task 3.3: List endpoints + pagination

**Files:**
- Modify: `managed-agents-api/core/store.ts` (add `listAgents`/`listSessions`)
- Modify: `managed-agents-api/routes/server.ts` (add `GET /v1/agents`, `GET /v1/sessions`)
- Test: `managed-agents-api/test/list.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
import { test, expect } from "bun:test";
import { buildServer } from "../routes/server";

test("GET /v1/agents lists created agents with pagination", async () => {
  const { fetch } = buildServer({ claudeArgv: [] });
  for (const n of ["a", "b", "c"])
    await fetch(new Request("http://x/v1/agents", { method: "POST",
      body: JSON.stringify({ name: n, model: "claude-opus-4-8" }) }));

  const page0 = await (await fetch(new Request("http://x/v1/agents?limit=2&page=0"))).json();
  expect(page0.data.length).toBe(2);
  const page1 = await (await fetch(new Request("http://x/v1/agents?limit=2&page=1"))).json();
  expect(page1.data.length).toBe(1);
});
```

- [ ] **Step 2: Run — expect failure**

Run: `cd managed-agents-api && bun test test/list.test.ts`
Expected: FAIL — `GET /v1/agents` returns 404 (no list route).

- [ ] **Step 3: Implement `listAgents` in the store + the route**

In `core/store.ts` add `listAgents({limit,page})` / `listSessions({limit,page})` slicing the Map values (insertion order). In `routes/server.ts` add `if (m==="GET" && p==="/v1/agents") return Response.json({ data: store.listAgents({limit,page}) })` (read `limit`/`page` from query, defaults `limit=100,page=0`), same for `/v1/sessions`.

- [ ] **Step 4: Run — expect pass; then full suite**

Run: `cd managed-agents-api && bun test test/list.test.ts && bun test`
Expected: both PASS.

- [ ] **Step 5: Commit**

```bash
git add -- managed-agents-api/core/store.ts managed-agents-api/routes/server.ts managed-agents-api/test/list.test.ts
git commit -m "feat(managed-agents-api): list endpoints + pagination for agents/sessions (ADR-013)"
```

### Task 3.4: Referential integrity — reject unknown `environment_id` / `agent`

**Files:**
- Modify: `managed-agents-api/routes/server.ts` (`POST /v1/sessions` validation)
- Test: `managed-agents-api/test/integrity.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
import { test, expect } from "bun:test";
import { buildServer } from "../routes/server";

test("POST /v1/sessions rejects an unknown environment_id (no silent stub)", async () => {
  const { fetch } = buildServer({ claudeArgv: [] });
  const agent = await (await fetch(new Request("http://x/v1/agents", { method: "POST",
    body: JSON.stringify({ name: "a", model: "claude-opus-4-8" }) }))).json();

  const res = await fetch(new Request("http://x/v1/sessions", { method: "POST",
    body: JSON.stringify({ agent: agent.id, environment_id: "env_does_not_exist" }) }));
  expect(res.status).toBe(404);
  const body = await res.json();
  expect(body.error.type).toBe("not_found_error");
});
```

- [ ] **Step 2: Run — expect failure**

Run: `cd managed-agents-api && bun test test/integrity.test.ts`
Expected: FAIL — today the session is created with the dangling id (no validation).

- [ ] **Step 3: Add the reference check**

In `routes/server.ts` `POST /v1/sessions`, before creating the session: if `store.getEnv(environment_id)` is undefined → `ERR(404, "not_found_error", "environment not found")`; if the referenced agent id is unknown → `ERR(404, "not_found_error", "agent not found")` (replacing today's synthesized minimal stub). Keep the resolved-snapshot embedding for known agents.

- [ ] **Step 4: Run — expect pass; then full suite (watch for oracle tests that relied on stubbing)**

Run: `cd managed-agents-api && bun test test/integrity.test.ts && bun test`
Expected: both PASS. If an existing oracle test created a session without first creating the env, update that test to create the env first (the integrity rule is the new correct behavior).

- [ ] **Step 5: Commit**

```bash
git add -- managed-agents-api/routes/server.ts managed-agents-api/test/integrity.test.ts
git commit -m "feat(managed-agents-api): referential integrity on session create (ADR-013)"
```

### Task 3.5: Package rename + Bun

**Files:**
- Modify: `managed-agents-api/package.json`

- [ ] **Step 1: Rename the package**

Set `"name": "managed-agents-api"` (was `ccm-3rd-ma-backend`); confirm `test` script is `bun test`.

- [ ] **Step 2: Full suite + commit**

Run: `cd managed-agents-api && bun test`
Expected: PASS (SDK oracle + all new maturity tests).

```bash
git add -- managed-agents-api/package.json
git commit -m "chore(managed-agents-api): rename package"
```

### Stage 3 exit criteria / 退出判据

- [ ] `cd managed-agents-api && bun test` green — SDK-oracle suite + persistence + list/pagination + integrity tests all pass.
- [ ] Catalog survives restart; `GET /v1/agents`/`/v1/sessions` paginate; unknown env/agent on session-create is rejected (404), not stubbed.
- [ ] `cloud-driver/` runs the in-proc happy path unchanged (the turn E2E test stays green).
- [ ] `sessions/` no longer exists.
