# claude-acp ↔ claude-remote-3rd — relationship, and why claude-acp stays independent

Status: **DECIDED (revised 2026-06-27) — keep claude-acp INDEPENDENT.** Not a member of
claude-remote-3rd; a separate, independently-publishable sibling that *composes* with it at one
wire seam. This supersedes the earlier "promote to workspace member" idea (see *Why independent
wins* below).

## The relationship

- **Different roles.** claude-remote-3rd's finalized identity is **"one engine, three Role-4
  backend impersonators"** — `ccr-ingress` (CCR data plane), `control` (RC bridge control plane),
  `sessions` (Managed-Agents `/v1/sessions`). Its decision record carves members **by which Role-4
  wire surface each impersonates**, and roles.md states *"all three members of this project are
  Role 4."* **claude-acp is NOT Role 4** — it is the **client/editor-facing ACP front-end** (the
  adapter an editor spawns; drives Claude *locally* via the Agent SDK).
- **They compose, not duplicate.** The only contact point is the Managed-Agents seam: claude-acp's
  **v2 Form-C driver** would consume `claude-remote-3rd/sessions` over the MA wire — making the
  3-layer stack (editor → ACP → claude-acp → sessions → local binary) runnable intra-repo. **v1 has
  zero dependency on claude-remote-3rd.**

## Why independent wins (the conflict, resolved)

Making claude-acp a 4th member would **contradict claude-remote-3rd's own thesis** ("three Role-4
surfaces" — a vertical cut by impersonated wire). A non-impersonator front-end doesn't fit that
identity, and claude-remote-3rd's restructure plan correctly **excludes** claude-acp as a member
(it only touched claude-acp to repoint dangling links — see below). Forcing it in would blur both
projects. claude-acp's independence is also a concrete asset: self-contained `src/` (zero cross-repo
imports), `files: ["src/"]`, 118 tests green, 3 public deps, `bunx claude-acp`, neutral-client compat
as a hard invariant — it stands alone as a publishable product.

→ **Decision: keep claude-acp as an independent sibling.** Cross-link the two; don't merge.

## What actually changed (no conflict remaining)

- The three RE experiments were promoted into `claude-remote-3rd/{ccr-ingress,control,sessions}`
  (done). As part of that, the restructure's cross-reference pass repointed claude-acp's MA links
  `../../exp/managed-agents/` → `../../claude-remote-3rd/sessions/` — those resolve correctly now.
- No code/test/ownership conflict with claude-acp. The only prior contradiction was *this doc's*
  "workspace member" proposal, now reconciled to "independent sibling."

## If ever revisited (a future "full interoperability stack" framing)

Should the owner later want one combined repo, the move is mechanical and bounded — kept here as a
reference, not a plan of record:

1. `git mv claude-acp claude-remote-3rd/claude-acp` (src/ self-contained → no import rewrites).
2. Re-depth outbound doc links one level (`../exp`→`../../exp`, `../refs`→`../../refs`) with the
   `repo-wide-sweep` skill; fix `test/fixtures/capture.ts` `REPO = "../../.."` → `"../../../.."`.
3. Register it in claude-remote-3rd's README **as a distinct-role member** (ACP front-end, not a
   4th impersonator) — which requires the project to first broaden its "three Role-4 surfaces"
   thesis. That reframing is the real prerequisite, not the file move.
4. Verify `bun test` (118) green; `bunx` still boots.
