# Proposal — merge claude-acp into claude-remote-3rd as a workspace member

Status: **decision recorded (by the project owner); execution deferred to the claude-remote-3rd
restructure.** This is input for that restructure's decision-record/spec (owned by the session
writing claude-remote-3rd's restructure docs), NOT a unilateral move — claude-remote-3rd is being
actively restructured (Stage 0 `git mv ingress/ → ccr-ingress/` + Bun unification in flight).

## Decision (owner)

- **Form:** *workspace member*. Move `claude-acp/` under `claude-remote-3rd/` as a sibling of
  `control/`, `ccr-ingress/`, `sessions/` — **keeping its own `package.json`, build, test, and
  publish independent**. Co-locate for shared lineage; **do not** code-merge into the impersonators.
- **Positioning:** *both* — claude-acp stays an **independently publishable** client product
  (`bunx claude-acp`, neutral-client compat is a hard invariant) **and** is a member of the
  "Claude interoperability stack" narrative.

## Why this fits (assessment)

- **claude-acp is a different ROLE** from claude-remote-3rd's three members. The latter are
  **Role-4 backend impersonators** (impersonate Anthropic's *cloud*: `ccr-ingress` data plane,
  `control` RC control plane, `sessions` Managed-Agents API). claude-acp is the **client/editor-facing
  ACP front-end** (the adapter an editor spawns; drives Claude *locally* via the Agent SDK). So it
  joins as a **4th member of a distinct role**, not a 4th impersonator.
- **They compose, not duplicate.** The only real overlap is the Managed-Agents seam: claude-acp's
  **v2 Form-C driver** would consume `claude-remote-3rd/sessions` over the MA wire — making the
  3-layer stack (editor → ACP → claude-acp → sessions → local binary) intra-repo. v1 has **zero**
  dependency on claude-remote-3rd.
- **Independence is intact today:** shipped `src/` has zero cross-repo imports; `files: ["src/"]`;
  118 tests green; 3 public deps. It can be a workspace member without losing standalone publishability.

## Migration steps (mechanical, bounded)

1. **Sequence after** golden-puma's Stage-0 `git mv`/Bun-unification settles (don't collide with an
   in-flight tree move). Coordinate via intercom.
2. `git mv claude-acp claude-remote-3rd/claude-acp` (one move; src/ is self-contained so no import
   rewrites).
3. **Fix the outbound relative links** (moved one level deeper → `../` becomes `../../`): ~9 docs
   reference `../exp/cc-internals`, `../refs/`, `../../exp/managed-agents`, etc. Use the
   `repo-wide-sweep` skill — `../exp`→`../../exp`, `../refs`→`../../refs`, `../../exp`→`../../../exp`.
4. **Fix the one code anchor:** `test/fixtures/capture.ts` `REPO = resolve(HERE, "../../..")` →
   `"../../../.."` (maintainer-only re-capture; not shipped).
5. **Register the member** in claude-remote-3rd: add claude-acp to the README member table (noting
   its *distinct role* — ACP front-end, not an impersonator) + ROADMAP; if claude-remote-3rd adopts
   a Bun workspace, add it to `workspaces` while keeping its own scripts/publish.
6. **Verify:** `cd claude-remote-3rd/claude-acp && bun test` green (118); `bunx`/`bun src/index.ts`
   still boots; all moved doc links resolve.
7. Keep `refs/` and `exp/cc-internals/` where they are (neighbors-root, git-ignored / RE archive);
   claude-acp keeps *referencing* them — only the relative depth changes.

## Open coordination

- The claude-remote-3rd restructure (decision-record → spec → stage-plans, in progress) should
  **absorb this as a stage** ("add the ACP front-end member"), sequenced after the ingress→ccr-ingress
  rename. This doc is the hand-off.
- No move happens from the claude-acp side unilaterally.
