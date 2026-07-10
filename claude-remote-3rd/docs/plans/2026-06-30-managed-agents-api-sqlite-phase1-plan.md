# Phase 1 — durable & restart-correct `managed-agents-api` on SQLite

## Context

`managed-agents-api` declares (ADR-013) that the stack "survives restarts," but its durable `Store` is **never wired into a real entrypoint** — `main.ts` and `compose/server.mjs` both construct it without a `dataDir`, so the MA catalog + events run purely in-memory and vanish on restart (spec P0-1). Compounding this, ids are a per-process counter that resets to `0` each boot (collides on restart, P0-2), and a reloaded `running`/`idle` session has no runtime handle so it can't be driven and isn't honestly closed (P0-3).

Phase 1 fixes all three as one coherent durability slice, on the engine the user chose: **embedded SQLite (`bun:sqlite`)**, replacing ADR-020's jsonl+catalog *mechanism* while preserving ADR-013's synchronous-durability *bar*. This is recorded as **ADR-023** (ADR-021/022 are already taken by `2026-06-30-form-c-mcp-scope.md`; the spec's current "ADR-021" references are stale and get corrected at exec time). Outcome: starting `bun run start`, creating resources, restarting, and reading them back works; ids never collide across restarts; orphaned cloud sessions reload as honest-terminal.

Controlling spec: [`docs/specs/2026-06-30-managed-agents-api-prod-readiness.md`](../../src/neighbors/claude-remote-3rd/docs/specs/2026-06-30-managed-agents-api-prod-readiness.md) (§3 P0-1/2/3, §4 Phase 1, §5, §6 decisions, §7). Scope is **Phase 1 only** — P1/P2 items are out.

## Key design decisions

1. **Reimplement `Store` internals on `bun:sqlite`, keep its public interface byte-identical.** The contract every caller depends on (verified): constructor `(dataDir?)` + `putAgent/getAgent/putEnv/getEnv/putSession/getSession/appendEvent/listEvents/listAgents/listSessions`, `get*` returns `undefined` on miss, `list*`/`listEvents` page via `{limit,page}` slice, and `store` stays a field on the `buildServer` return. No driver/route signature changes.

2. **Write-through in-memory cache (THE load-bearing decision).** `makeSink` ([routes/server.ts:222-231](../../src/neighbors/claude-remote-3rd/managed-agents-api/routes/server.ts#L222)) mutates the captured `SessionObj` reference in place on status events and does **not** re-`putSession`; the `GET /sessions/:id` handler relies on `getSession` returning that *same* object so it observes the in-flight status. A naive SQLite store that deserializes fresh on every `getSession` would silently regress this (GET would show stale `idle` while running). **Therefore the new `Store` keeps in-memory `Map`s as a write-through cache returning shared references; SQLite is the durable backing.** Reads serve from cache; `put*` upserts the row + updates cache; `appendEvent` inserts a row (+ pushes the cache array); `load()` reads rows into the cache. `makeSink` and all of `server.ts` stay unchanged. (Intermediate `running`/`idle` status need not persist — reconciliation terminates non-terminal cloud sessions on restart regardless; only create-time and archive-time status are `putSession`-durable, which already happens.)

3. **Hand-roll ULID, zero-dependency.** The repo carries no id library and is deliberately zero-dep (ADR-017). New `core/ulid.ts`: Crockford base32, 48-bit `Date.now` + 80-bit `crypto.getRandomValues` randomness, monotonic within a millisecond, with **injectable `now`/`random`** so tests get deterministic output. ULID stays inside `SAFE_ID`'s charset; ids remain `${prefix}_${ulid()}` so `IdPrefix` and the `${prefix}_…` shape are preserved (the SDK treats ids as opaque, so no wire change).

4. **`salt` becomes the test-determinism affordance; production is pure ULID.** Keep `makeIdGen`'s signature as `makeIdGen(salt?: string)` and branch *inside*: `salt` given → the existing deterministic counter (test path); `salt` absent → ULID (production). `buildServer` drops its `?? "loc"` default and calls `makeIdGen(opts.salt)`, so `main.ts` (no salt) gets ULID while every salt-passing test — including the 4 `makeIdGen("tst")` call sites in `test/session.test.ts` and the determinism test in `test/ids.test.ts` — stays green **unchanged**. This keeps the production path counter-free (P0-2 intent) with near-zero test churn.

5. **Boot reconciliation as a small policy function, not in `Store`.** New `core/reconcile.ts`: `reconcileOnBoot(store, now)` — for each persisted session whose status is non-terminal (`running`/`idle`/`rescheduling`), resolve its environment (`store.getEnv(session.environment_id)`); if the env is **cloud**-typed, the runtime died with the old process → set `status="terminated"`, `archived_at=now()`, `putSession`, and `appendEvent(session.status_terminated)` so a reconnecting client observes closure. **Bridge**-typed sessions are left untouched (the lease-reclaim queue owns them, ADR-013/019). Called from `buildServer` right after `new Store(...)`.

## SQLite schema (new, in `core/store.ts`)

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous  = NORMAL;            -- durable across app crash; WAL handles torn tail
CREATE TABLE IF NOT EXISTS agents   (id TEXT PRIMARY KEY, json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS envs     (id TEXT PRIMARY KEY, json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS events   (sid TEXT NOT NULL, seq INTEGER NOT NULL, json TEXT NOT NULL, PRIMARY KEY (sid, seq));
```

- Entities stored as `(id, json-blob)` — types are open/nested `unknown` (tools/skills/metadata/agent-snapshot), so a JSON blob is the only faithful round-trip; flattening would lose keys.
- `put*` = `INSERT … ON CONFLICT(id) DO UPDATE SET json=excluded.json` (single-row upsert — no O(n) full-catalog rewrite, the ADR-020 win, kept).
- `appendEvent` = `INSERT INTO events(sid,seq,json)` with `seq` = current per-sid cache length (ordered replay + `LIMIT/OFFSET` paging match the existing slice semantics). One INSERT, synchronously durable.
- `dataDir` given → `new Database(join(dataDir,"ma.sqlite"))`; absent → `new Database(":memory:")` (ephemeral, replaces today's no-fs branch — `new Store()` stays the in-memory test idiom).
- **`synchronous=NORMAL` is apples-to-apples with today's durability, not a regression.** Today's `appendFileSync` returns after the `write()` syscall but issues no explicit `fsync` — durable across an app/process crash, with an OS-crash/power-loss window. WAL + `NORMAL` has the *same* guarantee (WAL fsync'd at checkpoint, not per-commit): durable across app crash, same OS-crash window. So it preserves ADR-013/020's bar without strengthening or weakening it. `synchronous=FULL` (fsync per commit) is available as a *stronger*-than-current option if OS-crash durability is later required; ADR-023 records this trade.
- **Corrupt-DB recovery** (mirrors `catalog.corrupt`): wrap open + a sanity `SELECT` in try/catch; on failure `renameSync(path, path+".corrupt")`, log `store.corrupt_reset`, reopen fresh. No crash-loop.
- `SAFE_ID` filename guard is dropped (no per-sid files); all events now persist (previously unsafe-id events were memory-only) — a strict improvement, noted in the ADR.

## Implementation steps (TDD — failing test first per step)

1. **`core/ulid.ts` + `test/ulid.test.ts`** — monotonic, sortable, unique, prefix-free 26-char Crockford; deterministic under injected `now`/`random`. (RED→GREEN first; everything else depends on it.)
2. **`core/ids.ts`** — `makeIdGen(salt?)`: ULID when no salt (inject `now`/`random` for deterministic tests), the existing counter when a salt is given. Extend `test/ids.test.ts` with the ULID-path contract **+ a no-collision-across-restart test** (two fresh no-salt generators across a simulated restart, assert disjoint) — P0-2's acceptance; the existing salt-determinism test stays green.
3. **`core/store.ts` on SQLite + write-through cache.** Port `test/store.persist.test.ts` and `test/store.events.test.ts` behavior-first: round-trip of all four entity kinds across restart, API-restart (#5), archive-restart (#6), corrupt-store quarantine (#3 → `.corrupt`), torn-tail tolerance (#3-events → WAL atomicity: crash mid-append leaves prior events intact, DB opens clean), ephemeral writes nothing (#1). **Re-express the mechanism-pinned event test** (`store.events.test.ts` #1: jsonl line-count + catalog mtime) as behavior — "appending events does not rewrite catalog rows; events land ordered in their own table." Keep `store.test.ts` pagination green.
4. **`core/reconcile.ts` + `test/reconcile.test.ts`** — seed a `running` cloud session via `Store` over a temp dir, build a second server over the same dir, assert `GET /sessions/:id` → `terminated` with non-null `archived_at`, `POST …/events` → **409 "session is terminated"** (the existing terminal path at [server.ts:314](../../src/neighbors/claude-remote-3rd/managed-agents-api/routes/server.ts#L314)), **not** a bare 404; and a `session.status_terminated` event is readable via `listEvents` (reconcile calls `store.appendEvent` **directly** — no live sink exists at boot). Add a bridge-session case asserting it is **left untouched**. Missing-env or non-bridge config → treat as cloud-orphan (terminate), never throw. P0-3's acceptance.
5. **`routes/server.ts`** — `const ids = makeIdGen(opts.salt)` (drop the `?? "loc"` default; `makeIdGen` branches internally per decision 4 — no `makeDeterministicIdGen`); call `reconcileOnBoot(store, now)` immediately after `new Store(opts.dataDir)`. No other changes.
6. **`main.ts`** — resolve the data dir: `const dataDir = process.env.MA_EPHEMERAL === "1" ? undefined : (process.env.MA_DATA_DIR ?? join(homedir(), ".managed-agents"))`; pass `dataDir` to `buildServer`. Persistence on by default; ephemeral opt-out. Adds imports `homedir` from `node:os` and `join` from `node:path` (main.ts currently imports neither). (Bun creates the dir via `mkdirSync` in the Store; default under `$HOME` keeps repo clean.)
7. **`compose/server.mjs`** — pass `dataDir` to `buildMa({ claudeArgv, engine, dataDir })` for parity with the engine (one line). Note: no production compose serve-bin exists, so `main.ts` is the load-bearing entrypoint; this is a consistency fix so `buildComposed` persists MA too.
8. **Docs** — write `docs/decisions/2026-06-30-ma-sqlite-persistence.md` (**ADR-023**: SQLite substrate, schema, write-through cache, ULID, `synchronous=NORMAL` rationale, on-by-default + ephemeral, boot reconciliation, drops `SAFE_ID`/all-events-persist; supersedes ADR-020 mechanism, preserves ADR-013 bar); register it in [`docs/decisions/README.md`](../../src/neighbors/claude-remote-3rd/docs/decisions/README.md) **without clobbering the existing ADR-021/022 row**; **correct the spec's stale `ADR-021` references** → **ADR-023** (grep `ADR-021` in the spec — ~6 hits as 3 bilingual pairs at intro/§2/§4 Phase-1 row/§7; do not trust a section list, grep); flip the spec's Phase-1 row / §7 to "shipped" with the commit refs.

## Files

- **Create:** `core/ulid.ts`, `core/reconcile.ts`, `test/ulid.test.ts`, `test/reconcile.test.ts`, `docs/decisions/2026-06-30-ma-sqlite-persistence.md`
- **Rewrite internals (interface unchanged):** `core/store.ts`
- **Modify:** `core/ids.ts`, `routes/server.ts` (2 lines), `main.ts`, `compose/server.mjs` (1 line), `test/store.persist.test.ts`, `test/store.events.test.ts`, `test/ids.test.ts`, `docs/decisions/README.md`
- **Audit (expected unchanged):** `test/session.test.ts` calls `makeIdGen("tst")` at 4 sites — with the single `makeIdGen(salt?)` design (decision 4) these stay green untouched. The reviewer confirmed **no test pins a generated id value** (all assert `.startsWith("agent_"/…)` only), so no value-pinned assertions need converting; this audit only re-confirms that.

## Verification

- `cd managed-agents-api && bun test` — all green. The no-regression gates that **must not move**: `test/sdk.e2e.test.ts` (real `@anthropic-ai/sdk` oracle), `test/translate.test.ts` (captured-`claude` oracle), `requires-action.e2e`, `custom-tool.e2e`, `api-compat`, `integrity`. New green: `ulid`, `ids` (no-collision), `reconcile`, ported `store.persist`/`store.events`.
- **Manual restart smoke:** `MA_DATA_DIR=$(mktemp -d) bun run start &` → `POST /v1/agents` → kill → restart over same dir → `GET /v1/agents/{id}` returns it; confirm `ma.sqlite` exists (WAL adds `-wal`/`-shm` sidecars — assert the db file exists, not an exact file count), no `ma-catalog.json`.
- **Per the spec-plan-exec discipline:** each step is TDD (RED first); after the slice is green, an independent adversarial subagent reviews result + fix (closed-loop back to the same reviewer), then a whole-repo close-out sweep, then pathspec-scoped commits (shared worktree — `git add -- <paths>`, never `-A`).

## Risks / notes

- **bun:sqlite is built-in** (no dep; types already present) — confirmed. ULID is hand-rolled (no dep).
- **Mutation-after-get** is handled by the write-through cache (decision 2); the single biggest regression risk if that were skipped.
- **`salt` tests** stay green because the single `makeIdGen(salt?)` keeps the `salt`→counter branch; only `test/ids.test.ts` gains ULID-path tests — no other test changes (the reviewer confirmed no test pins a generated id value).
- **Coordination:** `core/store.ts`, `routes/server.ts`, `main.ts`, `compose/server.mjs` are shared hot files — `intercom list`/`send` to confirm zero overlap with peers before editing, commit each green step with precise pathspec.
