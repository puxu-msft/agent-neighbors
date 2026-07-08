# Plan — W4: stable id-cursor pagination for the list routes (retire the offset debt)
# 计划 —— W4:list 路由改稳定 id-cursor 分页(还掉 offset 债)

**Context:** W2 shaped the 5 GET list routes to the SDK `PageCursor {data,next_page}` but encoded `next_page` as an OFFSET page-index (`String(page+1)`) — vulnerable to skip/dup under concurrent insert/delete (ADR-040 §deviations #2 / §wire-reference caveat). This retires that debt with a **stable value-cursor**, feasible because prod ids are ULID-backed (lexicographically time-sortable). · **Execution:** subagent-driven (implementer + independent adversarial review + closure). · **Convention:** bilingual, English first.

## Settled facts (verified)
- Prod ids = `${prefix}_${ulid()}` ([`core/ids.ts:23`](../../managed-agents-api/core/ids.ts#L23)); ULID is lexicographically time-sortable + monotonic-within-ms ([`core/ulid.ts:3`](../../managed-agents-api/core/ulid.ts#L3)). Test salt ids = zero-padded counter (`test00000001`) — also lex-sortable. So **id lexicographic order == insertion order == time order** for every catalog.
- The in-memory Maps preserve insertion order (a re-put/update keeps position); durable load is `ORDER BY rowid` = insertion order. So `[...map.values()]` is already in id order.
- Events already have a real monotonic `seq` cursor for SSE reconnect (`WHERE seq > ?`); event ids (`sevt_<ULID>`) are minted in seq order, so an id-cursor is consistent there too.
- The SDK `PageCursor` `page`/`next_page` are **opaque strings** — switching the encoding from page-index to an id needs NO wire change.

## The change (uniform id-cursor across all 5 GET list routes)
- **`next_page` = the last returned item's `id`** (was `String(page+1)`), emitted iff the slice filled the page (`length === limit`), else `null`.
- **Request cursor: `?page=<id>`** → return the items with **`id > page`** (lexicographic), in id order, `limit` N. Empty/absent `?page` → from the start.
- **Store:** add cursor variants — `listAgents/listSessions/listSkills` gain an `afterId?: string` path (filter the id-ordered `[...map.values()]` to `id > afterId`, take `limit`); `listSkillVersions` (already an in-mem array) same; the events LIST route (`GET /v1/sessions/{id}/events`, [`core/store.ts:155`](../../managed-agents-api/core/store.ts#L155) offset today) → cursor on event `id` (or reuse the existing `seq` infra — implementer picks the cleaner; id keeps it uniform). In-memory filter is O(n) (fine at these sizes); a sqlite `WHERE id > ? ORDER BY id LIMIT ?` + id index is the O(log n) option if a route reads durably.
- **Helpers:** replace/augment `paging()` (parses `?page` as a NUMBER offset today, [`routes/server.ts:78`](../../managed-agents-api/routes/server.ts#L78)) with a cursor parse (`?limit` + `?page`=opaque id string); `listEnvelope(items, limit)` now sets `next_page = items.length === limit ? items[items.length-1].id : null`.
- **Migration honesty:** `?page` changes meaning from a numeric offset to an id cursor. The SDK only ever echoes `next_page` (opaque), so the SDK path is unaffected; any raw client / test passing `?page=<number>` must be updated. Grep + fix all in-repo callers/tests. Record the behavior change (it's an internal Role-4 API; no external contract break beyond the opaque-cursor the SDK already treats as such).

## Tests (TDD — the falsifiable win over offset)
- **Concurrency oracle (the whole point):** list with `limit:2` over ≥3 items; capture page 1; **DELETE an already-returned item**; fetch page 2 via `?page=<page1 last id>`; assert the remaining items are yielded with **NO skip and NO dup** (a value-cursor is immune; an offset would shift and skip/dup). Also: **INSERT** a new item between pages → it must NOT appear on an already-passed page and (being a later ULID) appears only at the end.
- **Real SDK auto-pagination oracle** (retain W2's): `for await …list({limit:2})` over >limit skills + sessions yields ALL items across pages via the new id-cursor.
- `next_page` is a real id string on a full page, `null` on the last/short page; empty list → `null`.
- Full `bun test` green (baseline ~433 pass / 0 fail); update any `?page=<number>` test.

## Guardrails
- Axis: long-term-correctness (retire the offset debt catalog-wide, not per-route); SDK wire fidelity (PageCursor unchanged; real-SDK-client oracle); Role-4 (no SessionObj/SessionStatus change); honest migration (record the `?page` semantic change + fix all callers).
- Uniform across ALL 5 GET list routes (agents/sessions/events/skills/versions) — no half-migration.
- **Shared-worktree git — pathspec ONLY**; a peer is concurrently active; stage only your hunks; `git diff --cached --name-status` before commit.
- Commit: `feat(ma-api): stable id-cursor pagination for the 5 list routes (retire offset skip/dup)`.

## Closeout
Update ADR-040 §deviations #2 + §wire-reference: offset → id-cursor (concurrent-safe); note the `?page` semantic change. Independent adversarial review + two-sided closure.
